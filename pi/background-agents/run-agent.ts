/** Spawns one `pi` process as a sub-agent (JSON event stream) and collects its result. */

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LiveAgent } from "./live-agent.ts";
import type { ToolTiming } from "./timing-log.ts";

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

export interface AgentRunOptions {
	cwd: string;
	task: string;
	systemPrompt?: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	noTools?: boolean;
	signal?: AbortSignal;
	timeoutMs?: number;
	onActivity?: (summary: string) => void;
	/**
	 * Run the child in RPC mode and keep its stdin open, so a human can read its transcript and
	 * steer it while it runs. The runner feeds the child's events to `live` and ends the child when
	 * the run settles. Without it the child runs one-shot in JSON mode and nothing can reach it.
	 */
	live?: LiveAgent;
	/** With `live`: keep the child's session in this directory instead of `--no-session`, so it can be resumed. */
	sessionDir?: string;
	/** With `live`: continue this saved session file; `task` is sent as the next message, as given. */
	resumeSession?: string;
	/** Called when a bash call of the child ends, with its duration (for the timing log). */
	onTool?: (timing: ToolTiming) => void;
}

export interface AgentRunResult {
	ok: boolean;
	output: string;
	exitCode: number;
	stopReason?: string;
	error?: string;
	aborted: boolean;
	timedOut: boolean;
	/** The owner popped the agent out (`LiveAgent.requestPopOut`): the child stopped early, on purpose. */
	poppedOut: boolean;
	model?: string;
	usage: UsageStats;
	durationMs: number;
}

export const emptyUsage = (): UsageStats => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 });

export function addUsage(into: UsageStats, add: UsageStats): void {
	into.input += add.input;
	into.output += add.output;
	into.cacheRead += add.cacheRead;
	into.cacheWrite += add.cacheWrite;
	into.cost += add.cost;
	into.turns += add.turns;
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	// Test hook: run another executable in place of pi (test/live-agent.test.mjs uses a fake RPC child).
	if (process.env.PI_BG_PI_BIN) return { command: process.env.PI_BG_PI_BIN, args };
	const script = process.argv[1];
	if (script && !script.startsWith("/$bunfs/root/") && fs.existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	const exec = path.basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(exec)) return { command: "pi", args };
	return { command: process.execPath, args };
}

type Part = { type: string; text?: string; name?: string; arguments?: Record<string, unknown> };
type Msg = { role: string; content?: Part[]; usage?: Record<string, any>; model?: string; stopReason?: string; errorMessage?: string };

function lastAssistantText(messages: Msg[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "assistant") continue;
		const text = (m.content ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n").trim();
		if (text) return text;
	}
	return "";
}

type KillableProc = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">;
export type RunningChild = { proc: KillableProc; poppedOut: () => boolean };

/** Signal the child's process group (pgid = pid when detached), falling back to the child alone. */
export function killGroup(proc: KillableProc, signal: NodeJS.Signals): void {
	if (proc.pid && proc.pid > 0) {
		try { process.kill(-proc.pid, signal); return; } catch {}
	}
	try { proc.kill(signal); } catch {}
}

/** SIGKILL every still-running, non-popped child group; registered on process exit so orphans die with pi. */
export function killRunningChildren(children: Iterable<RunningChild>, kill = killGroup): void {
	for (const c of children) {
		if (!c.poppedOut() && c.proc.exitCode == null && c.proc.signalCode == null) kill(c.proc, "SIGKILL");
	}
}

const runningChildren = new Set<RunningChild>();
let exitHookRegistered = false;
function trackChild(child: RunningChild): () => void {
	if (!exitHookRegistered) {
		exitHookRegistered = true;
		process.once("exit", () => killRunningChildren(runningChildren));
	}
	runningChildren.add(child);
	return () => { runningChildren.delete(child); };
}

