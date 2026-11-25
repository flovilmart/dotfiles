/**
 * rex-status — report the activity of this Pi session to the Rex terminal.
 *
 * Rex reads the Program Status Protocol (OSC 7501) and shows the state in its
 * session picker and on the headers of unfocused tabs.
 * https://www.superlogical.com/rex/docs/build/program-status.md
 *
 * | Pi event                         | Report                                   |
 * | -------------------------------- | ---------------------------------------- |
 * | session_start                    | idle                                     |
 * | agent_start                      | working                                  |
 * | agent_settled, run failed        | error                                    |
 * | agent_settled, run over 60 s     | done                                     |
 * | agent_settled, other             | idle                                     |
 * | ui_prompt_start, during a run    | blocked (permission for confirm, else question) |
 * | ui_prompt_end                    | working, or idle if no run is active     |
 * | session_shutdown                 | clear                                    |
 *
 * `agent_settled` is used, not `agent_end`: Pi can still retry or compact after
 * `agent_end`. The extension is silent unless stdout is a TTY, `REX_SESSION`
 * is set and Pi runs in TUI mode (see `canReport`).
 *
 * Pi writes OSC 133;A at the start of each user message and of each assistant
 * message without tool calls. Rex reads OSC 133;A as "a new shell prompt" and
 * then drops the `working` and `blocked` records. While a run is active, the
 * extension therefore sends the current report again every `HEARTBEAT_MS`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { blockedKindFor, buildStatus, canReport, lastRunError, type Report, settledReport } from "./status.ts";

const HEARTBEAT_MS = 1000;
const WORKING: Report = { state: "working", opts: { msg: "Working" } };
const IDLE: Report = { state: "idle", opts: { msg: "Idle" } };
const CLEAR: Report = { state: "clear", opts: {} };
const DEFAULT_QUESTION = "Waiting for your answer";

export default function (pi: ExtensionAPI) {
	let enabled = false;
	let running = false;
	let blocked = false;
	let runStartedAt: number | undefined;
	let runError: string | undefined;
	let current: Report = IDLE;
	let lastSent: string | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;

	function write(report: Report, force: boolean): void {
		if (!enabled) return;
		try {
			const sequence = buildStatus(report.state, report.opts);
			if (!force && sequence === lastSent) return;
			lastSent = sequence;
			process.stdout.write(sequence);
		} catch {
			// A status report must never break the session.
		}
	}

	function report(next: Report, force = false): void {
		current = next;
		write(next, force);
	}

	function startHeartbeat(): void {
		if (heartbeat) return;
		heartbeat = setInterval(() => write(current, true), HEARTBEAT_MS);
		heartbeat.unref();
	}

	function stopHeartbeat(): void {
		if (heartbeat) clearInterval(heartbeat);
		heartbeat = undefined;
	}

	function reset(): void {
		stopHeartbeat();
		running = false;
		blocked = false;
		runStartedAt = undefined;
		runError = undefined;
	}

	pi.on("session_start", (_event, ctx) => {
		reset();
		enabled = canReport({ isTTY: process.stdout.isTTY === true, mode: ctx.mode, env: process.env });
		report(IDLE, true);
	});

	pi.on("agent_start", () => {
		// A retry starts the agent again while `running` is still true: keep the first start time.
		if (!running) runStartedAt = Date.now();
		running = true;
		blocked = false;
		runError = undefined;
		report(WORKING);
		startHeartbeat();
	});

	pi.on("agent_end", (event) => {
		runError = lastRunError(event.messages);
	});

	pi.on("agent_settled", () => {
		const durationMs = runStartedAt === undefined ? undefined : Date.now() - runStartedAt;
		const next = settledReport(durationMs, runError);
		reset();
		report(next);
	});

	// A prompt that the user opens at an idle Pi (for example a command) blocks no run: no report.
	pi.on("ui_prompt_start", (event) => {
		if (!running) return;
		blocked = true;
		report({
			state: "blocked",
			opts: { kind: blockedKindFor(event.kind), msg: event.title || DEFAULT_QUESTION },
		});
	});

	pi.on("ui_prompt_end", () => {
		if (!blocked) return;
		blocked = false;
		report(running ? WORKING : IDLE);
	});

	pi.on("session_shutdown", () => {
		stopHeartbeat();
		report(CLEAR, true);
		reset();
		enabled = false;
		lastSent = undefined;
	});
}
