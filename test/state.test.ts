import assert from "node:assert/strict";
import { test } from "node:test";

import {
	CompactionGuard,
	findBranchActivationState,
	normalizeCustomInstructions,
	resolveActivation,
	toggleToolInList,
	validateKeepRecentTokens,
} from "../src/state.ts";

test("validateKeepRecentTokens accepts undefined, 0, and positive integers", () => {
	assert.deepEqual(validateKeepRecentTokens(undefined), { ok: true, value: undefined });
	assert.deepEqual(validateKeepRecentTokens(0), { ok: true, value: 0 });
	assert.deepEqual(validateKeepRecentTokens(4000), { ok: true, value: 4000 });
});

test("validateKeepRecentTokens rejects invalid values", () => {
	for (const value of [-1, 1.5, NaN, Infinity, -Infinity, "100", null, {}, true]) {
		const result = validateKeepRecentTokens(value);
		assert.equal(result.ok, false, `expected rejection for ${String(value)}`);
		if (!result.ok) assert.match(result.error, /non-negative integer/);
	}
});

test("normalizeCustomInstructions trims and drops blank input", () => {
	assert.equal(normalizeCustomInstructions("  Keep API notes "), "Keep API notes");
	assert.equal(normalizeCustomInstructions("notes"), "notes");
	assert.equal(normalizeCustomInstructions(undefined), undefined);
	assert.equal(normalizeCustomInstructions(""), undefined);
	assert.equal(normalizeCustomInstructions("   "), undefined);
	assert.equal(normalizeCustomInstructions(42), undefined);
});

test("resolveActivation: branch entry beats the CLI flag", () => {
	assert.deepEqual(
		resolveActivation({ branchEnabled: false, cliFlag: true, baselineEnabled: false, context: "session_start" }),
		{ action: "apply", enabled: false },
	);
	assert.deepEqual(
		resolveActivation({ branchEnabled: true, cliFlag: undefined, baselineEnabled: false, context: "session_tree" }),
		{ action: "apply", enabled: true },
	);
});

test("resolveActivation: CLI flag activates only when true", () => {
	assert.deepEqual(
		resolveActivation({ branchEnabled: undefined, cliFlag: true, baselineEnabled: false, context: "session_start" }),
		{ action: "apply", enabled: true },
	);
	assert.deepEqual(
		resolveActivation({ branchEnabled: undefined, cliFlag: false, baselineEnabled: false, context: "session_start" }),
		{ action: "preserve" },
	);
	assert.deepEqual(
		resolveActivation({ branchEnabled: undefined, cliFlag: undefined, baselineEnabled: true, context: "session_tree" }),
		{ action: "restore", enabled: true },
	);
});

test("resolveActivation: session start preserves, session tree restores the baseline", () => {
	assert.deepEqual(
		resolveActivation({ branchEnabled: undefined, cliFlag: false, baselineEnabled: true, context: "session_start" }),
		{ action: "preserve" },
	);
	assert.deepEqual(
		resolveActivation({ branchEnabled: undefined, cliFlag: undefined, baselineEnabled: false, context: "session_tree" }),
		{ action: "restore", enabled: false },
	);
});

test("findBranchActivationState reads the newest valid state entry", () => {
	const entries = [
		{ type: "message" },
		{ type: "custom", customType: "pi-rem-context-state", data: { enabled: false } },
		{ type: "custom", customType: "other-state", data: { enabled: true } },
		{ type: "custom", customType: "pi-rem-context-state", data: { enabled: true } },
	];
	assert.equal(findBranchActivationState(entries), true);
	assert.equal(
		findBranchActivationState([
			{ type: "custom", customType: "pi-rem-context-state", data: { enabled: false } },
			{ type: "custom", customType: "pi-rem-context-state", data: { enabled: "yes" } },
		]),
		false,
	);
	assert.equal(findBranchActivationState([{ type: "custom", customType: "pi-rem-context-state" }]), undefined);
	assert.equal(findBranchActivationState([]), undefined);
});

test("toggleToolInList changes only the target tool and is idempotent", () => {
	const base = ["read", "bash", "edit"];
	assert.deepEqual(toggleToolInList(base, "compact_context", true), ["read", "bash", "edit", "compact_context"]);
	assert.deepEqual(base, ["read", "bash", "edit"], "input list must not be mutated");

	const enabled = ["read", "compact_context", "bash"];
	assert.deepEqual(toggleToolInList(enabled, "compact_context", false), ["read", "bash"]);
	assert.deepEqual(toggleToolInList(enabled, "compact_context", true), ["read", "compact_context", "bash"]);
	assert.deepEqual(toggleToolInList(["read"], "compact_context", false), ["read"]);
	assert.deepEqual(toggleToolInList([], "compact_context", true), ["compact_context"]);
});

test("CompactionGuard blocks back-to-back compactions until a clean turn or user input", () => {
	const guard = new CompactionGuard();
	assert.equal(guard.blocked, false);
	assert.equal(guard.blocked, false);

	guard.markCompacted();
	assert.equal(guard.blocked, true);

	guard.noteTurnEnd("completed", true);
	assert.equal(guard.blocked, true, "a compaction-only turn keeps the guard closed");

	guard.noteTurnEnd("aborted", false);
	assert.equal(guard.blocked, true, "aborted turns do not unblock");
	guard.noteTurnEnd("error", false);
	assert.equal(guard.blocked, true, "error turns do not unblock");

	guard.noteTurnEnd("completed", false);
	assert.equal(guard.blocked, false);

	guard.markCompacted();
	guard.noteUserInput();
	assert.equal(guard.blocked, false);

	guard.markCompacted();
	guard.reset();
	assert.equal(guard.blocked, false);
});
