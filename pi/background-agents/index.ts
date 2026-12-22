/**
 * background-agents — non-blocking sub-agents and saved workflows for pi.
 *
 * pi's inline `subagent` tool holds the calling session's turn until the child
 * finishes. A ticket coordinator that delegates every step that way sits idle
 * for hours, and each wait past the prompt-cache TTL makes the next turn rewrite
 * the whole context. This extension gives pi what Claude Code has:
 *
 * - Tool `Agent`      { description, prompt, subagent_type, run_in_background }
 *                     Claude-compatible. In the background it returns at once and
 *                     wakes the session with the result when the child finishes.
 *                     `resume: <job id>` continues a finished background agent's saved session with
 *                     `prompt` as its next message (rules in resume.ts).
 * - Tool `Workflow`   { scriptPath, args, resumeFromRunId }
 *                     Runs the same saved scripts (~/.claude/workflows/*.js) with an
 *                     `agent()` backed by pi processes. Always in the background;
 *                     finished stages are cached per run id for resume.
 * - Tool `AgentJobs`  list | status | wait | cancel | result.
 * - Command `/bg`     jump into a running job: `/bg` lists jobs, `/bg <id>` opens one, `/bg list` prints them.
 *                     The overlay shows the child's live transcript and sends it steering messages.
 *                     Needs the child in RPC mode (run-agent.ts `live`), so every background child has one.
 *                     `/bg pop <id>` (ctrl+o in the overlay) continues an `Agent` job as its own pi session in a Rex pane.
 *
 * Agent definitions, model aliases and tool-name mapping come from the shared
 * `../lib/agents.ts`, so the shared Claude agent files work unchanged.
 * Children set PI_BG_AGENTS_CHILD=1 and do not load this extension.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentConfig, discoverAgents, resolveModelAlias } from "../lib/agents.ts";
import { openPane, rexContext } from "../lib/rex.ts";
import { browseJobs, type JobView, openJobViewer, type ViewerDeps } from "./agent-view.ts";
import { LiveAgent } from "./live-agent.ts";
import { lastModelOf, paneOpen, readMeta, type ResumeSource, type SessionUser, sessionWriter, whyNotResume } from "./resume.ts";
import { type AgentRunResult, addUsage, emptyUsage, runAgentProcess, Semaphore, type UsageStats } from "./run-agent.ts";
import { appendTiming, type ToolTiming } from "./timing-log.ts";
import { parseStructured, repairTask, schemaInstruction } from "./structured.ts";
import { runWorkflowSource, type StageCache } from "./workflow-runtime.ts";

const MAX_CONCURRENCY = Number.parseInt(process.env.PI_BG_CONCURRENCY ?? "4", 10);
const AGENT_TIMEOUT_MS = Number.parseInt(process.env.PI_BG_AGENT_TIMEOUT_MIN ?? "60", 10) * 60_000;
const INLINE_RESULT_CHARS = 40_000;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const ATTACH_MESSAGE =
	"The owner finished in the interactive session and handed you back to the conductor, which runs you in the background again. Read what changed since your last step (the transcript, git status, git log), then continue the task and finish with your normal report.";
const POPPED_MESSAGE = "You were moved from a background run to this interactive session. The owner is here now. Continue from where you stopped.";

type JobStatus = "running" | "completed" | "failed" | "cancelled" | "popped";

/** What the Agent tool takes. `keepModel` is for `/bg attach`: keep the model the session ended on. */
interface AgentParams {
	description: string;
	prompt: string;
	subagent_type?: string;
	run_in_background?: boolean;
	cwd?: string;
	resume?: string;
	keepModel?: boolean;
}

interface Job {
	id: string;
	kind: "agent" | "workflow";
	label: string;
	status: JobStatus;
	startedAt: number;
	endedAt?: number;
	usage: UsageStats;
	models: Set<string>;
	abort: AbortController;
	done: Promise<void>;
	activity?: string;
	phase?: string;
	stages: Array<{ label: string; agent: string; status: string }>;
	/** One live child per `Agent` job; one per stage for a workflow. Read by the jump-in overlay. */
	agents: LiveAgent[];
	log: string[];
	dir: string;
	resultFile?: string;
	/** A pane took over the session file. A second pane would write the same file. */
	inPane?: boolean;
	/** This `Agent` job continues the session of an earlier one. */
	resumedFrom?: { id: string; session: string };
}

