/**
 * Pure helpers for the Rex Program Status Protocol (OSC 7501).
 * Spec: https://www.superlogical.com/rex/docs/build/program-status.md
 *
 * No imports and no I/O, so `node --test` can load this file directly.
 */

export type StatusState = "idle" | "working" | "done" | "blocked" | "error" | "clear";
export type BlockedKind = "permission" | "question" | "auth";

export interface StatusOptions {
	/** Only used with `blocked`. Defaults to `question`. */
	kind?: BlockedKind;
	/** Free text. It is cleaned, shortened and encoded by `buildStatus`. */
	msg?: string;
}

export interface Report {
	state: StatusState;
	opts: StatusOptions;
}

export const APP = "pi";
/** A run shorter than this reports `idle` when it ends. A longer run reports `done`. */
export const DONE_AFTER_MS = 60_000;

const OSC_START = "\x1b]7501;";
const ST = "\x1b\\";

// The spec allows 2048 decoded bytes. A terminal MAY use lower limits and then
// drops the whole report, so the extension stays far below the spec.
const MAX_MSG_CHARS = 160;
const MAX_MSG_BYTES = 480;

// C0, DEL and C1 controls, line and paragraph separators, bidi overrides and isolates.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeText(text: string): string {
	return text.replace(UNSAFE_TEXT, " ").replace(/\s+/g, " ").trim();
}

export function truncateText(text: string, maxChars: number, maxBytes: number): string {
	const chars = Array.from(text);
	if (chars.length <= maxChars && Buffer.byteLength(text, "utf8") <= maxBytes) return text;

	const ellipsis = "…";
	let out = "";
	let count = 0;
	for (const char of chars) {
		const next = out + char;
		const fits = count + 1 < maxChars && Buffer.byteLength(next + ellipsis, "utf8") <= maxBytes;
		if (!fits) break;
		out = next;
		count++;
	}
	return out + ellipsis;
}

function encodeText(text: string): string {
	const clean = truncateText(sanitizeText(text), MAX_MSG_CHARS, MAX_MSG_BYTES);
	return Buffer.from(clean, "utf8").toString("base64");
}

/**
 * Build one OSC 7501 report: `ESC ] 7501 ; pairs ESC \`.
 * Every report repeats `app` because a report replaces its record completely.
 * The sequence stays far below the 4096-byte limit: the `msg` is capped at
 * 480 bytes before base64 encoding.
 */
export function buildStatus(state: StatusState, opts: StatusOptions = {}): string {
	const pairs = [`state=${state}`];
	if (state === "blocked") pairs.push(`kind=${opts.kind ?? "question"}`);
	pairs.push(`app=${APP}`);

	const msg = opts.msg === undefined ? "" : encodeText(opts.msg);
	if (msg !== "" && state !== "clear") pairs.push(`msg=${msg}`);

	return `${OSC_START}${pairs.join(":")}${ST}`;
}

export interface ReportGate {
	isTTY: boolean;
	mode: string | undefined;
	env: Record<string, string | undefined>;
}

/**
 * Report only from an interactive Pi that owns a Rex terminal.
 * `print`, `json` and `rpc` runs, and the children of the `subagent` and
 * `background-agents` extensions, never get here: their stdout is a pipe,
 * their mode is not `tui`, or `PI_BG_AGENTS_CHILD` is set.
 */
export function canReport({ isTTY, mode, env }: ReportGate): boolean {
	if (!isTTY || mode !== "tui") return false;
	if (!env.REX_SESSION) return false;
	return env.PI_BG_AGENTS_CHILD !== "1";
}

export function blockedKindFor(promptKind: string): BlockedKind {
	return promptKind === "confirm" ? "permission" : "question";
}

export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}

export interface MessageLike {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
}

/**
 * The error text of a failed run, or undefined. Only an assistant message that
 * ends with `stopReason: "error"` counts. A user abort (`aborted`) is not an
 * error, and a failed tool call is handled by the model.
 */
export function lastRunError(messages: readonly MessageLike[]): string | undefined {
	const last = [...messages].reverse().find((message) => message.role === "assistant");
	if (!last || last.stopReason !== "error") return undefined;
	return last.errorMessage || "The run failed";
}

/** The report for the moment Pi has fully settled after a run. */
export function settledReport(durationMs: number | undefined, error: string | undefined): Report {
	if (error !== undefined) return { state: "error", opts: { msg: error } };
	if (durationMs !== undefined && durationMs >= DONE_AFTER_MS) {
		return { state: "done", opts: { msg: `Finished in ${formatDuration(durationMs)}` } };
	}
	return { state: "idle", opts: { msg: "Idle" } };
}
