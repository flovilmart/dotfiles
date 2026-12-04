/**
 * Pure helpers for pr-watch: parse PR references, read the GraphQL answer of GitHub,
 * find new activity and format it for the model.
 *
 * No imports and no I/O, so `node --test` can load this file directly.
 */

export interface PrRef {
	owner: string;
	repo: string;
	number: number;
}

export type CiState = "none" | "pending" | "pass" | "fail";
export type ItemKind = "comment" | "review" | "inline";
export type PrState = "OPEN" | "CLOSED" | "MERGED";

export interface Item {
	id: string;
	kind: ItemKind;
	author: string;
	createdAt: string;
	body: string;
	url: string;
	/** Inline comments only. */
	path?: string;
	line?: number;
	/** Reviews only: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or PENDING. */
	reviewState?: string;
}

export interface FailedCheck {
	name: string;
	url: string;
}

export interface Snapshot {
	viewer: string;
	title: string;
	url: string;
	state: PrState;
	headSha: string;
	conflict: boolean;
	ci: CiState;
	failing: FailedCheck[];
	items: Item[];
}

export type EventKind = "comment" | "review" | "inline" | "ci-fail" | "ci-pass" | "conflict" | "merged" | "closed";

export interface PrEvent {
	kind: EventKind;
	/** A woken event starts a turn of the model. The others are stored without a turn. */
	wake: boolean;
	text: string;
}

/** The part of a tracker that survives a restart of pi. */
export interface Cursor {
	since: string;
	sha: string;
	failed: string[];
	passed: boolean;
	conflict: boolean;
}

export interface Tracker {
	/** False until the first snapshot: that snapshot is the baseline and gives no event. */
	baselined: boolean;
	since: string;
	seen: Set<string>;
	sha: string;
	failed: Set<string>;
	passed: boolean;
	conflict: boolean;
	done: boolean;
}

export const MAX_BODY_CHARS = 1200;
const MAX_LISTED_CHECKS = 8;

/** Bots whose comments never need a reaction. `PI_PR_WATCH_IGNORE` adds more logins. */
export const DEFAULT_IGNORED_AUTHORS: readonly string[] = ["linear-code", "linear", "linear[bot]"];

