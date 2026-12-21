/**
 * Full-screen viewer for a running background agent and overlay job picker:
 *
 * - `browseJobs`    a list of this session's background jobs; Enter opens one.
 * - `AgentViewer`   a 100%x100% full-screen overlay showing the child's live transcript with pi's
 *                   own chat components plus a steering input line. Esc returns to the list; ← on
 *                   an empty input returns to the parent.
 */

import {
	AssistantMessageComponent, createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition,
	createLsToolDefinition, createPowerShellToolDefinition, createReadToolDefinition, createWriteToolDefinition, DynamicBorder,
	type ExtensionContext, getMarkdownTheme, type Theme, type ToolDefinition, ToolExecutionComponent, type ToolRenderers, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, type Focusable, Input, Key, type MarkdownTheme, matchesKey, type OverlayOptions, type SelectItem, SelectList, Text, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { LiveAgent, TranscriptItem } from "./live-agent.ts";
import { formatDuration, stateLabel, type Style } from "./transcript.ts";

/** What the viewer and job list need to know about a job. `index.ts` builds one per job. */
export interface JobView {
	id: string;
	kind: "agent" | "workflow";
	label: string;
	status: "running" | "completed" | "failed" | "cancelled" | "popped";
	/** The children of the job, oldest first. A workflow adds one per stage; an `Agent` job has one. */
	agents: LiveAgent[];
	/** One line for the list: state, time, usage. */
	describe(): string;
}

export interface ViewerDeps {
	/** Stop the whole job (kills its children). */
	cancel(job: JobView): void;
	/** Continue the job as its own pi session in a Rex pane. Returns why it cannot, or nothing. */
	popOut(job: JobView): string | undefined;
}

export type CloseReason = "back" | "return";

const styleOf = (theme: Theme): Style => ({
	dim: (s) => theme.fg("dim", s),
	accent: (s) => theme.fg("accent", s),
	warn: (s) => theme.fg("warning", s),
	error: (s) => theme.fg("error", s),
	ok: (s) => theme.fg("success", s),
	bold: (s) => theme.bold(s),
});

const pad = (s: string, width: number) => s + " ".repeat(Math.max(0, width - visibleWidth(s)));
const FALLBACK_RENDERER: ToolRenderers = {};

// Header, divider/status rule, input line, footer hints.
const CHROME_ROWS = 4;
const FLASH_MS = 4000;

type Slot =
	| { kind: "user"; component: UserMessageComponent }
	| { kind: "assistant"; component: AssistantMessageComponent; version: number }
	| { kind: "tool"; component: ToolExecutionComponent; version: number; started: boolean; argsComplete: boolean; hasFinalResult: boolean }
	| { kind: "note"; component: Text };

const TOOL_FACTORIES: Record<string, (cwd: string) => ToolDefinition<any, any, any>> = {
	read: createReadToolDefinition, bash: createBashToolDefinition, powershell: createPowerShellToolDefinition,
	edit: createEditToolDefinition, write: createWriteToolDefinition, grep: createGrepToolDefinition,
	find: createFindToolDefinition, ls: createLsToolDefinition,
};

export const VIEWER_OVERLAY_OPTIONS: OverlayOptions = {
	width: "100%",
	maxHeight: "100%",
	anchor: "top-left",
	margin: 0,
};

export class AgentViewer implements Component, Focusable {
	readonly capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly job: JobView;
	private readonly deps: ViewerDeps;
	private readonly onClose: (reason: CloseReason) => void;
	private readonly cwd: string;
	private readonly input: Input;
	private readonly style: Style;
	private readonly markdownTheme: MarkdownTheme;
	private readonly toolUi: TUI;
	private readonly renderersByCwd = new Map<string, ToolRenderers>();
	private readonly slots = new Map<TranscriptItem, Slot>();
	private slotsAgent?: LiveAgent;
	private syncing = false;
	private index = 0;
	private pinned = false;
	private scrollBack = 0;
	private lastTotal = 0;
	private lastWidth = 0;
	private armedCancel = false;
	private flash?: { text: string; until: number };
	private linesCache?: { key: string; lines: string[] };
	private readonly subscribed = new Map<LiveAgent, () => void>();
	private readonly timer: ReturnType<typeof setInterval>;
	private closed = false;
	private _focused = false;

	constructor(tui: TUI, theme: Theme, job: JobView, deps: ViewerDeps, onClose: (reason: CloseReason) => void, cwd = process.cwd()) {
		this.tui = tui;
		this.theme = theme;
		this.job = job;
		this.deps = deps;
		this.onClose = onClose;
		this.cwd = cwd;
		this.style = styleOf(theme);
		this.markdownTheme = getMarkdownTheme();
		this.input = new Input({ prompt: "> ", placeholder: "steer the agent…", placeholderStyle: (s) => theme.fg("dim", s) });
		this.input.onSubmit = (value) => this.submit(value);
		this.toolUi = {
			requestRender: () => {
				this.linesCache = undefined;
				if (!this.syncing) this.tui.requestRender();
			},
		} as TUI;
		this.syncAgents();
		this.timer = setInterval(() => {
			this.syncAgents();
			this.tui.requestRender();
		}, 1000);
		this.timer.unref();
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	// ----------------------------------------------------------------- state

	private agent(): LiveAgent | undefined {
		return this.job.agents[Math.min(this.index, this.job.agents.length - 1)];
	}

	private rendererFor(name: string, cwd: string): ToolRenderers {
		const key = `${cwd}\0${name}`;
		let def = this.renderersByCwd.get(key);
		if (!def) {
			def = TOOL_FACTORIES[name]?.(cwd) ?? FALLBACK_RENDERER;
			this.renderersByCwd.set(key, def);
		}
		return def;
	}

	private syncAgents(): void {
		for (const a of this.job.agents) {
			if (!this.subscribed.has(a)) this.subscribed.set(a, a.subscribe(() => this.tui.requestRender()));
		}
		if (!this.pinned) {
			const running = this.job.agents.map((a, i) => ({ a, i })).filter(({ a }) => !a.finished);
			const next = running.length ? running[running.length - 1].i : this.job.agents.length - 1;
			if (next >= 0 && next !== this.index) {
				this.index = next;
				this.scrollBack = 0;
			}
		}
	}

	private say(text: string): void {
		this.flash = { text, until: Date.now() + FLASH_MS };
	}

	private submit(value: string): void {
		const agent = this.agent();
		this.input.setValue("");
		if (!value.trim()) return;
		if (!agent) return this.say("nothing is running yet");
		const result = agent.steer(value);
		if (result.ok) {
			this.scrollBack = 0;
			this.say("sent. The agent reads it after the tool calls of its current turn.");
		} else this.say(`not sent: ${result.reason}`);
	}

	private clearSlots(): void {
		this.syncing = true;
		try {
			// Finalize partial tools so built-in renderers (e.g. bash timer) clear any interval.
			for (const slot of this.slots.values()) {
				if (slot.kind === "tool" && !slot.hasFinalResult) slot.component.updateResult({ content: [], isError: false }, false);
			}
			this.slots.clear();
		} finally {
			this.syncing = false;
		}
		this.linesCache = undefined;
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.timer);
		for (const off of this.subscribed.values()) off();
		this.subscribed.clear();
		this.clearSlots();
	}

	private close(reason: CloseReason): void {
		if (this.closed) return;
		this.dispose();
		this.onClose(reason);
	}

	// ----------------------------------------------------------------- input

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			if (this.armedCancel) this.armedCancel = false;
			else return this.close("back");
		} else if (matchesKey(data, Key.ctrl("x"))) {
			if (this.job.status !== "running") this.say("this job has already finished");
			else if (this.armedCancel) {
				this.armedCancel = false;
				this.deps.cancel(this.job);
				this.say("cancelling the job…");
			} else this.armedCancel = true;
		} else {
			this.armedCancel = false;
			const page = Math.max(1, this.bodyRows() - 1);
			if (matchesKey(data, Key.left) && this.input.getValue().length === 0) return this.close("return");
			if (matchesKey(data, Key.up)) this.scrollBack += 1;
			else if (matchesKey(data, Key.down)) this.scrollBack = Math.max(0, this.scrollBack - 1);
			else if (matchesKey(data, Key.pageUp)) this.scrollBack += page;
			else if (matchesKey(data, Key.pageDown)) this.scrollBack = Math.max(0, this.scrollBack - page);
			else if (matchesKey(data, Key.home)) this.scrollBack = Number.MAX_SAFE_INTEGER;
			else if (matchesKey(data, Key.end)) this.scrollBack = 0;
			else if (matchesKey(data, Key.tab)) {
				if (this.job.agents.length > 1) {
					this.index = (this.index + 1) % this.job.agents.length;
					this.pinned = true;
					this.scrollBack = 0;
				}
			} else if (matchesKey(data, Key.ctrl("o"))) {
				const why = this.deps.popOut(this.job);
				if (!why) return this.close("return");
				this.say(`not popped out: ${why}`);
			} else if (this.agent()?.active) this.input.handleInput(data);
			else if (data.length === 1 && data >= " ") this.say(this.agent()?.status === "starting" ? "this agent has not started yet" : "this agent has already finished");
		}
		this.tui.requestRender();
	}

	invalidate(): void {
		this.linesCache = undefined;
		for (const slot of this.slots.values()) slot.component.invalidate();
		this.input.invalidate();
	}

	// ---------------------------------------------------------------- render

	private bodyRows(): number {
		return Math.max(0, Math.max(1, this.tui.terminal.rows) - CHROME_ROWS);
	}

	private syncSlots(agent: LiveAgent): void {
		if (agent !== this.slotsAgent) {
			this.clearSlots();
			this.slotsAgent = agent;
			this.lastTotal = 0;
		}
		this.syncing = true;
		try {
			const cwd = agent.resume?.cwd ?? this.cwd;
			const seen = new Set<TranscriptItem>();
			for (const item of agent.transcript) {
				seen.add(item);
				const slot = this.slots.get(item);
				if (item.kind === "user") {
					if (!slot) this.slots.set(item, { kind: "user", component: new UserMessageComponent(item.text, this.markdownTheme) });
				} else if (item.kind === "assistant") {
					if (!slot) {
						const component = new AssistantMessageComponent(undefined, false, this.markdownTheme);
						component.updateContent(item.message as any, item.streaming);
						this.slots.set(item, { kind: "assistant", component, version: item.version });
					} else if (slot.kind === "assistant" && slot.version !== item.version) {
						slot.component.updateContent(item.message as any, item.streaming);
						slot.version = item.version;
					}
				} else if (item.kind === "tool") {
					const tool = item.tool;
					let toolSlot = slot?.kind === "tool" ? slot : undefined;
					if (!toolSlot) {
						const component = new ToolExecutionComponent(tool.name, tool.id, tool.args, { showImages: false }, this.rendererFor(tool.name, cwd), this.toolUi, cwd);
						toolSlot = { kind: "tool", component, version: -1, started: false, argsComplete: false, hasFinalResult: false };
						this.slots.set(item, toolSlot);
					}
					if (toolSlot.version !== tool.version) {
						if (toolSlot.version >= 0) toolSlot.component.updateArgs(tool.args);
						if (tool.started && !toolSlot.started) {
							toolSlot.component.markExecutionStarted();
							toolSlot.started = true;
						}
						if (tool.argsComplete && !toolSlot.argsComplete) {
							toolSlot.component.setArgsComplete();
							toolSlot.argsComplete = true;
						}
						if (tool.result) {
							toolSlot.component.updateResult(tool.result, tool.isPartial);
							toolSlot.hasFinalResult = !tool.isPartial;
						}
						toolSlot.version = tool.version;
					}
				} else if (item.kind === "note") {
					if (!slot) this.slots.set(item, { kind: "note", component: new Text(this.theme.fg("dim", `· ${item.text}`), 1, 0) });
				}
			}
			for (const [item, slot] of this.slots) {
				if (seen.has(item)) continue;
				if (slot.kind === "tool" && !slot.hasFinalResult) slot.component.updateResult({ content: [], isError: false }, false);
				this.slots.delete(item);
			}
		} finally {
			this.syncing = false;
		}
	}

	private renderTranscript(agent: LiveAgent, width: number): string[] {
		this.syncSlots(agent);
		const key = `${this.index}:${agent.version}:${width}`;
		if (this.linesCache?.key === key) return this.linesCache.lines;
		const lines: string[] = [];
		for (const item of agent.transcript) {
			const slot = this.slots.get(item);
			if (!slot) continue;
			if ((item.kind === "user" || item.kind === "note") && lines.length > 0) lines.push("");
			for (const line of slot.component.render(width)) lines.push(line);
		}
		while (lines.length && lines[lines.length - 1] === "") lines.pop();
		this.linesCache = { key, lines };
		return lines;
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		const totalRows = Math.max(1, this.tui.terminal.rows);
		const rows = Math.max(0, totalRows - CHROME_ROWS);
		const agent = this.agent();

		let body: string[] = [];
		let hidden = 0;
		if (agent && rows > 0) {
			const all = this.renderTranscript(agent, w);
			// Keep the same lines in view when new output arrives at the same width while scrolled up.
			if (this.scrollBack > 0 && w === this.lastWidth && all.length > this.lastTotal) {
				this.scrollBack += all.length - this.lastTotal;
			}
			this.lastTotal = all.length;
			this.lastWidth = w;
			this.scrollBack = Math.max(0, Math.min(this.scrollBack, Math.max(0, all.length - rows)));
			const end = all.length - this.scrollBack;
			body = all.slice(Math.max(0, end - rows), end);
			hidden = this.scrollBack;
		} else if (!agent && rows > 0) {
			body = [this.style.dim(" starting…")];
		}

		const out: string[] = [this.headerLine(agent, w)];
		for (let i = 0; i < rows; i++) out.push(body[i] ?? "");
		out.push(this.dividerLine(agent, hidden, w));
		out.push(this.inputLine(agent, w));
		out.push(this.hintsLine(w));
		return out.length > totalRows ? out.slice(0, totalRows) : out;
	}

	private headerLine(agent: LiveAgent | undefined, w: number): string {
		const s = this.style;
		let text: string;
		if (!agent) {
			text = `${this.theme.bold(this.job.label)} ${s.dim(`· ${this.job.status}`)}`;
		} else {
			const meta = [agent.agentType, agent.model, formatDuration((agent.endedAt ?? Date.now()) - agent.startedAt), `${agent.usage.turns}t`, `$${agent.usage.cost.toFixed(2)}`]
				.filter(Boolean)
				.join(" · ");
			if (this.job.agents.length > 1) {
				const tabs = this.job.agents
					.map((a, i) => {
						const mark = a.finished ? (a.status === "done" ? "✓" : "✗") : "●";
						const label = `${i + 1} ${a.label} ${mark}`;
						return i === this.index ? s.accent(s.bold(`[${label}]`)) : s.dim(label);
					})
					.join(" ");
				text = `${stateLabel(agent, s)} ${this.theme.bold(this.job.label)} ${s.dim(`· ${meta}`)}  ${tabs}`;
			} else {
				text = `${stateLabel(agent, s)} ${this.theme.bold(agent.label)} ${s.dim(`· ${meta}`)}`;
			}
		}
		return this.theme.bg("selectedBg", pad(truncateToWidth(` ${text}`, w, "…"), w));
	}

	private dividerLine(agent: LiveAgent | undefined, hidden: number, w: number): string {
		const s = this.style;
		let note = "";
		if (this.armedCancel) note = s.warn("Press ctrl+x again to cancel the whole job · any other key keeps it running");
		else if (this.flash && this.flash.until > Date.now()) note = s.warn(this.flash.text);
		else if (hidden > 0) note = s.dim(`↓ ${hidden} more line${hidden === 1 ? "" : "s"} below · end to follow`);
		else if (agent && agent.queue.length > 0) note = s.warn(`⏳ ${agent.queue.length} message${agent.queue.length === 1 ? "" : "s"} queued for next turn`);

		const rule = (n: number) => this.theme.fg("borderMuted", "─".repeat(Math.max(0, n)));
		if (!note) return rule(w);
		const label = ` ${truncateToWidth(note, Math.max(1, w - 6), "…")} `;
		return `${rule(2)}${label}${rule(w - 2 - visibleWidth(label))}`;
	}

	private inputLine(agent: LiveAgent | undefined, w: number): string {
		if (!agent || !agent.active) {
			const msg =
				agent?.status === "starting"
					? " (waiting for a free slot to start)"
					: agent?.status === "settled"
						? " (finishing up · no more messages can be sent)"
						: agent?.status === "popped"
							? " (popped out — continues in a Rex pane)"
							: " (finished)";
			return truncateToWidth(this.style.dim(msg), w, "…");
		}
		return this.input.render(w)[0] ?? "";
	}

	private hintsLine(w: number): string {
		const parts = ["enter steer", "↑↓/pgup/pgdn scroll", "end follow"];
		if (this.job.agents.length > 1) parts.push("tab stage");
		parts.push("ctrl+o pop out", "ctrl+x cancel", "esc list", "← back");
		return truncateToWidth(this.style.dim(` ${parts.join(" · ")}`), w, "…");
	}
}

