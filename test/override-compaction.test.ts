import assert from "node:assert/strict";
import { test } from "node:test";

import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

import {
	prepareOverrideCompaction,
	runOverrideCompaction,
	REM_CONTEXT_SOURCE,
	RETAIN_NONE_FIRST_KEPT_ENTRY_ID,
} from "../src/override-compaction.ts";

type Msg = ProjectedSessionEntry["messages"][number];
type HostModel = NonNullable<ExtensionContext["model"]>;
type HostModelRegistry = ExtensionContext["modelRegistry"];

let entryCounter = 0;

function nextEntryId(): string {
	entryCounter += 1;
	return `entry-${entryCounter}`;
}

function longText(tag: string): string {
	return `${tag} ${"x".repeat(4000)}`;
}

function userMsg(text: string): Msg {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as unknown as Msg;
}

function assistantMsg(text: string, toolCalls: Array<{ name: string; args: Record<string, unknown> }> = []): Msg {
	const content: Array<Record<string, unknown>> = [{ type: "text", text }];
	toolCalls.forEach((call, index) => {
		content.push({ type: "toolCall", id: `call-${entryCounter}-${index}`, name: call.name, arguments: call.args });
	});
	return { role: "assistant", content, timestamp: 1 } as unknown as Msg;
}

function toolResultMsg(text: string): Msg {
	return {
		role: "toolResult",
		toolCallId: "call-x",
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	} as unknown as Msg;
}

function systemMsg(): Msg {
	return { role: "system", content: "system prompt", timestamp: 1 } as unknown as Msg;
}

function messageEntry(message: Msg, id = nextEntryId()): ProjectedSessionEntry {
	const sourceEntry = { type: "message", id, timestamp: "2026-01-01T00:00:00.000Z", message } as unknown as SessionEntry;
	return { sourceEntry, messages: [message] };
}

function zeroMessageCustomEntry(id: string): ProjectedSessionEntry {
	const sourceEntry = { type: "custom", id, customType: "other-extension-state", timestamp: "2026-01-01T00:00:00.000Z" } as unknown as SessionEntry;
	return { sourceEntry, messages: [] };
}

function compactionEntry(options: {
	summary: string;
	details?: unknown;
	fromHook?: boolean;
	id?: string;
}): ProjectedSessionEntry {
	const id = options.id ?? nextEntryId();
	const sourceEntry = {
		type: "compaction",
		id,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary: options.summary,
		firstKeptEntryId: "ignored-by-fixtures",
		tokensBefore: 0,
		...(options.details === undefined ? {} : { details: options.details }),
		...(options.fromHook === undefined ? {} : { fromHook: options.fromHook }),
	} as unknown as SessionEntry;
	const summaryMessage = {
		role: "compactionSummary",
		summary: options.summary,
		tokensBefore: 0,
		timestamp: 1,
	} as unknown as Msg;
	return { sourceEntry, messages: [summaryMessage] };
}

function tokensOf(message: Msg): number {
	return estimateTokens(message);
}

test("prepareOverrideCompaction returns undefined for empty context and compaction-tailed context", () => {
	assert.equal(prepareOverrideCompaction([], 0), undefined);
	assert.equal(
		prepareOverrideCompaction([messageEntry(userMsg("hi")), compactionEntry({ summary: "done" })], 500),
		undefined,
	);
});

test("keepRecentTokens 0 summarizes everything as a retain-none preparation", () => {
	const user = userMsg(longText("user"));
	const assistant = assistantMsg(longText("assistant"), [
		{ name: "read", args: { path: "src/read-me.ts" } },
		{ name: "write", args: { path: "src/written.ts" } },
	]);
	const toolResult = toolResultMsg(longText("tool result"));
	const entries = [messageEntry(user), messageEntry(assistant), messageEntry(toolResult)];

	const prepared = prepareOverrideCompaction(entries, 0);
	assert.ok(prepared);
	assert.equal(prepared.draftFirstKeptEntryId, null);
	assert.ok(prepared.preparation.firstKeptEntryId.length > 0);
	assert.equal(prepared.preparation.firstKeptEntryId, RETAIN_NONE_FIRST_KEPT_ENTRY_ID);
	assert.equal(prepared.preparation.isSplitTurn, false);
	assert.deepEqual(prepared.preparation.turnPrefixMessages, []);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user, assistant, toolResult]);
	assert.ok(prepared.preparation.tokensBefore > 0);
	assert.equal(prepared.preparation.previousSummary, undefined);
	assert.ok(prepared.preparation.fileOps.read.has("src/read-me.ts"));
	assert.ok(prepared.preparation.fileOps.written.has("src/written.ts"));
	assert.equal(prepared.preparation.settings.keepRecentTokens, 0);
});

