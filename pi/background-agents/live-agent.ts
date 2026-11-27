/**
 * LiveAgent — the observable state of one headless pi child that runs in RPC mode.
 *
 * `run-agent.ts` feeds it every JSON event from the child's stdout (`ingest`) and gives it a
 * writer for the child's stdin (`attach`). The UI reads `entries` / `streaming` / `queue` to draw a
 * transcript and calls `steer()` to send the child a message while it runs.
 *
 * No pi imports: the model is plain data, so it is unit-tested offline (`test/live-agent.test.mjs`).
 */

export type LiveStatus = "starting" | "running" | "settled" | "done" | "failed" | "cancelled" | "popped";

/** What a pane needs to continue the agent as an interactive pi session. */
export interface ResumeSpec {
	cwd: string;
	name: string;
	model?: string;
	tools?: string[];
	systemPrompt?: string;
}

export type Entry =
	| { kind: "task"; text: string }
	| { kind: "steer"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; args: Record<string, unknown>; status: "running" | "ok" | "error"; output: string }
	| { kind: "note"; text: string };

export interface Streaming {
	text: string;
	thinking: string;
	tool?: string;
}

export interface SteerResult {
	ok: boolean;
	reason?: string;
}

const MAX_ENTRIES = 600;
const MAX_OUTPUT_CHARS = 4000;

type Json = Record<string, any>;

