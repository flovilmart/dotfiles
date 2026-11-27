/**
 * The overlays that let a human jump into a running background agent:
 *
 * - `browseJobs`    a list of this session's background jobs; Enter opens one.
 * - `AgentViewer`   the live transcript of one job with an input line. Enter sends a steering
 *                   message, which the child delivers after the tool calls of its current turn.
 *                   ctrl+o pops an `Agent` job out into its own pi session in a Rex pane.
 *
 * Layout and key handling live here. What to show comes from `transcript.ts`, the data from
 * `live-agent.ts`. Needs pi's TUI, so it is exercised by running pi, not by `node --test`.
 */

import { DynamicBorder, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, type Focusable, Input, Key, matchesKey, type SelectItem, SelectList, Text, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { LiveAgent } from "./live-agent.ts";
import { formatDuration, liveSummary, type Style, transcriptLines } from "./transcript.ts";

/** What the overlays need to know about a job. `index.ts` builds one per job. */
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

const styleOf = (theme: Theme): Style => ({
	dim: (s) => theme.fg("dim", s),
	accent: (s) => theme.fg("accent", s),
	warn: (s) => theme.fg("warning", s),
	error: (s) => theme.fg("error", s),
	ok: (s) => theme.fg("success", s),
	bold: (s) => theme.bold(s),
});

const pad = (s: string, width: number) => s + " ".repeat(Math.max(0, width - visibleWidth(s)));

// Rows that are not transcript: top rule, 2 header rows, 2 separators, status row, input row, bottom rule.
const CHROME_ROWS = 8;
const FLASH_MS = 4000;

export class AgentViewer implements Component, Focusable {
	private readonly input = new Input();
	private readonly style: Style;
	private index = 0;
	private pinned = false; // the user picked an agent; stop following the newest one
	private scrollBack = 0; // lines between the bottom of the view and the end of the transcript
	private lastTotal = 0;
	private armedCancel = false;
	private flash?: { text: string; until: number };
	private cache?: { key: string; lines: string[] };
	private readonly subscribed = new Map<LiveAgent, () => void>();
	private readonly timer: ReturnType<typeof setInterval>;
	private closed = false;
	private _focused = false;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly job: JobView,
		private readonly deps: ViewerDeps,
		private readonly onClose: () => void,
	) {
		this.style = styleOf(theme);
		this.input.onSubmit = (value) => this.submit(value);
		this.sync();
		this.timer = setInterval(() => {
			this.sync();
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

	/** Subscribe to agents that started since the last call and follow the newest running one. */
	private sync(): void {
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

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.timer);
		for (const off of this.subscribed.values()) off();
		this.subscribed.clear();
		this.onClose();
	}

	// ----------------------------------------------------------------- input

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			if (this.armedCancel) this.armedCancel = false;
			else this.close();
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
			if (matchesKey(data, Key.up)) this.scrollBack += 1;
			else if (matchesKey(data, Key.down)) this.scrollBack -= 1;
			else if (matchesKey(data, Key.pageUp)) this.scrollBack += page;
			else if (matchesKey(data, Key.pageDown)) this.scrollBack -= page;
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
				if (!why) return this.close();
				this.say(`not popped out: ${why}`);
			} else if (this.agent()?.active) this.input.handleInput(data);
			else if (data.length === 1 && data >= " ") this.say(this.agent()?.status === "starting" ? "this agent has not started yet" : "this agent has already finished");
		}
		this.tui.requestRender();
	}

	invalidate(): void {
		this.cache = undefined;
		this.input.invalidate();
	}

	// ---------------------------------------------------------------- render

	private height(): number {
		return Math.max(CHROME_ROWS + 4, this.tui.terminal.rows - 4);
	}

	private bodyRows(): number {
		return this.height() - CHROME_ROWS;
	}

	private wrapped(agent: LiveAgent, inner: number): string[] {
		const key = `${this.job.agents.indexOf(agent)}:${agent.version}:${inner}`;
		if (this.cache?.key === key) return this.cache.lines;
		const lines: string[] = [];
		for (const line of transcriptLines(agent, this.style)) {
			if (line === "") lines.push("");
			else lines.push(...wrapTextWithAnsi(line, inner));
		}
		while (lines.length && lines[lines.length - 1] === "") lines.pop();
		this.cache = { key, lines };
		return lines;
	}

	render(width: number): string[] {
		const w = Math.max(40, width);
		const inner = w - 4;
		const t = this.theme;
		const border = (s: string) => t.fg("accent", s);
		const row = (s: string) => `${border("│")} ${pad(truncateToWidth(s, inner, ""), inner)} ${border("│")}`;
		const rule = (left: string, right: string, title = "") => {
			const text = title ? ` ${truncateToWidth(title, w - 8, "…")} ` : "";
			return border(`${left}─${text}${"─".repeat(Math.max(0, w - 3 - visibleWidth(text)))}${right}`);
		};

		const agent = this.agent();
		const rows = this.bodyRows();
		const out: string[] = [];

		out.push(rule("╭", "╮", `${t.bold(this.job.id)} · ${this.job.label} · ${this.job.status}`));
		out.push(row(this.headerLine(inner)));
		out.push(row(agent ? liveSummary(agent, this.style) : this.style.dim("starting…")));
		out.push(rule("├", "┤"));

		let body: string[] = [];
		let hidden = 0;
		if (agent) {
			const all = this.wrapped(agent, inner);
			// Keep the same lines in view when new output arrives while the user reads further up.
			if (this.scrollBack > 0 && all.length > this.lastTotal) this.scrollBack += all.length - this.lastTotal;
			this.lastTotal = all.length;
			this.scrollBack = Math.max(0, Math.min(this.scrollBack, Math.max(0, all.length - rows)));
			const end = all.length - this.scrollBack;
			body = all.slice(Math.max(0, end - rows), end);
			hidden = this.scrollBack;
		}
		for (let i = 0; i < rows; i++) out.push(row(body[i] ?? ""));

		out.push(rule("├", "┤"));
		out.push(row(this.statusLine(agent, hidden)));
		out.push(row(this.inputLine(agent, inner)));
		out.push(rule("╰", "╯", this.style.dim("enter send · ↑↓ pgup pgdn scroll · end follow · tab agent · ctrl+o pop out · ctrl+x cancel job · esc back")));
		return out;
	}

	private headerLine(inner: number): string {
		const s = this.style;
		if (this.job.agents.length <= 1) {
			const a = this.job.agents[0];
			return a ? s.dim(`${a.agentType ?? "agent"} · ${a.label}`) : "";
		}
		const tabs = this.job.agents.map((a, i) => {
			const mark = a.finished ? (a.status === "done" ? "✓" : "✗") : "●";
			const text = `${i + 1} ${a.label} ${mark}`;
			return i === this.index ? s.accent(s.bold(`[${text}]`)) : s.dim(` ${text} `);
		});
		return truncateToWidth(tabs.join(" "), inner, "…");
	}

	private statusLine(agent: LiveAgent | undefined, hidden: number): string {
		const s = this.style;
		if (this.armedCancel) return s.warn("Press ctrl+x again to cancel the whole job. Any other key keeps it running.");
		if (this.flash && this.flash.until > Date.now()) return s.warn(this.flash.text);
		if (hidden > 0) return s.dim(`↓ ${hidden} more line${hidden === 1 ? "" : "s"} below · end to follow`);
		if (agent && agent.queue.length > 0) return s.warn(`⏳ ${agent.queue.length} message${agent.queue.length === 1 ? "" : "s"} waiting for the agent's next turn`);
		if (agent?.status === "starting") return s.dim("waiting for a free slot to start");
		if (agent?.active) return s.dim(`running for ${formatDuration(Date.now() - agent.startedAt)} · type a message to steer it`);
		if (agent?.status === "settled") return s.dim("finishing up · no more messages can be sent");
		if (agent?.status === "popped") return s.dim("popped out: it continues in a Rex pane · esc to go back");
		return s.dim("this agent has finished · esc to go back");
	}

	private inputLine(agent: LiveAgent | undefined, inner: number): string {
		if (!agent || !agent.active) return this.style.dim(agent?.finished ? "  (finished)" : "  (not accepting messages)");
		return this.input.render(inner)[0] ?? "";
	}
}

// ---------------------------------------------------------------- entry points

export async function openJobViewer(ctx: ExtensionContext, job: JobView, deps: ViewerDeps): Promise<void> {
	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => new AgentViewer(tui, theme, job, deps, () => done()),
		{ overlay: true, overlayOptions: { width: "94%", minWidth: 60, anchor: "center", margin: 1 } },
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

/** The list of jobs, then the viewer of the chosen one; Esc in the viewer returns to the list. */
export async function browseJobs(ctx: ExtensionContext, getJobs: () => JobView[], deps: ViewerDeps): Promise<void> {
	for (;;) {
		const jobs = [...getJobs()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
		if (jobs.length === 0) {
			ctx.ui.notify("No background jobs in this session.", "info");
			return;
		}
		if (jobs.length === 1) return openJobViewer(ctx, jobs[0], deps);
		const id = await pickJob(ctx, jobs);
		const job = jobs.find((j) => j.id === id);
		if (!job) return;
		await openJobViewer(ctx, job, deps);
	}
}