test("runOverrideCompaction commits retain-none with null firstKeptEntryId and tagged details", async () => {
	const assistant = assistantMsg(longText("assistant"), [
		{ name: "read", args: { path: "src/read-me.ts" } },
		{ name: "write", args: { path: "src/written.ts" } },
	]);
	const entries = [messageEntry(userMsg(longText("user"))), messageEntry(assistant), messageEntry(toolResultMsg(longText("tr")))];
	const prepared = prepareOverrideCompaction(entries, 0);
	assert.ok(prepared);

	const fakeModel = { id: "test-model", reasoning: false } as unknown as HostModel;
	const fakeUsage = { input: 11, output: 7 };
	const fakeAssistant = {
		role: "assistant",
		content: [{ type: "text", text: "SUMMARY-TEXT" }],
		usage: fakeUsage,
		stopReason: "stop",
		timestamp: 1,
	};
	const calls: Array<{ model: unknown; context: unknown }> = [];
	const modelRegistry = {
		streamSimple(model: unknown, context: unknown) {
			calls.push({ model, context });
			return { result: async () => fakeAssistant };
		},
	} as unknown as HostModelRegistry;

	const outcome = await runOverrideCompaction({
		preparation: prepared,
		model: fakeModel,
		modelRegistry,
		customInstructions: "Keep API notes",
	});

	assert.equal(outcome.firstKeptEntryId, null);
	assert.equal(outcome.details.source, REM_CONTEXT_SOURCE);
	assert.deepEqual(outcome.details.readFiles, ["src/read-me.ts"]);
	assert.deepEqual(outcome.details.modifiedFiles, ["src/written.ts"]);
	assert.ok(outcome.summary.includes("SUMMARY-TEXT"));
	assert.equal(outcome.usage, fakeUsage);
	assert.ok(outcome.tokensBefore > 0);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].model, fakeModel);
	assert.ok(JSON.stringify(calls[0].context).includes("Keep API notes"));
});

test("keepRecentTokens keeps the recent budget and never cuts at a tool result", () => {
	const user1 = userMsg(longText("user1"));
	const asst1 = assistantMsg(longText("asst1"), [{ name: "read", args: { path: "src/a.ts" } }]);
	const toolResult1 = toolResultMsg(longText("tr1"));
	const user2 = userMsg("small user2");
	const asst2 = assistantMsg("small asst2");
	const entries = [
		messageEntry(user1, "e1"),
		messageEntry(asst1, "e2"),
		messageEntry(toolResult1, "e3"),
		messageEntry(user2, "e4"),
		messageEntry(asst2, "e5"),
	];

	const keep = tokensOf(asst2) + tokensOf(user2);
	const prepared = prepareOverrideCompaction(entries, keep);
	assert.ok(prepared);
	// The budget is exceeded exactly at user2, so the cut lands on the user2 boundary.
	assert.equal(prepared.draftFirstKeptEntryId, "e4");
	assert.equal(prepared.preparation.isSplitTurn, false);
	assert.deepEqual(prepared.preparation.turnPrefixMessages, []);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user1, asst1, toolResult1]);
});

test("cut points ignore uncommitted preview entries", () => {
	const user1 = userMsg(longText("user1"));
	const asst1 = assistantMsg(longText("asst1"));
	const preview = assistantMsg("preview draft");
	const entries = [messageEntry(user1, "e1"), messageEntry(asst1, "e2"), messageEntry(preview, "pv-1")];
	const persisted = new Set(["e1", "e2"]);

	// Budget equals the preview message alone: without the persisted filter the cut
	// would select the preview entry ("pv-1"), which has no committed UUID.
	const prepared = prepareOverrideCompaction(entries, tokensOf(preview), persisted);
	assert.ok(prepared);
	assert.equal(prepared.draftFirstKeptEntryId, "e2");
	assert.notEqual(prepared.preparation.firstKeptEntryId, "pv-1");
});

test("metadata walk-back never lands on an uncommitted preview entry", () => {
	const user1 = userMsg(longText("user1"));
	const asst1 = assistantMsg(longText("asst1"));
	const previewCustom = zeroMessageCustomEntry("pv-1");
	const user2 = userMsg(longText("user2"));
	const asst2 = assistantMsg(longText("asst2"));
	const entries = [
		messageEntry(user1, "e1"),
		messageEntry(asst1, "e2"),
		previewCustom,
		messageEntry(user2, "e3"),
		messageEntry(asst2, "e4"),
	];
	const persisted = new Set(["e1", "e2", "e3", "e4"]);

	const keep = tokensOf(asst2) + tokensOf(user2);
	const prepared = prepareOverrideCompaction(entries, keep, persisted);
	assert.ok(prepared);
	// The metadata walk-back stops before uncommitted pv-1 instead of overshooting to e2.
	assert.equal(prepared.draftFirstKeptEntryId, "e3");
	assert.equal(prepared.preparation.isSplitTurn, false);
	assert.deepEqual(prepared.preparation.turnPrefixMessages, []);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user1, asst1]);
});