const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const PR_SHORT = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const CREATES_PR = /(^|[\s;&|(])gh\s+(pr\s+create|stack\s+submit)\b/;

export function prKey(ref: PrRef): string {
	return `${ref.owner}/${ref.repo}#${ref.number}`;
}

export function prUrl(ref: PrRef): string {
	return `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
}

/** Every PR URL in the text, in order, without duplicates. */
export function parsePrUrls(text: string): PrRef[] {
	const refs = new Map<string, PrRef>();
	for (const match of text.matchAll(PR_URL)) {
		const ref = { owner: match[1], repo: match[2], number: Number(match[3]) };
		refs.set(prKey(ref), ref);
	}
	return [...refs.values()];
}

/** A PR URL or `owner/repo#12`. A bare number is not a full reference: see `parsePrNumber`. */
export function parsePrRef(text: string): PrRef | undefined {
	const trimmed = text.trim();
	const short = PR_SHORT.exec(trimmed);
	if (short) return { owner: short[1], repo: short[2], number: Number(short[3]) };
	return parsePrUrls(trimmed)[0];
}

/** `12` or `#12`. */
export function parsePrNumber(text: string): number | undefined {
	const match = /^#?(\d+)$/.exec(text.trim());
	return match ? Number(match[1]) : undefined;
}

/** True for a shell command that opens PRs: `gh pr create` and `gh stack submit`. */
export function createsPr(command: string): boolean {
	return CREATES_PR.test(command);
}

export const PR_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title
      url
      state
      headRefOid
      mergeable
      comments(last: 50) { nodes { id createdAt body url author { login } } }
      reviews(last: 50) { nodes { id createdAt state body url author { login } } }
      reviewThreads(last: 50) {
        nodes {
          path
          line
          comments(last: 20) { nodes { id createdAt body url author { login } } }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

type Json = Record<string, any> | null | undefined;

function nodesOf(connection: Json): Record<string, any>[] {
	const nodes = connection?.nodes;
	return Array.isArray(nodes) ? nodes.filter((node) => node && typeof node === "object") : [];
}

function loginOf(node: Json): string {
	return node?.author?.login ?? "ghost";
}

const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);
const PASSED_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** State of one check run or commit status: pass, fail or pending. */
function checkState(context: Record<string, any>): { state: "pass" | "fail" | "pending"; name: string; url: string } {
	if (context.__typename === "StatusContext") {
		const name = String(context.context ?? "status");
		const url = String(context.targetUrl ?? "");
		if (context.state === "SUCCESS") return { state: "pass", name, url };
		if (context.state === "FAILURE" || context.state === "ERROR") return { state: "fail", name, url };
		return { state: "pending", name, url };
	}
	const name = String(context.name ?? "check");
	const url = String(context.detailsUrl ?? "");
	if (context.status !== "COMPLETED") return { state: "pending", name, url };
	if (FAILED_CONCLUSIONS.has(context.conclusion)) return { state: "fail", name, url };
	if (PASSED_CONCLUSIONS.has(context.conclusion)) return { state: "pass", name, url };
	return { state: "fail", name, url };
}

function ciOf(contexts: Record<string, any>[]): { ci: CiState; failing: FailedCheck[] } {
	if (contexts.length === 0) return { ci: "none", failing: [] };
	const states = contexts.map(checkState);
	const failing = states.filter((check) => check.state === "fail").map(({ name, url }) => ({ name, url }));
	if (states.some((check) => check.state === "pending")) return { ci: "pending", failing };
	return { ci: failing.length > 0 ? "fail" : "pass", failing };
}

/** Read the answer of `PR_QUERY`. Returns undefined when the PR does not exist. */
export function normalize(answer: unknown): Snapshot | undefined {
	const data = (answer as Json)?.data as Json;
	const pr = data?.repository?.pullRequest as Json;
	if (!pr) return undefined;

	const items: Item[] = [];
	for (const node of nodesOf(pr.comments)) {
		items.push({
			id: String(node.id),
			kind: "comment",
			author: loginOf(node),
			createdAt: String(node.createdAt),
			body: String(node.body ?? ""),
			url: String(node.url ?? ""),
		});
	}
	for (const node of nodesOf(pr.reviews)) {
		items.push({
			id: String(node.id),
			kind: "review",
			author: loginOf(node),
			createdAt: String(node.createdAt),
			body: String(node.body ?? ""),
			url: String(node.url ?? ""),
			reviewState: String(node.state ?? ""),
		});
	}
	for (const thread of nodesOf(pr.reviewThreads)) {
		for (const node of nodesOf(thread.comments)) {
			items.push({
				id: String(node.id),
				kind: "inline",
				author: loginOf(node),
				createdAt: String(node.createdAt),
				body: String(node.body ?? ""),
				url: String(node.url ?? ""),
				path: typeof thread.path === "string" ? thread.path : undefined,
				line: typeof thread.line === "number" ? thread.line : undefined,
			});
		}
	}
	items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

	const commit = nodesOf(pr.commits)[0]?.commit as Json;
	const { ci, failing } = ciOf(nodesOf(commit?.statusCheckRollup?.contexts));

	return {
		viewer: String((data as Json)?.viewer?.login ?? ""),
		title: String(pr.title ?? ""),
		url: String(pr.url ?? ""),
		state: pr.state === "MERGED" || pr.state === "CLOSED" ? pr.state : "OPEN",
		headSha: String(pr.headRefOid ?? ""),
		conflict: pr.mergeable === "CONFLICTING",
		ci,
		failing,
		items,
	};
}

export function newTracker(since: string): Tracker {
	return { baselined: false, since, seen: new Set(), sha: "", failed: new Set(), passed: false, conflict: false, done: false };
}

export function trackerFromCursor(cursor: Cursor): Tracker {
	return {
		baselined: true,
		since: cursor.since,
		seen: new Set(),
		sha: cursor.sha,
		failed: new Set(cursor.failed),
		passed: cursor.passed,
		conflict: cursor.conflict,
		done: false,
	};
}

export function cursorOf(tracker: Tracker, since: string): Cursor {
	return { since, sha: tracker.sha, failed: [...tracker.failed], passed: tracker.passed, conflict: tracker.conflict };
}

/** A review without a text and without a verdict only wraps the inline comments, which have their own events. */
function reviewCarriesNews(item: Item): boolean {
	if (item.reviewState === "PENDING" || item.reviewState === "DISMISSED") return false;
	if (item.reviewState === "APPROVED" || item.reviewState === "CHANGES_REQUESTED") return true;
	return item.body.trim() !== "";
}

function itemEvent(item: Item): PrEvent {
	const who = `@${item.author}`;
	const link = item.url ? ` (${item.url})` : "";
	const body = quote(item.body);
	switch (item.kind) {
		case "review": {
			const verdict = reviewVerdict(item.reviewState);
			return { kind: "review", wake: true, text: `${who} ${verdict}${link}${body}` };
		}
		case "inline": {
			const where = item.path ? ` on ${item.path}${item.line ? `:${item.line}` : ""}` : "";
			return { kind: "inline", wake: true, text: `${who} commented${where}${link}${body}` };
		}
		default:
			return { kind: "comment", wake: true, text: `${who} commented${link}${body}` };
	}
}

function reviewVerdict(state: string | undefined): string {
	switch (state) {
		case "APPROVED":
			return "approved the PR";
		case "CHANGES_REQUESTED":
			return "requested changes";
		default:
			return "left a review";
	}
}

function quote(body: string): string {
	const clean = body.replace(/\r/g, "").trim();
	if (clean === "") return "";
	const cut = clean.length > MAX_BODY_CHARS ? `${clean.slice(0, MAX_BODY_CHARS)}…` : clean;
	return `\n${cut.split("\n").map((line) => `    > ${line}`).join("\n")}`;
}

function checkList(checks: FailedCheck[]): string {
	const shown = checks.slice(0, MAX_LISTED_CHECKS).map((check) => (check.url ? `${check.name} (${check.url})` : check.name));
	const more = checks.length > shown.length ? `, and ${checks.length - shown.length} more` : "";
	return `${shown.join(", ")}${more}`;
}

export interface AdvanceOptions {
	/** Logins in lower case. A comment or review of these authors gives no event. */
	ignoreAuthors?: ReadonlySet<string>;
}

/**
 * Compare a snapshot with the tracker and return the new events. It updates the tracker.
 * The first snapshot is the baseline: it gives no event, except that a PR that is already
 * merged or closed is reported.
 */
export function advance(tracker: Tracker, snap: Snapshot, options: AdvanceOptions = {}): PrEvent[] {
	const events: PrEvent[] = [];
	const fresh = !tracker.baselined;
	const ignored = options.ignoreAuthors ?? new Set(DEFAULT_IGNORED_AUTHORS);

	for (const item of snap.items) {
		if (tracker.seen.has(item.id)) continue;
		tracker.seen.add(item.id);
		if (fresh || Date.parse(item.createdAt) <= Date.parse(tracker.since)) continue;
		if (item.author === snap.viewer || ignored.has(item.author.toLowerCase())) continue;
		if (item.kind === "review" && !reviewCarriesNews(item)) continue;
		if (item.kind !== "review" && item.body.trim() === "") continue;
		events.push(itemEvent(item));
	}

	if (snap.headSha !== tracker.sha) {
		tracker.sha = snap.headSha;
		tracker.failed = new Set();
		tracker.passed = false;
	}

	const stillFailing = new Set(snap.failing.map((check) => check.name));
	tracker.failed = new Set([...tracker.failed].filter((name) => stillFailing.has(name)));
	const newlyFailed = snap.failing.filter((check) => !tracker.failed.has(check.name));
	for (const check of newlyFailed) tracker.failed.add(check.name);
	if (newlyFailed.length > 0 && !fresh) {
		const rest = snap.ci === "pending" ? " Other checks still run." : "";
		events.push({ kind: "ci-fail", wake: true, text: `CI failed: ${checkList(newlyFailed)}.${rest}` });
	}

	if (snap.ci !== "pass") tracker.passed = false;
	else if (!tracker.passed) {
		tracker.passed = true;
		if (!fresh) events.push({ kind: "ci-pass", wake: false, text: "CI passed." });
	}

	if (snap.conflict && !tracker.conflict && !fresh) {
		events.push({ kind: "conflict", wake: true, text: "The PR has a merge conflict with its base branch." });
	}
	tracker.conflict = snap.conflict;

	if (snap.state !== "OPEN" && !tracker.done) {
		const kind = snap.state === "MERGED" ? "merged" : "closed";
		events.push({ kind, wake: true, text: kind === "merged" ? "The PR was merged." : "The PR was closed without a merge." });
	}
	if (snap.state !== "OPEN") tracker.done = true;

	tracker.baselined = true;
	return events;
}

export const INSTRUCTION =
	"Tell the user what happened, in a few lines. If a comment or a failed check asks for a change, propose the change. " +
	"Do not push commits, reply on GitHub or resolve threads until the user agrees.";

/** The text of one message to the model: all events of one poll for one PR. */
export function formatBatch(ref: PrRef, snap: Snapshot, events: PrEvent[]): string {
	const lines = [`GitHub activity on ${prKey(ref)}: ${snap.title}`, snap.url || prUrl(ref), ""];
	for (const event of events) lines.push(`- ${event.text}`);
	if (events.some((event) => event.wake)) lines.push("", INSTRUCTION);
	return lines.join("\n");
}
