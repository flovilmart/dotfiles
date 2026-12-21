/**
 * pr-watch — watch pull requests for new activity and wake the session when it comes.
 *
 * - A PR opened with `gh pr create` (or `gh stack submit`) is watched at once.
 * - The tool `watch_pr` and the command `/pr-watch` add, remove and list watches.
 * - Every `PI_PR_WATCH_INTERVAL_S` seconds (default 60) one GraphQL call for each PR reads the
 *   comments, the reviews, the inline comments, the CI checks and the merge state.
 * - New activity of other people goes to the session as one message for each PR and poll.
 *   Comments, reviews, failed checks, a merge conflict and a merge or close start a turn of the
 *   model. A passed CI is only stored. Comments of the logged-in user, and of the logins in
 *   `DEFAULT_IGNORED_AUTHORS` and `PI_PR_WATCH_IGNORE`, give nothing.
 * - Watches are saved in the session, so `pi --continue` watches the same PRs again. What
 *   happened while pi was closed is stored without a turn of the model.
 * - A merged or closed PR ends its watch.
 *
 * The extension is silent unless pi runs in TUI mode and `PI_BG_AGENTS_CHILD` is not `1`.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, isBashToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	advance,
	createsPr,
	type Cursor,
	cursorOf,
	DEFAULT_IGNORED_AUTHORS,
	formatBatch,
	newTracker,
	normalize,
	oneLine,
	parsePrNumber,
	parsePrRef,
	parsePrUrls,
	PR_QUERY,
	type PrEvent,
	type PrRef,
	prKey,
	prUrl,
	type Snapshot,
	type Tracker,
	trackerFromCursor,
} from "./github.ts";

const CUSTOM_TYPE = "pr-watch";
const STATUS_KEY = "pr-watch";
const MAX_AUTO_WATCH = 10;
const ERRORS_BEFORE_NOTICE = 3;
const GH_TIMEOUT_MS = 30_000;
/** What `gh api graphql` prints, with exit code 1, for a missing PR or a repository that the user cannot read. */
const GONE = /Could not resolve to a (PullRequest|Repository)/;

type SavedEntry =
	| { op: "watch"; ref: PrRef; cwd: string; cursor: Cursor }
	| { op: "cursor"; key: string; cursor: Cursor }
	| { op: "unwatch"; key: string };

interface Watch {
	ref: PrRef;
	cwd: string;
	tracker: Tracker;
	title: string;
	errors: number;
	/** True until the first poll after a restart: its events are stored, not delivered with a turn. */
	restored: boolean;
}

function intervalMs(): number {
	const seconds = Number(process.env.PI_PR_WATCH_INTERVAL_S ?? 60);
	return Math.max(15, Number.isFinite(seconds) ? seconds : 60) * 1000;
}

function ignoredAuthors(): Set<string> {
	const extra = (process.env.PI_PR_WATCH_IGNORE ?? "").split(",");
	return new Set([...DEFAULT_IGNORED_AUTHORS, ...extra].map((login) => login.trim().toLowerCase()).filter(Boolean));
}

function firstLine(text: string): string {
	return text.trim().split("\n")[0] || "unknown error";
}

