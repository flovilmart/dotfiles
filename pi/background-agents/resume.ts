/**
 * Rules for `Agent({ resume })`: when a finished background agent may continue its saved session.
 * Two processes must never write the same session file, so a session is resumed only when no child
 * and no pane uses it. No pi imports: unit-tested offline (`test/resume.test.mjs`).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** The job to resume, from this session's memory or from its `meta.json`. */
export interface ResumeSource {
	id: string;
	kind: "agent" | "workflow";
	status: string;
	session?: string;
	inPane?: boolean;
	cwd?: string;
	agentType?: string;
}

/** A job of this session and the session file its child or its pane writes. */
export interface SessionUser {
	id: string;
	running: boolean;
	inPane?: boolean;
	session?: string;
}

/** The job, other than `self`, that writes `file` now: a running child or a pane. */
export function sessionWriter(file: string, jobs: SessionUser[], self?: string): string | undefined {
	return jobs.find((j) => j.id !== self && j.session === file && (j.running || j.inPane))?.id;
}

/** Whether one of `commandLines` is a pi process on `file`, such as the pane of a popped agent. */
export function sessionInUse(file: string, commandLines: string[]): boolean {
	const needle = `--session ${file}`;
	return commandLines.some((line) => {
		const at = line.indexOf(needle);
		return at >= 0 && (line.length === at + needle.length || /\s/.test(line[at + needle.length]));
	});
}

/** Whether a process runs pi on `file`. Unknown counts as yes: two processes must not write one session. */
export function paneOpen(file: string, commandLines: () => string[] = psCommandLines): boolean {
	try {
		return sessionInUse(file, commandLines());
	} catch {
		return true;
	}
}

function psCommandLines(): string[] {
	return execFileSync("ps", ["-axo", "args="], { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 }).split("\n");
}

/** The model and thinking level that a session ended on, from its `model_change` and `thinking_level_change` entries. */
export function lastModelOf(file: string): { model?: string; thinking?: string } {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf-8");
	} catch {
		return {};
	}
	let model: string | undefined;
	let thinking: string | undefined;
	for (const line of text.split("\n")) {
		if (!line.includes('"model_change"') && !line.includes('"thinking_level_change"')) continue;
		try {
			const e = JSON.parse(line) as { type?: string; provider?: string; modelId?: string; thinkingLevel?: string };
			if (e.type === "model_change" && e.provider && e.modelId) model = `${e.provider}/${e.modelId}`;
			else if (e.type === "thinking_level_change" && e.thinkingLevel) thinking = e.thinkingLevel;
		} catch {
			/* a partial last line */
		}
	}
	return { model, thinking };
}

/**
 * Why `id` cannot be resumed, or nothing when it can. A popped agent can be resumed (handed back)
 * once no process uses its session: `inUse` tells whether its pane is still open.
 */
export function whyNotResume(
	id: string,
	source: ResumeSource | undefined,
	jobs: SessionUser[],
	exists: (file: string) => boolean,
	inUse: (file: string) => boolean = () => false,
): string | undefined {
	if (!source) return `Unknown background job ${id}: not in this session and no meta.json for it`;
	if (source.kind !== "agent") return `${id} is a workflow; only Agent jobs can be resumed`;
	if (source.status === "running") return `${id} is still running; wait for its report, or steer it with /bg ${id}`;
	const file = source.session;
	if (!file) return `${id} has no saved session (it started before background agents kept sessions)`;
	if (source.inPane && inUse(file)) return `${id} still continues in a Rex pane (or pi cannot tell); quit pi in that pane first, then hand it back with /bg attach ${id}`;
	const writer = sessionWriter(file, jobs, id);
	if (writer) return `${writer} uses its session now; wait until ${writer} has finished, then resume ${writer}`;
	if (!exists(file)) return `the session file is gone: ${file}`;
	return undefined;
}

/** Read and check `<dir>/meta.json`. Nothing when it is missing or is not a job. */
export function readMeta(dir: string): ResumeSource | undefined {
	let m: Record<string, unknown>;
	try {
		m = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf-8"));
	} catch {
		return undefined;
	}
	const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
	if (!m || !str(m.id) || (m.kind !== "agent" && m.kind !== "workflow") || !str(m.status)) return undefined;
	// A popped job went to a pane, which may still be open.
	return { id: str(m.id)!, kind: m.kind, status: str(m.status)!, inPane: m.status === "popped", session: str(m.session), cwd: str(m.cwd), agentType: str(m.agentType) };
}
