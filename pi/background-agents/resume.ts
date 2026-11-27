/**
 * Rules for `Agent({ resume })`: when a finished background agent may continue its saved session.
 * Two processes must never write the same session file, so a session is resumed only when no child
 * and no pane uses it. No pi imports: unit-tested offline (`test/resume.test.mjs`).
 */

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

/** Why `id` cannot be resumed, or nothing when it can. */
export function whyNotResume(id: string, source: ResumeSource | undefined, jobs: SessionUser[], exists: (file: string) => boolean): string | undefined {
	if (!source) return `Unknown background job ${id}: not in this session and no meta.json for it`;
	if (source.kind !== "agent") return `${id} is a workflow; only Agent jobs can be resumed`;
	if (source.status === "running") return `${id} is still running; wait for its report, or steer it with /bg ${id}`;
	if (source.inPane) return `${id} continues in a Rex pane; two processes must not write the same session`;
	const file = source.session;
	if (!file) return `${id} has no saved session (it started before background agents kept sessions)`;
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