test("persisted zero-message metadata before a cut point is kept without overshooting into the previous turn", () => {
	const user1 = userMsg(longText("user1"));
	const asst1 = assistantMsg(longText("asst1"));
	const stateEntry = zeroMessageCustomEntry("e3");
	const user2 = userMsg(longText("user2"));
	const asst2 = assistantMsg(longText("asst2"));
	const entries = [
		messageEntry(user1, "e1"),
		messageEntry(asst1, "e2"),
		stateEntry,
		messageEntry(user2, "e4"),
		messageEntry(asst2, "e5"),
	];
	const persisted = new Set(["e1", "e2", "e3", "e4", "e5"]);

	const keep = tokensOf(asst2) + tokensOf(user2);
	const prepared = prepareOverrideCompaction(entries, keep, persisted);
	assert.ok(prepared);
	assert.equal(prepared.draftFirstKeptEntryId, "e3");
	assert.equal(prepared.preparation.isSplitTurn, false);
	assert.deepEqual(prepared.preparation.turnPrefixMessages, []);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user1, asst1]);
});

test("persisted zero-message metadata after a single prior entry still summarizes that entry", () => {
	const user1 = userMsg(longText("user1"));
	const stateEntry = zeroMessageCustomEntry("e2");
	const user2 = userMsg(longText("user2"));
	const entries = [messageEntry(user1, "e1"), stateEntry, messageEntry(user2, "e3")];
	const persisted = new Set(["e1", "e2", "e3"]);

	const prepared = prepareOverrideCompaction(entries, tokensOf(user2), persisted);
	assert.ok(prepared);
	assert.equal(prepared.draftFirstKeptEntryId, "e2");
	assert.equal(prepared.preparation.isSplitTurn, false);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user1]);
});

test("an oversized turn splits at an assistant message with a turn prefix", () => {
	const user0 = userMsg(longText("user0"));
	const asst0 = assistantMsg(longText("asst0"), [{ name: "read", args: { path: "src/summarized.ts" } }]);
	const user1 = userMsg(longText("user1"));
	const asst1 = assistantMsg(longText("asst1"), [{ name: "read", args: { path: "src/kept.ts" } }]);
	const toolResult1 = toolResultMsg(longText("tr1"));
	const entries = [
		messageEntry(user0, "e1"),
		messageEntry(asst0, "e2"),
		messageEntry(user1, "e3"),
		messageEntry(asst1, "e4"),
		messageEntry(toolResult1, "e5"),
	];

	const keep = tokensOf(toolResult1) + tokensOf(asst1);
	const prepared = prepareOverrideCompaction(entries, keep);
	assert.ok(prepared);
	assert.equal(prepared.draftFirstKeptEntryId, "e4");
	assert.equal(prepared.preparation.isSplitTurn, true);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user0, asst0]);
	assert.deepEqual(prepared.preparation.turnPrefixMessages, [user1]);
	// File ops of summarized messages are tracked; the kept cut-point message stays in context.
	assert.ok(prepared.preparation.fileOps.read.has("src/summarized.ts"));
	assert.ok(!prepared.preparation.fileOps.read.has("src/kept.ts"));
});

test("persisted walk-back never cuts on a tool result entry", () => {
	const user1 = userMsg(longText("user1"));
	const asst1 = assistantMsg(longText("asst1"), [{ name: "read", args: { path: "src/a.ts" } }]);
	const toolResult1 = toolResultMsg(longText("tr1"));
	const previewZero = zeroMessageCustomEntry("pv-1");
	const asst2 = assistantMsg(longText("asst2"));
	const entries = [
		messageEntry(user1, "e1"),
		messageEntry(asst1, "e2"),
		messageEntry(toolResult1, "e3"),
		previewZero,
		messageEntry(asst2, "e4"),
	];
	const persisted = new Set(["e1", "e2", "e3", "e4"]);

	// Budget equals asst2 alone: the cut stays at e4 (stopping before uncommitted pv-1)
	// and never lands on the preceding persisted tool result (e3).
	const prepared = prepareOverrideCompaction(entries, tokensOf(asst2), persisted);
	assert.ok(prepared);
	assert.equal(prepared.draftFirstKeptEntryId, "e4");
	assert.equal(prepared.preparation.isSplitTurn, true);
	assert.deepEqual(prepared.preparation.turnPrefixMessages, [user1, asst1, toolResult1]);
	assert.deepEqual(prepared.preparation.messagesToSummarize, []);

	// Even when e4 is uncommitted (preview), the cut must skip persisted toolResult1 (e3)
	// and land on e2 instead of starting kept context on a tool result.
	const persistedWithoutAsst2 = new Set(["e1", "e2", "e3"]);
	const preparedWithoutAsst2 = prepareOverrideCompaction(entries, tokensOf(asst2), persistedWithoutAsst2);
	assert.ok(preparedWithoutAsst2);
	assert.equal(preparedWithoutAsst2.draftFirstKeptEntryId, "e2");
	assert.equal(preparedWithoutAsst2.preparation.isSplitTurn, true);
	assert.deepEqual(preparedWithoutAsst2.preparation.turnPrefixMessages, [user1]);
	assert.deepEqual(preparedWithoutAsst2.preparation.messagesToSummarize, []);
});