// ---------------------------------------------------------------- entry points

export async function openJobViewer(ctx: ExtensionContext, job: JobView, deps: ViewerDeps): Promise<CloseReason> {
	return ctx.ui.custom<CloseReason>(
		(tui, theme, _kb, done) => new AgentViewer(tui, theme, job, deps, done, ctx.cwd),
		{ overlay: true, overlayOptions: VIEWER_OVERLAY_OPTIONS },
	);
}

const dot = (j: JobView) => (j.status === "running" ? "●" : j.status === "completed" ? "✓" : j.status === "cancelled" ? "■" : j.status === "popped" ? "↗" : "✗");

async function pickJob(ctx: ExtensionContext, jobs: JobView[]): Promise<string | null> {
	const items: SelectItem[] = jobs.map((j) => ({ value: j.id, label: `${dot(j)} ${j.label}`, description: `${j.id} · ${j.describe()}` }));
	return ctx.ui.custom<string | null>(
		(tui, theme, _kb, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
			container.addChild(new Text(theme.fg("accent", theme.bold("Background agents")), 1, 0));
			const list = new SelectList(items, Math.min(items.length, 12), {
				selectedPrefix: (t) => theme.fg("accent", t),
				selectedText: (t) => theme.fg("accent", t),
				description: (t) => theme.fg("muted", t),
				scrollInfo: (t) => theme.fg("dim", t),
				noMatch: (t) => theme.fg("warning", t),
			});
			list.onSelect = (item) => done(item.value);
			list.onCancel = () => done(null);
			container.addChild(list);
			container.addChild(new Text(theme.fg("dim", "↑↓ navigate · enter jump in · esc close"), 1, 0));
			container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
			return {
				render: (w: number) => container.render(w),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					list.handleInput(data);
					tui.requestRender();
				},
			};
		},
		{ overlay: true },
	);
}

/** The list of jobs, then the viewer of the chosen one; Esc returns to the list, ← returns to parent. */
export async function browseJobs(ctx: ExtensionContext, getJobs: () => JobView[], deps: ViewerDeps): Promise<void> {
	for (;;) {
		const jobs = [...getJobs()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
		if (jobs.length === 0) {
			ctx.ui.notify("No background jobs in this session.", "info");
			return;
		}
		if (jobs.length === 1) {
			await openJobViewer(ctx, jobs[0], deps);
			return;
		}
		const id = await pickJob(ctx, jobs);
		const job = jobs.find((j) => j.id === id);
		if (!job) return;
		const outcome = await openJobViewer(ctx, job, deps);
		if (outcome === "return") return;
	}
}