export default function (pi: ExtensionAPI) {
	const watches = new Map<string, Watch>();
	let ctx: ExtensionContext | undefined;
	let enabled = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let polling = false;
	let ignored = ignoredAuthors();

	function notify(message: string, level: "info" | "warning" | "error" = "info"): void {
		try {
			ctx?.ui.notify(message, level);
		} catch {
			// The session can be gone.
		}
	}

	function updateStatus(): void {
		try {
			const count = watches.size;
			ctx?.ui.setStatus(STATUS_KEY, count === 0 ? undefined : `watching ${count} PR${count === 1 ? "" : "s"}`);
		} catch {
			// The session can be gone.
		}
	}

	function save(entry: SavedEntry): void {
		try {
			pi.appendEntry(CUSTOM_TYPE, entry);
		} catch {
			// A saved watch is a convenience. It must never break the session.
		}
	}

	async function gh(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
		const result = await pi.exec("gh", args, { cwd, timeout: GH_TIMEOUT_MS, signal });
		if (result.code !== 0) throw new Error(firstLine(result.stderr || result.stdout));
		return result.stdout;
	}

	async function fetchPr(watch: Watch): Promise<unknown> {
		const { owner, repo, number } = watch.ref;
		const args = ["api", "graphql", "-f", `query=${PR_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${repo}`, "-F", `number=${number}`];
		return JSON.parse(await gh(args, watch.cwd));
	}

	function stopWatch(watch: Watch, persist = true): void {
		const key = prKey(watch.ref);
		watches.delete(key);
		if (persist) save({ op: "unwatch", key });
		if (watches.size === 0) stopTimer();
		updateStatus();
	}

	function deliver(watch: Watch, snap: Snapshot, events: PrEvent[]): void {
		const quiet = watch.restored;
		const shown = quiet ? events.map((event) => ({ ...event, wake: false })) : events;
		const wake = shown.some((event) => event.wake);
		try {
			pi.sendMessage(
				{
					customType: CUSTOM_TYPE,
					content: formatBatch(watch.ref, snap, shown),
					display: true,
					details: { pr: prKey(watch.ref), events: events.map(({ kind, text }) => ({ kind, text })) },
				},
				wake ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false },
			);
		} catch (error) {
			notify(`pr-watch: could not deliver the activity of ${prKey(watch.ref)}: ${(error as Error).message}`, "error");
		}
		if (quiet) notify(`${prKey(watch.ref)} had new activity while pi was closed. It is in the transcript.`, "info");
	}

	function onPollError(watch: Watch, error: unknown): void {
		if (GONE.test((error as Error).message)) {
			notify(`pr-watch: ${prKey(watch.ref)} does not exist or is not readable. It is not watched any more.`, "warning");
			stopWatch(watch);
			return;
		}
		watch.errors += 1;
		if (watch.errors === ERRORS_BEFORE_NOTICE) {
			notify(`pr-watch: cannot read ${prKey(watch.ref)}: ${(error as Error).message}. It keeps trying.`, "warning");
		}
	}

	async function pollOne(watch: Watch): Promise<void> {
		const startedAt = new Date().toISOString();
		let snap: Snapshot | undefined;
		try {
			snap = normalize(await fetchPr(watch));
		} catch (error) {
			onPollError(watch, error);
			return;
		}
		watch.errors = 0;
		if (!snap) {
			notify(`pr-watch: ${prKey(watch.ref)} does not exist any more. It is not watched.`, "warning");
			stopWatch(watch);
			return;
		}

		watch.title = oneLine(snap.title);
		const wasFresh = !watch.tracker.baselined;
		const events = advance(watch.tracker, snap, { ignoreAuthors: ignored });
		if (events.length > 0) deliver(watch, snap, events);
		if (events.length > 0 || wasFresh) save({ op: "cursor", key: prKey(watch.ref), cursor: cursorOf(watch.tracker, startedAt) });
		watch.restored = false;
		if (watch.tracker.done) stopWatch(watch);
	}

	async function pollAll(): Promise<void> {
		if (polling) return;
		polling = true;
		try {
			for (const watch of [...watches.values()]) {
				if (!watches.has(prKey(watch.ref))) continue;
				await pollOne(watch);
			}
		} finally {
			polling = false;
		}
	}

	function startTimer(): void {
		if (timer || watches.size === 0) return;
		timer = setInterval(() => void pollAll(), intervalMs());
		timer.unref?.();
	}

	function stopTimer(): void {
		if (timer) clearInterval(timer);
		timer = undefined;
	}

	function startWatch(ref: PrRef, cwd: string, cursor: Cursor | undefined): "added" | "already" {
		const key = prKey(ref);
		if (watches.has(key)) return "already";
		const restored = cursor !== undefined;
		const initial = cursor ?? cursorOf(newTracker(new Date().toISOString()), new Date().toISOString());
		const watch: Watch = {
			ref,
			cwd,
			tracker: restored ? trackerFromCursor(cursor) : newTracker(initial.since),
			title: "",
			errors: 0,
			restored,
		};
		watches.set(key, watch);
		if (!restored) save({ op: "watch", ref, cwd, cursor: initial });
		startTimer();
		updateStatus();
		void pollOne(watch);
		return "added";
	}

	function restore(context: ExtensionContext): void {
		const saved = new Map<string, { ref: PrRef; cwd: string; cursor: Cursor }>();
		for (const entry of context.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== CUSTOM_TYPE) continue;
			const data = entry.data as SavedEntry | undefined;
			if (!data) continue;
			if (data.op === "watch") saved.set(prKey(data.ref), { ref: data.ref, cwd: data.cwd, cursor: data.cursor });
			else if (data.op === "cursor") {
				const known = saved.get(data.key);
				if (known) known.cursor = data.cursor;
			} else if (data.op === "unwatch") saved.delete(data.key);
		}
		for (const { ref, cwd, cursor } of saved.values()) startWatch(ref, cwd, cursor);
	}

	/** A reference from a URL, `owner/repo#N`, a number, or the PR of the current branch. */
	async function resolveRef(arg: string | undefined, cwd: string): Promise<PrRef | string> {
		const text = (arg ?? "").trim();
		if (text !== "") {
			const ref = parsePrRef(text);
			if (ref) return ref;
			const number = parsePrNumber(text);
			if (number === undefined) return `"${text}" is not a PR URL, owner/repo#N or a PR number.`;
		}
		try {
			const args = ["pr", "view", ...(text === "" ? [] : [text.replace(/^#/, "")]), "--json", "url", "--jq", ".url"];
			const ref = parsePrRef(await gh(args, cwd));
			return ref ?? "gh did not return a PR URL.";
		} catch (error) {
			return `Could not find the PR: ${(error as Error).message}`;
		}
	}

	function matchWatches(arg: string): Watch[] {
		const text = arg.trim();
		if (text === "all") return [...watches.values()];
		const ref = parsePrRef(text);
		if (ref) return [...watches.values()].filter((watch) => prKey(watch.ref) === prKey(ref));
		const number = parsePrNumber(text);
		if (number === undefined) return [];
		return [...watches.values()].filter((watch) => watch.ref.number === number);
	}

	function describeWatches(): string {
		if (watches.size === 0) return "No PR is watched.";
		const lines = [...watches.values()].map((watch) => `${prKey(watch.ref)}${watch.title ? ` ${watch.title}` : ""} ${prUrl(watch.ref)}`);
		return `Watched PRs:\n${lines.join("\n")}`;
	}

	pi.on("session_start", (_event, context) => {
		stopTimer();
		watches.clear();
		ctx = context;
		ignored = ignoredAuthors();
		enabled = context.mode === "tui" && process.env.PI_BG_AGENTS_CHILD !== "1";
		if (enabled) restore(context);
	});

	pi.on("session_shutdown", () => {
		stopTimer();
		watches.clear();
		enabled = false;
		updateStatus();
		ctx = undefined;
	});

	pi.on("tool_result", (event, context) => {
		if (!enabled || !isBashToolResult(event) || event.isError) return;
		if (!createsPr(String(event.input?.command ?? ""))) return;
		const output = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const refs = parsePrUrls(output).slice(0, MAX_AUTO_WATCH);
		const added = refs.filter((ref) => startWatch(ref, context.cwd, undefined) === "added");
		if (added.length === 0) return;
		const note =
			`pr-watch: now watching ${added.map(prKey).join(", ")} for comments, reviews, CI and merge. ` +
			"New activity wakes this session. Do not poll GitHub yourself.";
		return { content: [...event.content, { type: "text", text: note }] };
	});

	pi.registerTool({
		name: "watch_pr",
		label: "Watch PR",
		description:
			"Watch a GitHub pull request for new comments, reviews, inline comments, failed CI checks, merge conflicts and merge. " +
			"New activity wakes the session with a message. Actions: watch (add), stop (remove, or `all`), list.",
		promptSnippet: "Watch a pull request and wake the session on new activity",
		promptGuidelines: [
			"A PR that you open with `gh pr create` is watched at once by pr-watch. Use watch_pr with action watch only for a PR that you did not open that way, or that the user names.",
			"Do not poll GitHub for PR activity with sleep loops or repeated `gh` calls. pr-watch wakes the session.",
		],
		parameters: Type.Object({
			action: StringEnum(["watch", "stop", "list"] as const),
			pr: Type.Optional(
				Type.String({
					description:
						"PR URL, owner/repo#N, or a PR number of the current repository. Empty with watch means the PR of the current branch. With stop, `all` removes every watch.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
			if (!enabled) return reply("pr-watch works only in an interactive pi session.");

			if (params.action === "list") return reply(describeWatches());

			if (params.action === "stop") {
				const matches = matchWatches(params.pr ?? "");
				if (matches.length === 0) return reply(`No watch matches "${params.pr ?? ""}". ${describeWatches()}`);
				for (const watch of matches) stopWatch(watch);
				return reply(`Stopped: ${matches.map((watch) => prKey(watch.ref)).join(", ")}.`);
			}

			const ref = await resolveRef(params.pr, context.cwd);
			if (typeof ref === "string") return reply(ref);
			const status = startWatch(ref, context.cwd, undefined);
			return reply(status === "added" ? `Watching ${prKey(ref)}.` : `${prKey(ref)} is already watched.`);
		},
	});

	pi.registerCommand("pr-watch", {
		description: "Watch a PR for activity: /pr-watch [<url|number>] | stop <ref|all> | list",
		getArgumentCompletions: (prefix) => {
			const words = prefix.trimStart().split(/\s+/);
			if (words.length > 1 && words[0] === "stop") {
				const keys = ["all", ...[...watches.keys()]].filter((key) => key.startsWith(words[1] ?? ""));
				return keys.length > 0 ? keys.map((key) => ({ value: `stop ${key}`, label: key })) : null;
			}
			const verbs = ["list", "stop"].filter((verb) => verb.startsWith(prefix.trim()));
			return verbs.length > 0 ? verbs.map((verb) => ({ value: verb, label: verb })) : null;
		},
		handler: async (args, context) => {
			if (!enabled) {
				context.ui.notify("pr-watch works only in an interactive pi session.", "warning");
				return;
			}
			const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			if (verb === "list") {
				context.ui.notify(describeWatches(), "info");
				return;
			}
			if (verb === "stop") {
				const matches = matchWatches(rest.join(" "));
				if (matches.length === 0) {
					context.ui.notify(`No watch matches "${rest.join(" ")}". ${describeWatches()}`, "warning");
					return;
				}
				for (const watch of matches) stopWatch(watch);
				context.ui.notify(`Stopped: ${matches.map((watch) => prKey(watch.ref)).join(", ")}.`, "info");
				return;
			}

			const ref = await resolveRef(args, context.cwd);
			if (typeof ref === "string") {
				context.ui.notify(ref, "error");
				return;
			}
			const status = startWatch(ref, context.cwd, undefined);
			context.ui.notify(status === "added" ? `Watching ${prKey(ref)}.` : `${prKey(ref)} is already watched.`, "info");
		},
	});
}