test("returns undefined when no persisted cut candidate exists", () => {
	const toolResult1 = toolResultMsg(longText("tr1"));
	const entries = [messageEntry(toolResult1, "e1"), zeroMessageCustomEntry("pv-1")];
	const persisted = new Set(["e1"]);
	assert.equal(prepareOverrideCompaction(entries, 100, persisted), undefined);
});

test("a context smaller than keepRecentTokens has nothing to summarize", () => {
	const entries = [messageEntry(userMsg("short user")), messageEntry(assistantMsg("short asst"))];
	assert.equal(prepareOverrideCompaction(entries, 1_000_000), undefined);
});

test("system messages are prompt state and never summarized", () => {
	const systemSource = {
		type: "message",
		id: "sys-1",
		timestamp: "2026-01-01T00:00:00.000Z",
		message: systemMsg(),
	} as unknown as SessionEntry;
	const systemEntry: ProjectedSessionEntry = { sourceEntry: systemSource, messages: [systemMsg()] };
	const user = userMsg(longText("user"));
	const prepared = prepareOverrideCompaction([systemEntry, messageEntry(user)], 0);
	assert.ok(prepared);
	assert.deepEqual(prepared.preparation.messagesToSummarize, [user]);
});

test("a previous compaction seeds the boundary, summary, and carried file lists", () => {
	const build = (details: unknown, fromHook: boolean | undefined) => {
		const user1 = userMsg(longText("user1"));
		const asst1 = assistantMsg(longText("asst1"), [
			{ name: "read", args: { path: "src/new-read.ts" } },
			{ name: "write", args: { path: "src/new-write.ts" } },
		]);
		const user2 = userMsg(longText("user2"));
		const asst2 = assistantMsg(longText("asst2"));
		const toolResult2 = toolResultMsg(longText("tr2"));
		const entries = [
			compactionEntry({ summary: "PRIOR", details, fromHook, id: "ec-1" }),
			messageEntry(user1, "e1"),
			messageEntry(asst1, "e2"),
			messageEntry(user2, "e3"),
			messageEntry(asst2, "e4"),
			messageEntry(toolResult2, "e5"),
		];
		const keep = tokensOf(asst2) + tokensOf(toolResult2) + tokensOf(user2);
		return { prepared: prepareOverrideCompaction(entries, keep), user1, asst1 };
	};

	// Pi-generated compaction (!fromHook): details are carried over.
	const native = build({ readFiles: ["src/old-read.ts"], modifiedFiles: ["src/old-mod.ts"] }, undefined);
	assert.ok(native.prepared);
	assert.equal(native.prepared.preparation.previousSummary, "PRIOR");
	assert.deepEqual(native.prepared.preparation.messagesToSummarize, [native.user1, native.asst1]);
	assert.ok(native.prepared.preparation.fileOps.read.has("src/old-read.ts"));
	assert.ok(native.prepared.preparation.fileOps.edited.has("src/old-mod.ts"));
	assert.ok(native.prepared.preparation.fileOps.read.has("src/new-read.ts"));
	assert.ok(native.prepared.preparation.fileOps.written.has("src/new-write.ts"));

	// This package's override compaction (fromHook + source tag): carried over.
	const rem = build(
		{ source: REM_CONTEXT_SOURCE, readFiles: ["src/old-read.ts"], modifiedFiles: ["src/old-mod.ts"] },
		true,
	);
	assert.ok(rem.prepared);
	assert.ok(rem.prepared.preparation.fileOps.read.has("src/old-read.ts"));
	assert.ok(rem.prepared.preparation.fileOps.edited.has("src/old-mod.ts"));

	// Third-party hook details (fromHook without the source tag): ignored.
	const thirdParty = build({ readFiles: ["src/third.ts"], modifiedFiles: [] }, true);
	assert.ok(thirdParty.prepared);
	assert.ok(!thirdParty.prepared.preparation.fileOps.read.has("src/third.ts"));
});
