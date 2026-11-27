/**
 * Timing log: one JSON line per finished bash call of a child agent, appended to
 * ~/.claude/agent-workflow/timing.jsonl. The runner times the call from the child's event stream,
 * because children load no hooks. `nu ~/.claude/skills/agent-workflow/scripts/timing.nu` reads it.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ToolTiming {
	tool: string;
	command: string;
	ms: number;
	error: boolean;
}

/** Who ran the call: the agent id matches SubagentStart / SubagentStop in log.jsonl. */
export interface AgentTrace {
	agent_id: string;
	agent_type: string;
	label: string;
	phase: string;
	cwd: string;
}

const MAX_COMMAND = 300;

export const timingLogPath = (): string => process.env.PI_BG_TIMING_LOG ?? path.join(os.homedir(), ".claude", "agent-workflow", "timing.jsonl");

/** Never throws: a full disk must not fail a run. */
export function appendTiming(trace: AgentTrace, timing: ToolTiming): void {
	try {
		const file = timingLogPath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const line = { ts: new Date().toISOString(), ...trace, ...timing, command: timing.command.slice(0, MAX_COMMAND) };
		fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
	} catch {
		/* logging only */
	}
}