export async function runAgentProcess(options: AgentRunOptions): Promise<AgentRunResult> {
	const started = Date.now();
	const live = options.live;
	const session = options.resumeSession ? ["--session", options.resumeSession] : options.sessionDir ? ["--session-dir", options.sessionDir] : ["--no-session"];
	const args = live ? ["--mode", "rpc", ...session] : ["--mode", "json", "-p", "--no-session"];
	if (options.model) args.push("--model", options.model);
	if (options.thinking) args.push("--thinking", options.thinking);
	if (options.noTools) args.push("--no-tools");
	else if (options.tools && options.tools.length > 0) args.push("--tools", options.tools.join(","));

	let tmpDir: string | null = null;
	if (options.systemPrompt?.trim()) {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bg-agent-"));
		const file = path.join(tmpDir, "system-prompt.md");
		fs.writeFileSync(file, options.systemPrompt, { encoding: "utf-8", mode: 0o600 });
		args.push("--append-system-prompt", file);
	}
	const taskMessage = options.resumeSession ? options.task : `Task: ${options.task}`;
	if (!live) args.push(taskMessage);

	const messages: Msg[] = [];
	const usage = emptyUsage();
	let stderr = "";
	let model: string | undefined = options.model;
	let stopReason: string | undefined;
	let errorMessage: string | undefined;
	let aborted = false;
	let timedOut = false;
	let poppedOut = false;

	const exitCode = await new Promise<number>((resolve) => {
		const inv = piInvocation(args);
		const proc = spawn(inv.command, inv.args, {
			cwd: options.cwd,
			shell: false,
			detached: true,
			stdio: [live ? "pipe" : "ignore", "pipe", "pipe"],
			env: { ...process.env, PI_BG_AGENTS_CHILD: "1" },
		});
		const untrack = trackChild({ proc, poppedOut: () => poppedOut });
		let buffer = "";
		const bashStarts = new Map<string, { at: number; command: string }>();

		const send = (cmd: object) => {
			if (proc.stdin?.writable) proc.stdin.write(`${JSON.stringify(cmd)}\n`);
		};
		// Closing stdin makes an RPC child exit once it is idle. If it does not, kill it.
		const endInput = () => {
			if (!proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) return;
			proc.stdin.end();
			const t = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) killGroup(proc, "SIGTERM");
			}, 10_000);
			t.unref();
			proc.on("close", () => clearTimeout(t));
		};
		if (live) {
			proc.stdin?.on("error", () => {}); // the child can exit while we write
			live.attach((line) => {
				if (!proc.stdin?.writable) throw new Error("the agent process is not running");
				proc.stdin.write(`${line}\n`);
			}, () => {
				if (poppedOut) return;
				poppedOut = true;
				// pi answers `abort` once idle, then the child exits on closed stdin. Close it anyway after 10 s.
				send({ type: "abort" });
				const t = setTimeout(endInput, 10_000);
				t.unref();
				proc.on("close", () => clearTimeout(t));
			});
			send({ type: "prompt", message: taskMessage });
			if (options.sessionDir || options.resumeSession) send({ type: "get_state" });
		}

		const handle = (line: string) => {
			if (!line.trim()) return;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			live?.ingest(event);
			if (event.type === "tool_execution_start" && event.toolName === "bash") {
				bashStarts.set(event.toolCallId, { at: Date.now(), command: String(event.args?.command ?? "") });
			} else if (event.type === "tool_execution_end" && bashStarts.has(event.toolCallId)) {
				const start = bashStarts.get(event.toolCallId)!;
				bashStarts.delete(event.toolCallId);
				options.onTool?.({ tool: "bash", command: start.command, ms: Date.now() - start.at, error: event.isError === true });
			}
			if (event.type === "extension_ui_request") {
				// RPC mode turns dialogs into requests that block until answered. Json mode had no UI and
				// every dialog took its default, so answer "cancelled" to keep that behavior.
				if (["select", "confirm", "input", "editor"].includes(event.method)) send({ type: "extension_ui_response", id: event.id, cancelled: true });
				return;
			}
			if (live && event.type === "response" && event.command === "prompt" && event.success === false) {
				errorMessage = `prompt rejected: ${event.error ?? "unknown error"}`;
				stopReason = "error";
				endInput();
				return;
			}
			if (live && event.type === "response" && event.command === "get_state") {
				live.sessionFile = event.data?.sessionFile;
				return;
			}
			if (live && poppedOut && event.type === "response" && event.command === "abort") {
				endInput();
				return;
			}
			if (live && event.type === "agent_settled") {
				endInput();
				return;
			}
			if (event.type === "message_end" && event.message) {
				const msg = event.message as Msg;
				messages.push(msg);
				if (msg.role === "assistant") {
					usage.turns++;
					usage.input += msg.usage?.input || 0;
					usage.output += msg.usage?.output || 0;
					usage.cacheRead += msg.usage?.cacheRead || 0;
					usage.cacheWrite += msg.usage?.cacheWrite || 0;
					usage.cost += msg.usage?.cost?.total || 0;
					model ??= msg.model;
					if (msg.stopReason) stopReason = msg.stopReason;
					if (msg.errorMessage) errorMessage = msg.errorMessage;
					const call = (msg.content ?? []).filter((p) => p.type === "toolCall").pop();
					options.onActivity?.(call ? `${call.name}` : "thinking");
				}
			}
		};

		proc.stdout?.on("data", (d) => {
			buffer += d.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const l of lines) handle(l);
		});
		proc.stderr?.on("data", (d) => {
			stderr += d.toString();
		});
		proc.on("close", (code) => {
			untrack();
			if (buffer.trim()) handle(buffer);
			resolve(code ?? 0);
		});
		proc.on("error", (err) => {
			untrack();
			stderr += String(err);
			resolve(1);
		});

		const kill = () => {
			if (poppedOut || proc.exitCode !== null || proc.signalCode !== null) return;
			killGroup(proc, "SIGTERM");
			const t = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null && !poppedOut) killGroup(proc, "SIGKILL");
			}, 5000);
			t.unref();
			proc.on("close", () => clearTimeout(t));
		};
		if (options.signal) {
			const onAbort = () => {
				aborted = true;
				kill();
			};
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		if (options.timeoutMs) {
			const timer = setTimeout(() => {
				timedOut = true;
				kill();
			}, options.timeoutMs);
			proc.on("close", () => clearTimeout(timer));
		}
	});

	if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });

	const output = lastAssistantText(messages);
	const failed = !poppedOut && (exitCode !== 0 || stopReason === "error" || stopReason === "aborted" || aborted || timedOut);
	live?.close(poppedOut ? "popped" : aborted ? "cancelled" : failed ? "failed" : "done");
	return {
		ok: !failed,
		output,
		exitCode,
		stopReason,
		error: failed ? errorMessage || stderr.trim().slice(-2000) || output || "(no output)" : undefined,
		aborted,
		timedOut,
		poppedOut,
		model,
		usage,
		durationMs: Date.now() - started,
	};
}

export class Semaphore {
	private waiting: Array<() => void> = [];
	private active = 0;
	private readonly limit: number;
	constructor(limit: number) {
		this.limit = limit;
	}
	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
		this.active++;
		try {
			return await fn();
		} finally {
			this.active--;
			this.waiting.shift()?.();
		}
	}
}