interface DispatchDefaults {
	model?: string;
	thinking?: string;
}

const expandHome = (p: string) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);
const shortId = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

function formatDuration(ms: number): string {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function formatUsage(u: UsageStats): string {
	return `${u.turns} turns · ↓${u.output} tok · $${u.cost.toFixed(2)}`;
}

const modelNote = (job: { models: Set<string> }) => (job.models.size ? ` · ${[...job.models].join(", ")}` : "");

function resolveSpec(
	agent: AgentConfig | undefined,
	defaults: DispatchDefaults,
	override?: { model?: string; effort?: string },
): { model?: string; thinking?: string } {
	const model = override?.model ? resolveModelAlias(override.model) : (agent?.model ?? defaults.model);
	const effort = override?.effort && THINKING_LEVELS.has(override.effort) ? override.effort : undefined;
	const inherits = !override?.model && !agent?.model;
	return { model, thinking: effort ?? (inherits ? defaults.thinking : undefined) };
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_BG_AGENTS_CHILD === "1") return;

	const baseDir = path.join(getAgentDir(), "background-agents");
	const semaphore = new Semaphore(MAX_CONCURRENCY);
	const jobs = new Map<string, Job>();
	let ui: { setStatus(key: string, text: string | undefined): void } | null = null;

	const refreshStatus = () => {
		const running = [...jobs.values()].filter((j) => j.status === "running").length;
		try {
			ui?.setStatus("bg-agents", running > 0 ? `⚙ ${running} background · /bg` : undefined);
		} catch {
			/* UI gone */
		}
	};

	// Claude-style SubagentStart/SubagentStop for the claude-compat hooks extension.
	const traced = async (agentType: string, label: string, phase: string, cwd: string, run: (onTool: (t: ToolTiming) => void) => Promise<AgentRunResult>): Promise<AgentRunResult> => {
		const agent_id = crypto.randomUUID().replace(/-/g, "").slice(0, 17);
		const onTool = (t: ToolTiming) => appendTiming({ agent_id, agent_type: agentType, label, phase, cwd }, t);
		pi.events.emit("claude-compat:subagent", { phase: "start", agent_id, agent_type: agentType });
		try {
			const r = await run(onTool);
			pi.events.emit("claude-compat:subagent", { phase: "stop", agent_id, agent_type: agentType, last_assistant_message: r.output });
			return r;
		} catch (e) {
			pi.events.emit("claude-compat:subagent", { phase: "stop", agent_id, agent_type: agentType });
			throw e;
		}
	};

	const wake = (job: Job, text: string) => {
		try {
			pi.sendMessage(
				{ customType: "background-agent", content: text, display: true, details: { id: job.id, status: job.status } },
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			/* session is shutting down */
		}
	};

	const sessionOf = (job: Job) => job.agents[0]?.sessionFile ?? job.resumedFrom?.session;

	const finish = (job: Job, status: JobStatus, result: string) => {
		const said = job.agents.flatMap((a) => a.interventions);
		const body = said.length
			? `${result}\n\nA human sent ${said.length} message${said.length === 1 ? "" : "s"} to this agent while it ran. The agent saw them:\n${said.map((m) => `- ${m}`).join("\n")}`
			: result;
		job.status = status;
		job.endedAt = Date.now();
		job.activity = undefined;
		job.resultFile = path.join(job.dir, "result.md");
		fs.writeFileSync(job.resultFile, body);
		const session = sessionOf(job);
		const live = job.agents[0];
		// What `Agent({ resume })` needs after a restart of pi.
		const agent = job.kind === "agent" ? { cwd: live?.resume?.cwd, agentType: live?.agentType ?? "", model: live?.resume?.model, resumedFrom: job.resumedFrom?.id } : {};
		fs.writeFileSync(
			path.join(job.dir, "meta.json"),
			JSON.stringify({ id: job.id, kind: job.kind, label: job.label, status, session, ...agent, models: [...job.models], usage: job.usage, ms: job.endedAt - job.startedAt }, null, 2),
		);
		const gone = `The owner popped this agent out into its own interactive pi session. It no longer runs in the background and will not report back here. To hand it back, the owner quits pi in the pane and runs /bg attach ${job.id} here.`;
		const popped = status === "popped" ? [gone, `Session file: ${session}`, "", "Its last output:", ""] : [];
		refreshStatus();
		const inline = body.length > INLINE_RESULT_CHARS ? `${body.slice(0, INLINE_RESULT_CHARS)}\n\n[truncated, full text in ${job.resultFile}]` : body;
		wake(
			job,
			[
				`Background ${job.kind} ${job.id} (${job.label})${job.resumedFrom ? `, a resume of ${job.resumedFrom.id},` : ""} ${status} in ${formatDuration(job.endedAt - job.startedAt)} · ${formatUsage(job.usage)}${modelNote(job)}`,
				"",
				...popped,
				inline,
				"",
				`Full output: ${job.resultFile}`,
			].join("\n"),
		);
	};

	const newJob = (kind: Job["kind"], label: string, id = shortId(kind === "agent" ? "ag" : "wf")): Job => {
		const dir = path.join(baseDir, id);
		fs.mkdirSync(dir, { recursive: true });
		const job: Job = {
			id,
			kind,
			label,
			status: "running",
			startedAt: Date.now(),
			usage: emptyUsage(),
			models: new Set(),
			abort: new AbortController(),
			done: Promise.resolve(),
			stages: [],
			agents: [],
			log: [],
			dir,
		};
		jobs.set(id, job);
		refreshStatus();
		return job;
	};

	const dispatchDefaults = (ctx: { model?: { provider: string; id: string }; thinkingLevel?: string }): DispatchDefaults => ({
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinking: ctx.thinkingLevel,
	});

	const sessionUsers = (): SessionUser[] => [...jobs.values()].map((j) => ({ id: j.id, running: j.status === "running", inPane: j.inPane, session: sessionOf(j) }));

	// The job to resume: from memory, else from its meta.json, which survives a restart of pi.
	const sourceOf = (id: string): ResumeSource | undefined => {
		const job = jobs.get(id);
		if (!job) return /^[\w-]+$/.test(id) ? readMeta(path.join(baseDir, id)) : undefined;
		const live = job.agents[0];
		return { id, kind: job.kind, status: job.status, inPane: job.inPane, session: sessionOf(job), cwd: live?.resume?.cwd, agentType: live?.agentType };
	};

	pi.on("session_start", (_event, ctx) => {
		ui = ctx.hasUI ? (ctx.ui as typeof ui) : null;
		refreshStatus();
	});

	pi.on("session_shutdown", () => {
		for (const job of jobs.values()) if (job.status === "running") job.abort.abort();
	});

	// ---------------------------------------------------------------- Agent

	// Start an Agent job, or resume a finished or popped one. The Agent tool and `/bg attach` both call it.
	const startAgent = async (params: AgentParams, signal: AbortSignal | undefined, onUpdate: ((update: unknown) => void) | undefined, ctx: ExtensionContext) => {
		const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });
		let source: ResumeSource | undefined;
		if (params.resume) {
			if (!params.run_in_background) return fail("resume needs run_in_background: true");
			source = sourceOf(params.resume);
			const why = whyNotResume(params.resume, source, sessionUsers(), fs.existsSync, paneOpen);
			if (why) return fail(`Cannot resume: ${why}`);
		}
		// A resume keeps the agent type and the working directory of the source job.
		const agentType = source ? source.agentType : params.subagent_type;
		const typeName = agentType ?? "general-purpose";
		const agents = discoverAgents(ctx.cwd, "user").agents;
		const def = agentType ? agents.find((a) => a.name === agentType) : undefined;
		if (agentType && !def) return fail(`Unknown subagent_type "${agentType}". Available: ${agents.map((a) => a.name).join(", ") || "none"}`);
		const spec = resolveSpec(def, dispatchDefaults(ctx));
		// A handed-back agent keeps the model it ended on, also when the owner switched it with /model in the pane.
		if (params.keepModel && source?.session) {
			const last = lastModelOf(source.session);
			if (last.model) spec.model = last.model;
			if (last.thinking) spec.thinking = last.thinking;
		}
		const runOptions = {
			cwd: source ? (source.cwd ?? ctx.cwd) : (params.cwd ?? ctx.cwd),
			task: params.prompt,
			systemPrompt: def?.systemPrompt,
			model: spec.model,
			thinking: spec.thinking,
			tools: def?.tools,
			timeoutMs: AGENT_TIMEOUT_MS,
		};

		if (!params.run_in_background) {
			const result = await traced(typeName, params.description, "", runOptions.cwd, (onTool) =>
				runAgentProcess({
					...runOptions,
					onTool,
					signal,
					onActivity: (a) => onUpdate?.({ content: [{ type: "text", text: `(${a}...)` }], details: {} }),
				}),
			);
			const text = result.ok ? result.output || "(no output)" : `Agent failed: ${result.error}`;
			return { content: [{ type: "text", text }], details: { usage: result.usage }, isError: !result.ok };
		}

		// The pane is closed (whyNotResume checked): the new job writes the session now.
		if (params.resume) {
			const old = jobs.get(params.resume);
			if (old) old.inPane = false;
		}
		const job = newJob("agent", params.description);
		if (source?.session) job.resumedFrom = { id: source.id, session: source.session };
		const live = new LiveAgent(params.description, agentType);
		live.resume = { cwd: runOptions.cwd, name: typeName, model: spec.model, tools: def?.tools, systemPrompt: def?.systemPrompt };
		job.agents.push(live);
		const session = job.resumedFrom ? { resumeSession: job.resumedFrom.session } : { sessionDir: path.join(job.dir, "session") };
		job.done = (async () => {
			const result = await semaphore.run(() =>
				traced(typeName, params.description, "", runOptions.cwd, (onTool) =>
					runAgentProcess({
						...runOptions,
						onTool,
						live,
						...session,
						signal: job.abort.signal,
						onActivity: (a) => {
							job.activity = a;
						},
					}),
				),
			);
			addUsage(job.usage, result.usage);
			if (result.model) job.models.add(result.model);
			if (result.poppedOut) return finish(job, "popped", result.output || "(no output yet)");
			if (job.abort.signal.aborted && result.aborted) return finish(job, "cancelled", "(cancelled)");
			if (!result.ok) return finish(job, "failed", `FAILED: ${result.error}`);
			finish(job, "completed", result.output || "(no output)");
		})().catch((err) => finish(job, "failed", `FAILED: ${String(err)}`));

		return {
			content: [
				{
					type: "text",
					text: `Started background agent ${job.id} (${params.description})${source ? `, a resume of ${source.id} with its full context` : ""}. It will report back as a follow-up message; end your turn now unless you have other independent work.`,
				},
			],
			details: { id: job.id },
		};
	};

	pi.registerTool({
		name: "Agent",
		label: "Agent",
		description: [
			"Launch a sub-agent with its own context window. Set run_in_background: true to return immediately:",
			"the session is woken with the agent's final report when it finishes, so end your turn instead of waiting.",
			"Foreground (default) blocks until the agent is done. Prefer background for anything longer than a minute,",
			"and launch independent agents in the same turn so they run in parallel.",
			"subagent_type names an agent from ~/.pi/agent/agents (repo-scout, implementer, verifier, ...); omit it for a general-purpose agent.",
			"resume continues a finished background agent with its full context instead of starting a cold one.",
		].join(" "),
		promptSnippet: "Launch a sub-agent, optionally in the background (run_in_background) so your turn is not blocked",
		promptGuidelines: [
			"Use Agent with run_in_background: true instead of subagent whenever you delegate work that takes more than a minute or when other work can proceed: the result wakes you as a follow-up message, so end your turn after launching instead of waiting.",
			"Use Agent to launch independent sub-agents in the same turn so they run in parallel; the blocking subagent tool serialises you behind each child.",
		],
		parameters: Type.Object({
			description: Type.String({ description: "Short label (3-6 words) shown in job lists" }),
			prompt: Type.String({ description: "The full task, including every piece of context the agent needs" }),
			subagent_type: Type.Optional(Type.String({ description: "Agent name, e.g. repo-scout" })),
			run_in_background: Type.Optional(Type.Boolean({ description: "Return at once; the result arrives as a follow-up message" })),
			cwd: Type.Optional(Type.String({ description: "Working directory for the agent (default: current)" })),
			resume: Type.Optional(
				Type.String({
					description: "Job id of a finished background agent, or of a popped one whose pane is closed, to continue with its full context. `prompt` is then the next message to it. Needs run_in_background.",
				}),
			),
		}),

		async execute(_id, params, signal, onUpdate, ctx) {
			return startAgent(params, signal, onUpdate, ctx);
		},
	});

	// ------------------------------------------------------------- Workflow

	const loadCache = (file: string): Record<string, unknown> => {
		try {
			return JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
		} catch {
			return {};
		}
	};

	pi.registerTool({
		name: "Workflow",
		label: "Workflow",
		description: [
			"Run a saved workflow script (e.g. ~/.claude/workflows/plan.js or subtask.js) in the background.",
			"Returns a run id at once; the session is woken with the script's structured result when it finishes, so end your turn.",
			"resumeFromRunId replays finished stages of an earlier run from cache after a crash or a changed answer.",
		].join(" "),
		promptSnippet: "Run a saved workflow script (plan.js, subtask.js) in the background; the result arrives as a follow-up message",
		promptGuidelines: [
			"Use Workflow to run ~/.claude/workflows/*.js scripts; it returns a run id immediately, so record the run id and end your turn until the result message arrives.",
		],
		parameters: Type.Object({
			scriptPath: Type.String({ description: "Absolute path to the workflow script (~ is expanded)" }),
			args: Type.Optional(Type.Any({ description: "The script's `args` object" })),
			resumeFromRunId: Type.Optional(Type.String({ description: "Run id to resume from (finished stages come from cache)" })),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			const scriptPath = expandHome(params.scriptPath);
			let source: string;
			try {
				source = fs.readFileSync(scriptPath, "utf-8");
			} catch (err) {
				return { content: [{ type: "text", text: `Cannot read ${scriptPath}: ${String(err)}` }], details: {}, isError: true };
			}
			const agents = discoverAgents(ctx.cwd, "user").agents;
			const defaults = dispatchDefaults(ctx);
			const name = path.basename(scriptPath, ".js");
			if (params.resumeFromRunId !== undefined) {
				if (!/^[\w-]+$/.test(params.resumeFromRunId)) {
					return { content: [{ type: "text", text: 'resumeFromRunId must contain only letters, digits, "_" and "-"' }], details: {}, isError: true };
				}
				if (jobs.get(params.resumeFromRunId)?.status === "running") {
					return { content: [{ type: "text", text: `Run ${params.resumeFromRunId} is still running. Wait for it, or cancel it, before you resume it.` }], details: {}, isError: true };
				}
			}
			const runId = params.resumeFromRunId ?? shortId("wf");
			const job = newJob("workflow", name, runId);
			const cacheFile = path.join(job.dir, "stages.json");
			const stored = loadCache(cacheFile);
			const cache: StageCache = {
				get: (key) => stored[key],
				set: (key, value) => {
					stored[key] = value;
					fs.writeFileSync(cacheFile, JSON.stringify(stored));
				},
			};

			const runStage = async (prompt: string, options: { agentType?: string; schema?: unknown; model?: string; effort?: string; label?: string }) => {
				const def = options.agentType ? agents.find((a) => a.name === options.agentType) : undefined;
				if (options.agentType && !def) {
					job.log.push(`unknown agent type ${options.agentType}`);
					return null;
				}
				const spec = resolveSpec(def, defaults, options);
				const task = options.schema ? `${prompt}\n${schemaInstruction(options.schema)}` : prompt;
				const base = { cwd: ctx.cwd, systemPrompt: def?.systemPrompt, model: spec.model, thinking: spec.thinking, tools: def?.tools, timeoutMs: AGENT_TIMEOUT_MS, signal: job.abort.signal };
				const account = (r: AgentRunResult) => {
					addUsage(job.usage, r.usage);
					if (r.model) job.models.add(r.model);
				};
				const live = new LiveAgent(options.label ?? options.agentType ?? "agent", options.agentType);
				job.agents.push(live);
				const result = await semaphore.run(() => traced(options.agentType ?? "general-purpose", options.label ?? options.agentType ?? "agent", job.phase ?? "", base.cwd, (onTool) => runAgentProcess({ ...base, task, live, onTool, onActivity: (a) => (job.activity = `${options.label ?? options.agentType}: ${a}`) })));
				account(result);
				if (!result.ok) {
					job.log.push(`${options.label ?? options.agentType} failed: ${result.error}`);
					return null;
				}
				if (!options.schema) return result.output;
				let parsed = parseStructured(result.output, options.schema);
				if (parsed.value === undefined) {
					job.log.push(`${options.label ?? options.agentType}: output not valid, repairing (${parsed.problems.join("; ")})`);
					const repair = await semaphore.run(() =>
						runAgentProcess({ cwd: ctx.cwd, task: repairTask(result.output, options.schema, parsed.problems), model: spec.model, noTools: true, timeoutMs: 10 * 60_000, signal: job.abort.signal }),
					);
					account(repair);
					parsed = repair.ok ? parseStructured(repair.output, options.schema) : parsed;
				}
				return parsed.value ?? null;
			};

			job.done = (async () => {
				try {
					const result = await runWorkflowSource(source, params.args, {
						cache,
						agent: runStage,
						onPhase: (title) => (job.phase = title),
						onLog: (message) => job.log.push(message),
						onStage: ({ options, status }) => {
							const label = options.label ?? options.agentType ?? "agent";
							const entry = job.stages.find((s) => s.label === label);
							if (entry) entry.status = status;
							else job.stages.push({ label, agent: options.agentType ?? "-", status });
						},
					});
					if (job.abort.signal.aborted) return finish(job, "cancelled", "(cancelled)");
					const status = (result as { status?: string } | null)?.status;
					const body = JSON.stringify(result, null, 2);
					const logs = job.log.length ? `\n\nLog:\n${job.log.map((l) => `- ${l}`).join("\n")}` : "";
					finish(job, "completed", `Workflow ${name} run ${runId} returned${status ? ` status ${status}` : ""}:\n\n${body}${logs}`);
				} catch (err) {
					finish(job, job.abort.signal.aborted ? "cancelled" : "failed", `FAILED: ${String(err)}\n\nResume with Workflow({ scriptPath, args, resumeFromRunId: "${runId}" }).`);
				}
			})();

			return {
				content: [
					{
						type: "text",
						text: `Started workflow ${name} in the background, run id ${runId}. Record the run id in your state file. The result arrives as a follow-up message; end your turn now.`,
					},
				],
				details: { runId },
			};
		},
	});

	// ------------------------------------------------------------- AgentJobs

	/** Usage of finished children plus what the running ones have used so far. */
	const usageOf = (job: Job): UsageStats => {
		const u = { ...job.usage };
		for (const a of job.agents) {
			if (a.finished) continue;
			u.turns += a.usage.turns;
			u.output += a.usage.output;
			u.cost += a.usage.cost;
		}
		return u;
	};

	/** `running · 3m12s · 12 turns · ↓4k tok · $0.42 · model` */
	const stats = (job: Job): string => `${job.status} · ${formatDuration((job.endedAt ?? Date.now()) - job.startedAt)} · ${formatUsage(usageOf(job))}${modelNote(job)}`;

	const describe = (job: Job, detailed: boolean): string => {
		const head = `${job.id} · ${job.kind} · ${job.label} · ${stats(job)}`;
		if (!detailed) return head;
		const lines = [head];
		if (job.phase) lines.push(`phase: ${job.phase}`);
		if (job.activity) lines.push(`now: ${job.activity}`);
		for (const s of job.stages) lines.push(`  ${s.status.padEnd(7)} ${s.label} (${s.agent})`);
		for (const l of job.log.slice(-8)) lines.push(`  log: ${l}`);
		if (job.resultFile) lines.push(`result: ${job.resultFile}`);
		if (job.agents[0]?.sessionFile) lines.push(`session: ${job.agents[0].sessionFile}`);
		return lines.join("\n");
	};

	pi.registerTool({
		name: "AgentJobs",
		label: "AgentJobs",
		description: "Inspect background agents and workflows started in this session: list, status <id>, wait [id] [timeoutSeconds], cancel <id>, result <id>. Waiting blocks the turn; prefer ending your turn and letting the result wake you.",
		parameters: Type.Object({
			action: StringEnum(["list", "status", "wait", "cancel", "result"] as const),
			id: Type.Optional(Type.String()),
			timeoutSeconds: Type.Optional(Type.Number({ description: "wait: give up after this many seconds (default 600)" })),
		}),

		async execute(_id, params) {
			const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: {}, isError });
			const job = params.id ? jobs.get(params.id) : undefined;
			if (params.action === "list") {
				return text([...jobs.values()].map((j) => describe(j, false)).join("\n") || "No background jobs in this session.");
			}
			if (!job && params.action !== "wait") return text(`Unknown job id ${params.id ?? "(none)"}`, true);
			switch (params.action) {
				case "status":
					return text(describe(job!, true));
				case "result":
					return text(job!.resultFile && fs.existsSync(job!.resultFile) ? fs.readFileSync(job!.resultFile, "utf-8") : "Still running.");
				case "cancel":
					job!.abort.abort();
					return text(`Cancelling ${job!.id}.`);
				case "wait": {
					const targets = job ? [job] : [...jobs.values()].filter((j) => j.status === "running");
					const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), (params.timeoutSeconds ?? 600) * 1000));
					const outcome = await Promise.race([Promise.all(targets.map((j) => j.done)).then(() => "done"), timeout]);
					return text(outcome === "timeout" ? "Timed out; still running:\n" + targets.filter((j) => j.status === "running").map((j) => describe(j, false)).join("\n") : targets.map((j) => describe(j, false)).join("\n") || "Nothing was running.");
				}
			}
			return text("Unknown action", true);
		},
	});

	// ------------------------------------------------------------ jump in

	const viewOf = (job: Job): JobView => ({
		id: job.id,
		kind: job.kind,
		label: job.label,
		get status() {
			return job.status;
		},
		agents: job.agents,
		describe: () => stats(job),
	});
	// Continue an `Agent` job as a pi session in a Rex pane; returns why it cannot. A running child is
	// aborted and must exit first: two processes must never write the same session file.
	const popOut = (ctx: ExtensionContext, job: Job): string | undefined => {
		if (job.kind !== "agent") return "pop-out is not supported for workflows yet";
		if (!rexContext()) return "pop-out needs Rex: run pi inside a Rex session (REX_SESSION and REX_BLOCK are unset)";
		const live = job.agents[0];
		const file = live?.sessionFile;
		if (job.inPane) return `${job.id} is already in a pane; to resume it again: pi --session ${file}`;
		if (!live?.resume || !file) return live?.status === "starting" ? `${job.id} waits for a free slot and has no session yet` : `${job.id} has no saved session`;
		if (!fs.existsSync(file)) return `${job.id} has not saved its session yet (pi writes it after the first message); try again in a moment`;
		const writer = sessionWriter(file, sessionUsers(), job.id);
		if (writer) return `${writer} uses this session now; two processes must not write the same session`;
		job.inPane = true;
		const resume = live.resume;
		void (async () => {
			if (job.status === "running") {
				ctx.ui.notify(`Stopping ${job.id} to move it to a pane…`, "info");
				live.requestPopOut();
				await job.done;
			}
			const args = ["--session", file, "--name", resume.name];
			if (resume.model) args.push("--model", resume.model);
			if (resume.tools?.length) args.push("--tools", resume.tools.join(","));
			if (resume.systemPrompt?.trim()) {
				const sys = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-bg-popout-")), "system.md");
				fs.writeFileSync(sys, resume.systemPrompt, { encoding: "utf-8", mode: 0o600 });
				args.push("--append-system-prompt", sys);
			}
			if (job.status === "popped") args.push(POPPED_MESSAGE);
			const block = await openPane(pi, { label: resume.name, cwd: resume.cwd, command: ["pi", ...args] });
			ctx.ui.notify(`${job.id} continues in a Rex pane${block ? ` (block ${block})` : ""}. Session: ${file}`, "info");
		})().catch((err) => {
			job.inPane = false;
			ctx.ui.notify(`${job.id}: ${String((err as Error)?.message ?? err)}. Resume it by hand: pi --session ${file}`, "error");
		});
		return undefined;
	};

	const viewerDeps = (ctx: ExtensionContext): ViewerDeps => ({
		cancel: (view) => jobs.get(view.id)?.abort.abort(),
		popOut: (view) => {
			const job = jobs.get(view.id);
			return job ? popOut(ctx, job) : `unknown job ${view.id}`;
		},
	});
	const views = () => [...jobs.values()].map(viewOf);

	const jumpIn = async (ctx: ExtensionContext, id?: string) => {
		if (!ctx.hasUI) return;
		const job = id ? jobs.get(id) : undefined;
		if (id && !job) {
			ctx.ui.notify(`Unknown background job ${id}. Known: ${[...jobs.keys()].join(", ") || "none"}`, "warning");
			return;
		}
		if (job) await openJobViewer(ctx, viewOf(job), viewerDeps(ctx));
		else await browseJobs(ctx, views, viewerDeps(ctx));
	};

	// Other extensions (rex-agents: the left-arrow gesture) reach jobs through the shared bus.
	// `bg-agents:list` is answered at once, through `reply`, so a caller can use the jobs in the same tick.
	const unsubscribe: Array<() => void> = [];
	pi.on("session_start", () => {
		unsubscribe.push(
			pi.events.on("bg-agents:list", (data: unknown) => (data as { reply?: (jobs: JobView[]) => void })?.reply?.(views())),
			pi.events.on("bg-agents:open", (data: unknown) => {
				const { ctx, id } = data as { ctx: ExtensionContext; id?: string };
				void jumpIn(ctx, id);
			}),
		);
	});
	pi.on("session_shutdown", () => {
		for (const off of unsubscribe.splice(0)) off();
	});

	pi.registerCommand("bg", {
		description: "Jump into background agents: /bg (pick one), /bg <id> (open it), /bg list (print status), /bg pop <id> (continue it in a Rex pane), /bg attach <id> [message] (hand a popped agent back to the background)",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim();
			const [verb, id, ...note] = arg.split(/\s+/);
			if (verb === "attach") {
				if (!id) {
					ctx.ui.notify(`Usage: /bg attach <id> [message]. Popped jobs: ${[...jobs.values()].filter((j) => j.status === "popped").map((j) => j.id).join(", ") || "none"}`, "warning");
					return;
				}
				const prompt = note.length ? `${ATTACH_MESSAGE}\n\nThe owner adds: ${note.join(" ")}` : ATTACH_MESSAGE;
				const result = await startAgent({ resume: id, run_in_background: true, description: jobs.get(id)?.label ?? `${id} (handed back)`, prompt, keepModel: true }, undefined, undefined, ctx);
				ctx.ui.notify(result.content[0].text, result.isError ? "warning" : "info");
				return;
			}
			if (verb === "pop") {
				const job = id ? jobs.get(id) : undefined;
				const why = job ? popOut(ctx, job) : `Usage: /bg pop <id>. Known: ${[...jobs.keys()].join(", ") || "none"}`;
				if (why) ctx.ui.notify(why, "warning");
				return;
			}
			if (arg === "list" || !ctx.hasUI) {
				const lines = [...jobs.values()].map((j) => describe(j, true));
				ctx.ui.notify(lines.join("\n\n") || "No background jobs.", "info");
				return;
			}
			await jumpIn(ctx, arg || undefined);
		},
	});
}