/** Text of a message `content` field: a string, or an array of parts. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p: Json) => p?.type === "text" && typeof p.text === "string")
		.map((p: Json) => p.text)
		.join("\n");
}

const clip = (s: string) => (s.length > MAX_OUTPUT_CHARS ? `…${s.slice(-MAX_OUTPUT_CHARS)}` : s);

export class LiveAgent {
	readonly entries: Entry[] = [];
	streaming: Streaming = { text: "", thinking: "" };
	/** Steering and follow-up messages that the child has accepted but not yet delivered. */
	queue: string[] = [];
	status: LiveStatus = "starting";
	/** Bumped on every change; lets a view cache what it rendered. */
	version = 0;
	/** What a human sent to this agent while it ran. The parent session is told at the end. */
	readonly interventions: string[] = [];
	readonly usage = { turns: 0, output: 0, cost: 0 };
	model?: string;
	/** When the child started to run; before that the agent waits in the queue. */
	startedAt = Date.now();
	endedAt?: number;
	/** The child's session file, when it keeps one (`sessionDir`). Set by the runner. */
	sessionFile?: string;
	/** Set by `index.ts` for agents that can pop out into a pane. */
	resume?: ResumeSpec;

	private writer?: (line: string) => void;
	private popOut?: () => void;
	private readonly listeners = new Set<() => void>();
	private sawUser = false;

	readonly label: string;
	readonly agentType?: string;

	constructor(label: string, agentType?: string) {
		this.label = label;
		this.agentType = agentType;
	}

	get active(): boolean {
		return this.status === "running";
	}

	get finished(): boolean {
		return this.status === "done" || this.status === "failed" || this.status === "cancelled" || this.status === "popped";
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		this.version++;
		for (const l of this.listeners) {
			try {
				l();
			} catch {
				/* a broken view must not break the agent */
			}
		}
	}

	private push(entry: Entry): void {
		this.entries.push(entry);
		if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
	}

	/** Called by the runner once the child process runs. `write` sends one JSON line to its stdin. */
	attach(write: (line: string) => void, popOut?: () => void): void {
		this.writer = write;
		this.popOut = popOut;
		this.status = "running";
		this.startedAt = Date.now();
		this.changed();
	}

	/** Called by the runner when the process has exited. */
	close(status: "done" | "failed" | "cancelled" | "popped"): void {
		this.writer = undefined;
		this.popOut = undefined;
		this.status = status;
		this.endedAt = Date.now();
		this.streaming = { text: "", thinking: "" };
		this.queue = [];
		for (const e of this.entries) if (e.kind === "tool" && e.status === "running") e.status = status === "done" ? "ok" : "error";
		this.changed();
	}

	// Stop the running child so its session can continue in a pane: the runner aborts it, waits until
	// it exits, and the run ends as `popped`. False when it does not run (nothing to stop).
	requestPopOut(): boolean {
		if (this.status !== "running" || !this.popOut) return false;
		this.popOut();
		return true;
	}

	/** Send a steering message. The child delivers it after the tool calls of its current turn. */
	steer(text: string): SteerResult {
		const message = text.trim();
		if (!message) return { ok: false, reason: "empty message" };
		if (!this.writer || this.status !== "running") return { ok: false, reason: "this agent has already finished" };
		try {
			this.writer(JSON.stringify({ type: "steer", message }));
		} catch (err) {
			return { ok: false, reason: String(err) };
		}
		this.interventions.push(message);
		// Show it at once. The child confirms with `queue_update`, then delivers it as a user message.
		if (!this.queue.includes(message)) this.queue = [...this.queue, message];
		this.changed();
		return { ok: true };
	}

	/** Feed one JSON event from the child's stdout. */
	ingest(ev: Json): void {
		switch (ev?.type) {
			case "message_start":
				if (ev.message?.role === "assistant") {
					this.streaming = { text: "", thinking: "" };
					this.changed();
				}
				return;
			case "message_update": {
				const a = ev.assistantMessageEvent;
				if (!a) return;
				if (a.type === "text_delta") this.streaming.text += a.delta ?? "";
				else if (a.type === "thinking_delta") this.streaming.thinking += a.delta ?? "";
				else if (a.type === "toolcall_start") this.streaming.tool = a.toolName;
				else return;
				this.changed();
				return;
			}
			case "message_end":
				this.onMessage(ev.message);
				return;
			case "tool_execution_start": {
				const tool = this.tool(ev.toolCallId, ev.toolName, ev.args);
				tool.status = "running";
				this.changed();
				return;
			}
			case "tool_execution_update": {
				const tool = this.tool(ev.toolCallId, ev.toolName, ev.args);
				tool.output = clip(textOf(ev.partialResult?.content));
				this.changed();
				return;
			}
			case "tool_execution_end": {
				const tool = this.tool(ev.toolCallId, ev.toolName, ev.args);
				tool.status = ev.isError ? "error" : "ok";
				tool.output = clip(textOf(ev.result?.content));
				this.changed();
				return;
			}
			case "queue_update":
				this.queue = [...(ev.steering ?? []), ...(ev.followUp ?? [])];
				this.changed();
				return;
			case "auto_retry_start":
				this.push({ kind: "note", text: `retry ${ev.attempt}/${ev.maxAttempts} in ${Math.round((ev.delayMs ?? 0) / 1000)}s: ${String(ev.errorMessage ?? "").slice(0, 120)}` });
				this.changed();
				return;
			case "auto_retry_end":
				if (ev.success === false) {
					this.push({ kind: "note", text: `retries failed: ${String(ev.finalError ?? "").slice(0, 160)}` });
					this.changed();
				}
				return;
			case "compaction_start":
				this.push({ kind: "note", text: `compacting context (${ev.reason ?? "auto"})` });
				this.changed();
				return;
			case "agent_settled":
				// The run is over. The runner closes the child's stdin, so nothing more can be sent.
				this.writer = undefined;
				this.status = "settled";
				this.streaming = { text: "", thinking: "" };
				this.changed();
				return;
		}
	}

	/** Find the entry of a tool call, or add it (events can arrive before the assistant message ends). */
	private tool(id: string, name: string, args: unknown): Extract<Entry, { kind: "tool" }> {
		for (let i = this.entries.length - 1; i >= 0; i--) {
			const e = this.entries[i];
			if (e.kind === "tool" && e.id === id) return e;
		}
		const entry: Extract<Entry, { kind: "tool" }> = {
			kind: "tool",
			id,
			name: name ?? "tool",
			args: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
			status: "running",
			output: "",
		};
		this.push(entry);
		return entry;
	}

	private onMessage(m: Json | undefined): void {
		if (!m) return;
		if (m.role === "user") {
			const text = textOf(m.content).trim();
			if (text) {
				this.push({ kind: this.sawUser ? "steer" : "task", text });
				this.sawUser = true;
			}
		} else if (m.role === "assistant") {
			this.usage.turns++;
			this.usage.output += m.usage?.output ?? 0;
			this.usage.cost += m.usage?.cost?.total ?? 0;
			this.model = m.model ?? this.model;
			for (const part of m.content ?? []) {
				if (part.type === "thinking") {
					if (part.thinking?.trim()) this.push({ kind: "thinking", text: part.thinking.trim() });
				} else if (part.type === "text") {
					if (part.text?.trim()) this.push({ kind: "assistant", text: part.text.trim() });
				} else if (part.type === "toolCall") {
					const existing = this.entries.find((e) => e.kind === "tool" && e.id === part.id);
					if (existing && existing.kind === "tool") existing.args = part.arguments ?? existing.args;
					else this.push({ kind: "tool", id: part.id, name: part.name, args: part.arguments ?? {}, status: "running", output: "" });
				}
			}
			if (m.stopReason === "error" && m.errorMessage) this.push({ kind: "note", text: `error: ${String(m.errorMessage).slice(0, 300)}` });
			this.streaming = { text: "", thinking: "" };
		} else if (m.role === "toolResult") {
			const tool = this.entries.find((e) => e.kind === "tool" && e.id === m.toolCallId);
			if (tool && tool.kind === "tool" && tool.status === "running") {
				tool.status = m.isError ? "error" : "ok";
				tool.output = clip(textOf(m.content));
			}
		}
		this.changed();
	}
}
