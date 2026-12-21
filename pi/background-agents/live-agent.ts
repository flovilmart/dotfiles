/**
 * LiveAgent — the observable state of one headless pi child that runs in RPC mode.
 *
 * `run-agent.ts` feeds it every JSON event from the child's stdout (`ingest`) and gives it a
 * writer for the child's stdin (`attach`). The viewer reads `transcript` / `queue` to draw pi's
 * chat components and calls `steer()` to send the child a message while it runs.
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

export interface RawToolResult {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: any;
	isError: boolean;
	durationMs?: number;
}

export interface LiveTool {
	id: string;
	name: string;
	args: Record<string, unknown>;
	started: boolean;
	argsComplete: boolean;
	isPartial: boolean;
	result?: RawToolResult;
	version: number;
}

export type TranscriptItem =
	| { kind: "user"; text: string }
	| { kind: "assistant"; message: Record<string, any>; streaming: boolean; version: number }
	| { kind: "tool"; tool: LiveTool }
	| { kind: "note"; text: string };

export interface SteerResult {
	ok: boolean;
	reason?: string;
}

const MAX_ITEMS = 600;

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

export class LiveAgent {
	/** Lossless pi messages and tool states for rendering with pi's own chat components. */
	readonly transcript: TranscriptItem[] = [];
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
	private readonly tools = new Map<string, LiveTool>();
	private activeAssistant?: Extract<TranscriptItem, { kind: "assistant" }>;
	private streamText = "";
	private streamThinking = "";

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

	private push(item: TranscriptItem): void {
		this.transcript.push(item);
		if (this.transcript.length > MAX_ITEMS) {
			for (const dropped of this.transcript.splice(0, this.transcript.length - MAX_ITEMS)) {
				if (dropped.kind === "tool") this.tools.delete(dropped.tool.id);
				if (dropped === this.activeAssistant) this.activeAssistant = undefined;
			}
		}
	}

	private finalizeStreaming(): void {
		this.streamText = "";
		this.streamThinking = "";
		const active = this.activeAssistant;
		if (!active) return;
		this.activeAssistant = undefined;
		if (!Array.isArray(active.message.content) || active.message.content.length === 0) {
			const idx = this.transcript.indexOf(active);
			if (idx >= 0) this.transcript.splice(idx, 1);
		} else {
			active.streaming = false;
			active.version++;
		}
	}

	private upsertTool(id: string, name?: string, args?: unknown): LiveTool {
		const existing = this.tools.get(id);
		if (existing) {
			if (name) existing.name = name;
			if (args && typeof args === "object") existing.args = args as Record<string, unknown>;
			existing.version++;
			return existing;
		}
		const tool: LiveTool = {
			id,
			name: name ?? "tool",
			args: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
			started: false,
			argsComplete: false,
			isPartial: true,
			version: 0,
		};
		this.tools.set(id, tool);
		this.push({ kind: "tool", tool });
		return tool;
	}

	private syntheticAssistant(): Json {
		const content: Json[] = [];
		if (this.streamThinking) content.push({ type: "thinking", thinking: this.streamThinking });
		if (this.streamText) content.push({ type: "text", text: this.streamText });
		return { role: "assistant", content };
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
		this.finalizeStreaming();
		this.queue = [];
		for (const tool of this.tools.values()) {
			if (!tool.result || tool.isPartial) {
				tool.isPartial = false;
				if (!tool.result && status !== "done") tool.result = { content: [{ type: "text", text: status }], isError: true };
				tool.version++;
			}
		}
		this.changed();
	}

	// Stop the running child so its session can continue in a pane; false when not running.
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
		if (!this.queue.includes(message)) this.queue = [...this.queue, message];
		this.changed();
		return { ok: true };
	}

	/** Feed one JSON event from the child's stdout. */
	ingest(ev: Json): void {
		switch (ev?.type) {
			case "message_start":
				if (ev.message?.role === "assistant") {
					this.finalizeStreaming();
					const msg = Array.isArray(ev.message.content) ? ev.message : { ...ev.message, content: [] };
					this.activeAssistant = { kind: "assistant", message: msg, streaming: true, version: 0 };
					this.push(this.activeAssistant);
					this.changed();
				}
				return;
			case "message_update": {
				const a = ev.assistantMessageEvent;
				let streamed = false;
				if (a?.type === "text_delta") {
					this.streamText += a.delta ?? "";
					streamed = true;
				} else if (a?.type === "thinking_delta") {
					this.streamThinking += a.delta ?? "";
					streamed = true;
				}
				const msg =
					ev.message?.role === "assistant" && Array.isArray(ev.message.content)
						? ev.message
						: a?.partial?.role === "assistant" && Array.isArray(a.partial.content)
							? a.partial
							: streamed
								? this.syntheticAssistant()
								: undefined;
				if (!msg) return;
				if (!this.activeAssistant) {
					this.activeAssistant = { kind: "assistant", message: msg, streaming: true, version: 0 };
					this.push(this.activeAssistant);
				} else {
					this.activeAssistant.message = msg;
					this.activeAssistant.version++;
				}
				for (const part of msg.content) {
					if (part?.type === "toolCall" && part.id) this.upsertTool(part.id, part.name, part.arguments);
				}
				this.changed();
				return;
			}
			case "message_end":
				this.onMessage(ev.message);
				return;
			case "tool_execution_start":
				if (!ev.parentToolCallId && ev.toolCallId) {
					const tool = this.upsertTool(ev.toolCallId, ev.toolName, ev.args);
					tool.started = true;
					tool.argsComplete = true;
					this.changed();
				}
				return;
			case "tool_execution_update":
				if (!ev.parentToolCallId && ev.toolCallId) {
					const tool = this.upsertTool(ev.toolCallId, ev.toolName, ev.args);
					tool.result = { content: Array.isArray(ev.partialResult?.content) ? ev.partialResult.content : [], details: ev.partialResult?.details, isError: false };
					tool.isPartial = true;
					this.changed();
				}
				return;
			case "tool_execution_end":
				if (!ev.parentToolCallId && ev.toolCallId) {
					const tool = this.upsertTool(ev.toolCallId, ev.toolName, ev.args);
					tool.result = { content: Array.isArray(ev.result?.content) ? ev.result.content : [], details: ev.result?.details, isError: Boolean(ev.isError), durationMs: ev.durationMs };
					tool.isPartial = false;
					this.changed();
				}
				return;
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
				this.writer = undefined;
				this.status = "settled";
				this.finalizeStreaming();
				this.changed();
				return;
		}
	}

	private onMessage(m: Json | undefined): void {
		if (!m) return;
		if (m.role === "user") {
			const text = textOf(m.content).trim();
			if (text) this.push({ kind: "user", text });
		} else if (m.role === "assistant") {
			this.usage.turns++;
			this.usage.output += m.usage?.output ?? 0;
			this.usage.cost += m.usage?.cost?.total ?? 0;
			this.model = m.model ?? this.model;
			const content = Array.isArray(m.content) ? m.content : [];
			const finalMsg = Array.isArray(m.content) ? m : { ...m, content };
			if (this.activeAssistant) {
				this.activeAssistant.message = finalMsg;
				this.activeAssistant.streaming = false;
				this.activeAssistant.version++;
				this.activeAssistant = undefined;
			} else {
				this.push({ kind: "assistant", message: finalMsg, streaming: false, version: 0 });
			}
			for (const part of content) {
				if (part.type === "toolCall" && part.id) {
					const tool = this.upsertTool(part.id, part.name, part.arguments);
					tool.argsComplete = true;
					if ((m.stopReason === "aborted" || m.stopReason === "error") && !tool.result) {
						tool.result = { content: [{ type: "text", text: m.errorMessage || (m.stopReason === "aborted" ? "Operation aborted" : "Error") }], isError: true };
						tool.isPartial = false;
					}
				}
			}
			this.streamText = "";
			this.streamThinking = "";
		} else if (m.role === "toolResult") {
			const tool = this.tools.get(m.toolCallId);
			if (tool && (!tool.result || tool.isPartial)) {
				tool.result = { content: Array.isArray(m.content) ? m.content : [], details: m.details, isError: Boolean(m.isError) };
				tool.isPartial = false;
				tool.version++;
			}
		}
		this.changed();
	}
}
