// Tests for config.jsonc: a table of bash commands and the decision the policy gives.
//
// The policy is matched the way @gotgenes/pi-permission-system 42.2.1 matches the "bash" surface
// (src/policy/wildcard-matcher.ts, src/policy/rule.ts): "*" is any characters, "?" is one character,
// a trailing " *" makes the arguments optional, the LAST matching rule wins, and a command that no
// rule names is "ask". The package splits a chain into command units and the strictest unit wins,
// so each command below is one unit. The test does not need the package.
//
// Run: node --test pi/permission-system/test/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** JSONC to JSON: drop comments that are outside strings, then trailing commas. */
function parseJsonc(text) {
	let out = "";
	let i = 0;
	let inString = false;
	while (i < text.length) {
		const c = text[i];
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i];
			else if (c === '"') inString = false;
			i++;
		} else if (c === '"') {
			inString = true;
			out += c;
			i++;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (c === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i += 2;
		} else {
			out += c;
			i++;
		}
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const policy = parseJsonc(readFileSync(join(here, "..", "config.jsonc"), "utf8"));
const bashRules = Object.entries(policy.permission.bash).map(([pattern, rule]) => ({
	pattern,
	action: typeof rule === "string" ? rule : rule.action,
	reason: typeof rule === "string" ? undefined : rule.reason,
}));

function compile(pattern) {
	let re = pattern
		.split("*")
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\?", "."))
		.join(".*");
	if (re.endsWith(" .*")) re = `${re.slice(0, -3)}( .*)?`;
	return new RegExp(`^${re}$`, "s");
}

const compiled = bashRules.map((r) => ({ ...r, re: compile(r.pattern) }));

/** The rule that decides a command unit: the last one that matches, else the default "ask". */
function decide(command) {
	const rule = compiled.findLast((r) => r.re.test(command));
	return rule ?? { action: "ask", pattern: "(default)" };
}

const table = {
	deny: [
		// a PR is never marked ready by an agent
		"gh pr ready 12",
		"gh pr ready",
		"gh pr ready 12 --undo",
		"gh -R acme/app pr ready 12",
		// never approved
		"gh pr review 12 --approve",
		"gh pr review --approve",
		"gh pr review 12 -a",
		"gh pr review -a 12",
		"gh pr review -a",
		"gh -R acme/app pr review 12 --approve",
		// never merged past branch protection
		"gh pr merge 12 --admin",
		"gh pr merge --admin 12",
		"gh pr merge 12 --squash --admin",
		"gh pr merge 12 --auto --squash --admin",
		"gh pr merge 12",
		"gh pr merge 12 --squash",
		"gh pr merge --squash 12 --body done",
		"gh -R acme/app pr merge 12 --admin",
		// a plain force push, in every spelling
		"git push --force",
		"git push --force origin x",
		"git push origin x --force",
		"git push origin --force x",
		"git push -f",
		"git push -f origin x",
		"git push origin x -f",
		"git push origin +x",
		"git -C ../wt push --force origin x",
		// pipe to shell
		"sh",
		"bash",
		"sh -s x",
	],
	ask: [
		// a lease push is the sanctioned force push on a stack branch: the judge or the owner decides
		"git push --force-with-lease origin x",
		"git push --force-with-lease=x origin x",
		"git push origin --delete x",
		"git branch -D x",
		// a guard bypass, the flag first or last
		"git commit -n -m x",
		"git commit -m x -n",
		"git commit --no-verify -m x",
		// gh api writes, the flag first or last
		"gh api -f k=v repos/a/b",
		"gh api -F k=v repos/a/b",
		"gh api repos/a/b -f k=v",
		"gh api -X POST repos/a/b",
		"gh api repos/a/b --input f.json",
		// network and infrastructure tools are not in the worker set: they ask (a headless worker is refused)
		"curl https://example.com",
		"docker ps",
		"ssh host ls",
		"az group list",
		// nothing names it: a review comment is not approved by default, only an approval is denied
		"gh pr review 12 --comment -b hi",
		"terraform apply",
	],
	allow: [
		"git status",
		"git commit -m 'feat: x'",
		"git push",
		"git push origin feat/x",
		"git push -u origin feat/x",
		"git push origin feat/fix-flag",
		"gh pr create --draft --title x",
		"gh pr view 12",
		"gh pr edit 12 --title x",
		"gh pr comment 12 --body x",
		"gh pr merge 12 --auto --squash",
		"gh -R acme/app pr merge 12 --auto --squash",
		"gh pr merge 12 --disable-auto",
		"gh api repos/a/b/pulls/1/comments",
		"gh api repos/a/b/pulls/1/comments --paginate",
		"pnpm test x",
		// [WORKER] what a background worker runs. The policy allows it; the gates are the DENY block and guard.nu,
		// so even `nu -c 'gh pr ready 1'` is allowed HERE and blocked by the guard hook.
		"node --version",
		"pnpm build",
		"pnpm exec oxfmt --check x.ts",
		'nu -c "echo hi"',
		"nu nu/run-tests.nu",
		"npx oxfmt x.ts",
		"rg foo src",
		"sed -n 1,5p x.ts",
		"mkdir -p out",
		"rm out/x.txt",
		"git show HEAD",
		"git rev-parse --show-toplevel",
		// the only way an agent changes the ready state of a PR, in every spelling of the path
		"nu ~/.claude/skills/stack-pr/scripts/to-draft.nu 12",
		"nu /Users/me/.claude/skills/stack-pr/scripts/to-draft.nu 12 --repo acme/app",
		"nu $HOME/.claude/skills/stack-pr/scripts/to-draft.nu 12",
	],
};

for (const [expected, commands] of Object.entries(table)) {
	for (const command of commands) {
		test(`${expected}: ${command}`, () => {
			const rule = decide(command);
			assert.equal(rule.action, expected, `"${command}" gave ${rule.action} through ${rule.pattern}`);
		});
	}
}

test("a denied gate tells the agent what to do instead", () => {
	assert.match(decide("gh pr ready 12").reason, /to-draft\.nu/);
	assert.match(decide("gh pr merge 12 --admin").reason, /--auto/);
	assert.match(decide("gh pr merge 12").reason, /--auto/);
	assert.match(decide("git push --force origin x").reason, /--force-with-lease/);
});

test("the human gates are the last rules of the bash surface", () => {
	// the last match wins: an allow or ask written after a deny would reopen the gate.
	// The only allows inside the block are the two narrow merge rules, and --admin is denied after them.
	const firstGate = compiled.findIndex((r) => r.pattern === "gh *pr ready*");
	assert.ok(firstGate > 0, "the gate block is missing");
	const after = compiled.slice(firstGate);
	assert.deepEqual(
		after.filter((r) => r.action !== "deny").map((r) => r.pattern),
		["gh *pr merge *--auto*", "gh *pr merge *--disable-auto*"],
		"a rule after the gate block is not a deny, apart from the two merge allows",
	);
	const idx = (pattern) => compiled.findIndex((r) => r.pattern === pattern);
	assert.ok(idx("gh *pr merge *--admin*") > idx("gh *pr merge *--auto*"), "--admin must be denied after the --auto allow");
});

test("the default for a bash command that no rule names is ask", () => {
	assert.equal(policy.permission.bash["*"], "ask");
	assert.equal(policy.permission["*"], "ask");
});
