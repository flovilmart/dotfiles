/**
 * Turns a LiveAgent into logical text lines for the viewer. Pure: colors come in through `Style`,
 * wrapping to the terminal width is the viewer's job. Tested offline with an identity style.
 */

import type { Entry, LiveAgent } from "./live-agent.ts";

export interface Style {
	dim(s: string): string;
	accent(s: string): string;
	warn(s: string): string;
	error(s: string): string;
	ok(s: string): string;
	bold(s: string): string;
}

export const plainStyle: Style = { dim: (s) => s, accent: (s) => s, warn: (s) => s, error: (s) => s, ok: (s) => s, bold: (s) => s };

const TASK_LINES = 5;
const TOOL_OUTPUT_LINES = 6;
const THINKING_TAIL_CHARS = 160;
const ARG_KEYS = ["command", "path", "file_path", "pattern", "query", "url", "description", "prompt", "name"];

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A short, single-line view of a tool call's arguments. */
export function summarizeArgs(args: Record<string, unknown>): string {
	for (const key of ARG_KEYS) {
		const v = args?.[key];
		if (typeof v === "string" && v.trim()) return cut(oneLine(v), 140);
	}
	const json = JSON.stringify(args ?? {});
	return json === "{}" ? "" : cut(json, 140);
}

function indent(lines: string[], prefix: string): string[] {
	return lines.map((l) => prefix + l);
}

function tail(text: string, n: number): string[] {
	const lines = text.replace(/\s+$/, "").split("\n");
	if (lines.length <= n) return lines;
	return [`… ${lines.length - n} earlier lines`, ...lines.slice(-n)];
}

function entryLines(e: Entry, s: Style): string[] {
	switch (e.kind) {
		case "task": {
			const lines = e.text.split("\n");
			const shown = lines.slice(0, TASK_LINES);
			const more = lines.length > TASK_LINES ? [s.dim(`… ${lines.length - TASK_LINES} more lines`)] : [];
			return [s.accent(s.bold("▍ task")), ...indent(shown, "  ").map(s.dim), ...more.map((m) => `  ${m}`), ""];
		}
		case "steer":
			return [s.warn(s.bold("▍ you")), ...indent(e.text.split("\n"), "  "), ""];
		case "assistant":
			return [...e.text.split("\n"), ""];
		case "thinking":
			return [s.dim(`✻ ${cut(oneLine(e.text), THINKING_TAIL_CHARS)}`), ""];
		case "tool": {
			const mark = e.status === "running" ? s.accent("⏺") : e.status === "ok" ? s.ok("⏺") : s.error("⏺");
			const head = `${mark} ${s.bold(e.name)} ${s.dim(summarizeArgs(e.args))}`.trimEnd();
			const out = e.output.trim()
				? tail(e.output, TOOL_OUTPUT_LINES).map((l, i) => (e.status === "error" ? s.error : s.dim)(`${i === 0 ? "  ⎿ " : "    "}${l}`))
				: [];
			return [head, ...out, ""];
		}
		case "note":
			return [s.dim(`· ${e.text}`), ""];
	}
}

/** All lines of the transcript: committed entries, then what is streaming now, then the queue. */
export function transcriptLines(live: LiveAgent, s: Style): string[] {
	const lines: string[] = [];
	for (const e of live.entries) lines.push(...entryLines(e, s));

	const st = live.streaming;
	if (st.thinking.trim() && !st.text.trim()) lines.push(s.dim(`✻ ${cut(oneLine(st.thinking.slice(-THINKING_TAIL_CHARS * 2)), THINKING_TAIL_CHARS)}`));
	if (st.text.trim()) lines.push(...st.text.replace(/\s+$/, "").split("\n"), s.dim("▌"));
	if (st.tool) lines.push(`${s.accent("⏺")} ${s.dim(`preparing ${st.tool}…`)}`);
	if (live.queue.length > 0) {
		lines.push("");
		for (const q of live.queue) lines.push(s.warn(`⏳ queued for delivery: ${cut(oneLine(q), 120)}`));
	}
	return lines;
}

export function formatDuration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function stateLabel(live: LiveAgent, s: Style): string {
	switch (live.status) {
		case "starting":
			return s.dim("◌ queued");
		case "running":
			return s.accent("● running");
		case "settled":
			return s.dim("◌ finishing");
		case "done":
			return s.ok("✓ done");
		case "cancelled":
			return s.warn("■ cancelled");
		case "failed":
			return s.error("✗ failed");
		case "popped":
			return s.accent("↗ popped out");
	}
}

/** `● running 3m12s · 12 turns · ↓4.1k tok · $0.42 · model` */
export function liveSummary(live: LiveAgent, s: Style, now = Date.now()): string {
	const tok = live.usage.output >= 1000 ? `${(live.usage.output / 1000).toFixed(1)}k` : String(live.usage.output);
	const parts = [`${stateLabel(live, s)} ${formatDuration((live.endedAt ?? now) - live.startedAt)}`, `${live.usage.turns} turns`, `↓${tok} tok`, `$${live.usage.cost.toFixed(2)}`];
	if (live.model) parts.push(live.model);
	return parts.join(" · ");
}
