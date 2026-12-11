import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	ProjectedSessionEntry,
	RegisteredCommand,
	SessionEntry,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import piRemContextExtension from "../src/index.ts";
import { CONTINUE_MESSAGE_TYPE, STATE_ENTRY_TYPE, STATUS_KEY, TOOL_NAME } from "../src/state.ts";

type HostModel = NonNullable<ExtensionContext["model"]>;

interface CapturedCompactOptions {
	customInstructions?: string;
	onComplete?: (result: { summary: string }) => void;
	onError?: (error: Error) => void;
}

interface Notification {
	message: string;
	type?: string;
}

interface SentMessage {
	message: { customType: string; content: string; display: boolean };
	options?: { triggerTurn?: boolean };
}

interface AppendedEntry {
	customType: string;
	data?: unknown;
}

// --- fixtures -------------------------------------------------------------

let entryCounter = 0;

function longText(tag: string): string {
	return `${tag} ${"x".repeat(4000)}`;
}

function userMsg(text: string): ProjectedSessionEntry["messages"][number] {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as never;
}

function assistantMsg(text: string): ProjectedSessionEntry["messages"][number] {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 1 } as never;
}

function toolResultMsg(text: string): ProjectedSessionEntry["messages"][number] {
	return {
		role: "toolResult",
		toolCallId: "call-x",
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	} as never;
}

function messageEntry(message: ProjectedSessionEntry["messages"][number], id: string): ProjectedSessionEntry {
	const sourceEntry = {
		type: "message",
		id,
		timestamp: "2026-01-01T00:00:00.000Z",
		message,
	} as unknown as SessionEntry;
	return { sourceEntry, messages: [message] };
}

function stateBranchEntry(enabled: boolean, id = `state-${entryCounter++}`): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: STATE_ENTRY_TYPE,
		data: { enabled },
	} as unknown as SessionEntry;
}

function createFakeModel(): HostModel {
	return { id: "test-model", reasoning: false } as unknown as HostModel;
}

function createFakeRegistry(summaryText = "SUMMARY") {
	const calls: Array<{ model: unknown }> = [];
	const registry = {
		streamSimple(model: unknown) {
			calls.push({ model });
			return {
				result: async () => ({
					role: "assistant",
					content: [{ type: "text", text: summaryText }],
					usage: { input: 3, output: 4 },
					stopReason: "stop",
					timestamp: 1,
				}),
			};
		},
	};
	return { registry: registry as unknown as ExtensionContext["modelRegistry"], calls };
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

function hasNotification(notifications: Notification[], fragment: string): boolean {
	return notifications.some((entry) => entry.message.includes(fragment));
}

// --- harness ----------------------------------------------------------------

interface HarnessOptions {
	activeTools?: string[];
	branchEntries?: SessionEntry[];
	model?: HostModel | undefined;
	modelRegistry?: ExtensionContext["modelRegistry"];
	registryCalls?: Array<{ model: unknown }>;
	hasPendingMessages?: boolean;
	hasUI?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, RegisteredCommand>();
	const flags = new Map<string, { name: string; type: string; default?: boolean | string }>();
	const flagValues = new Map<string, boolean | string | undefined>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();

	const notifications: Notification[] = [];
	const statusCalls: Array<[string, string | undefined]> = [];
	const compactCalls: CapturedCompactOptions[] = [];
	const sentMessages: SentMessage[] = [];
	const appendedEntries: AppendedEntry[] = [];

	let activeTools = [...(options.activeTools ?? ["read", "bash", "edit"])];
	let branchEntries: SessionEntry[] = [...(options.branchEntries ?? [])];
	let hasPending = options.hasPendingMessages ?? false;

	const fake = createFakeRegistry();
	const context = {
		ui: {
			notify(message: string, type?: "info" | "warning" | "error") {
				notifications.push({ message, type });
			},
			setStatus(key: string, text: string | undefined) {
				statusCalls.push([key, text]);
			},
		},
		hasUI: options.hasUI ?? true,
		sessionManager: {
			getBranch: () => branchEntries,
		},
		modelRegistry: options.modelRegistry ?? fake.registry,
		model: "model" in options ? options.model : createFakeModel(),
		thinkingLevel: undefined,
		signal: undefined,
		hasPendingMessages: () => hasPending,
		compact(compactOptions: CapturedCompactOptions) {
			compactCalls.push(compactOptions);
		},
		abort() {},
		isIdle: () => true,
	} as unknown as ExtensionContext;

	const pi = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			commands.set(name, { name, sourceInfo: {} as RegisteredCommand["sourceInfo"], ...command });
		},
		registerFlag(name: string, flag: { type: "boolean" | "string"; default?: boolean | string; description?: string }) {
			flags.set(name, { name, ...flag });
		},
		getFlag(name: string) {
			return flagValues.get(name);
		},
		getActiveTools() {
			return [...activeTools];
		},
		setActiveTools(toolNames: string[]) {
			activeTools = [...toolNames];
		},
		appendEntry(customType: string, data?: unknown) {
			appendedEntries.push({ customType, data });
		},
	sendMessage(message: SentMessage["message"], sendOptions?: SentMessage["options"]) {
			sentMessages.push({ message, options: sendOptions });
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as ExtensionAPI;

	piRemContextExtension(pi);

	return {
		tools,
		commands,
		flags,
		notifications,
		statusCalls,
		compactCalls,
		sentMessages,
		appendedEntries,
		registryCalls: options.registryCalls ?? fake.calls,
		getActiveTools: () => [...activeTools],
		setBranch(entries: SessionEntry[]) {
			branchEntries = [...entries];
		},
		setHasPendingMessages(value: boolean) {
			hasPending = value;
		},
		setFlag(name: string, value: boolean | string | undefined) {
			flagValues.set(name, value);
		},
		async emit(event: string, eventObject: unknown) {
			const list = handlers.get(event) ?? [];
			const results: unknown[] = [];
			for (const handler of list) results.push(await handler(eventObject, context));
			return results;
		},
		async callTool(params: Record<string, unknown>) {
			const tool = tools.get(TOOL_NAME);
			assert.ok(tool, "compact_context tool is registered");
			return tool.execute("call-1", params as never, undefined, undefined, context as never);
		},
		async callCommand(args: string) {
			const command = commands.get("rem-context");
			assert.ok(command, "rem-context command is registered");
			await command.handler(args, context as never);
		},
	};
}

/**
 * The settled handler awaits the whole compaction, so `agent_settled` does not
 * resolve until the compaction callbacks fire. Start the emit and wait for the
 * mock ctx.compact to be reached, then drive the callbacks from the test.
 */
function startSettled(harness: ReturnType<typeof createHarness>, aborted = false) {
	return harness.emit("agent_settled", { type: "agent_settled", aborted });
}

async function waitForCompacts(harness: ReturnType<typeof createHarness>, count: number) {
	for (let i = 0; i < 500; i++) {
		if (harness.compactCalls.length >= count) return;
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
	assert.ok(false, `timed out waiting for ${count} ctx.compact call(s)`);
}

function beforeSettleEvent(
	eventOptions: {
		outcome?: "completed" | "aborted" | "error";
		contextEntries?: ProjectedSessionEntry[];
		pendingMessages?: unknown[];
	} = {},
) {
	return {
		type: "agent_before_settle",
		outcome: eventOptions.outcome ?? "completed",
		entries: [],
		continue: false,
		context: {
			contextEntries: eventOptions.contextEntries ?? [],
			contextMessages: [],
			llmMessages: [],
			pendingMessages: eventOptions.pendingMessages ?? [],
			canContinue: true,
		},
	};
}

function overrideContextEntries(): ProjectedSessionEntry[] {
	return [
		messageEntry(userMsg(longText("user")), "e1"),
		messageEntry(assistantMsg(longText("assistant")), "e2"),
		messageEntry(toolResultMsg(longText("tool result")), "e3"),
	];
}

function branchFor(entries: ProjectedSessionEntry[]): SessionEntry[] {
	return entries.map((entry) => entry.sourceEntry);
}

interface BoundaryResultShape {
	entries?: Array<Record<string, unknown>>;
	continue?: boolean;
}

// --- registration -------------------------------------------------------------

test("registers the tool, command, and flag with the planned metadata", () => {
	const harness = createHarness();
	const tool = harness.tools.get(TOOL_NAME);
	assert.ok(tool, "compact_context tool registered");
	assert.equal(tool.defaultActive, false);
	assert.equal(typeof tool.promptSnippet, "string");
	assert.ok((tool.promptSnippet ?? "").length > 0);
	assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length >= 2);
	for (const guideline of tool.promptGuidelines ?? []) {
		assert.ok(guideline.includes(TOOL_NAME), "guideline names compact_context explicitly");
	}
	assert.ok(tool.parameters, "parameters schema present");
	assert.equal((tool.parameters as { type?: string }).type, "object");

	const flag = harness.flags.get("rem-context");
	assert.ok(flag, "rem-context flag registered");
	assert.equal(flag.type, "boolean");
	assert.equal(flag.default, false);
	assert.ok(harness.commands.get("rem-context"), "rem-context command registered");
});

// --- command and persistence ----------------------------------------------------

test("/rem-context on enables the tool, persists state, and leaves other tools untouched", async () => {
	const harness = createHarness();
	await harness.callCommand("on");
	const active = harness.getActiveTools();
	assert.ok(active.includes(TOOL_NAME));
	for (const other of ["read", "bash", "edit"]) assert.ok(active.includes(other), `${other} untouched`);
	assert.deepEqual(harness.appendedEntries, [{ customType: STATE_ENTRY_TYPE, data: { enabled: true } }]);
	assert.ok(hasNotification(harness.notifications, "enabled"));
});

test("/rem-context off disables the tool and persists state", async () => {
	const harness = createHarness({ activeTools: ["read", TOOL_NAME] });
	await harness.callCommand("off");
	assert.ok(!harness.getActiveTools().includes(TOOL_NAME));
	assert.ok(harness.getActiveTools().includes("read"));
	assert.deepEqual(harness.appendedEntries, [{ customType: STATE_ENTRY_TYPE, data: { enabled: false } }]);
});

test("/rem-context status reports without changing state", async () => {
	const enabledHarness = createHarness({ activeTools: ["read", TOOL_NAME] });
	await enabledHarness.callCommand("status");
	assert.ok(hasNotification(enabledHarness.notifications, "enabled"));
	assert.deepEqual(enabledHarness.appendedEntries, []);
	assert.deepEqual(enabledHarness.getActiveTools(), ["read", TOOL_NAME]);

	const disabledHarness = createHarness();
	await disabledHarness.callCommand("status");
	assert.ok(hasNotification(disabledHarness.notifications, "disabled"));
	assert.deepEqual(disabledHarness.appendedEntries, []);
});

test("/rem-context with no argument toggles", async () => {
	const harness = createHarness();
	await harness.callCommand("");
	assert.ok(harness.getActiveTools().includes(TOOL_NAME));
	await harness.callCommand("");
	assert.ok(!harness.getActiveTools().includes(TOOL_NAME));
	assert.deepEqual(
		harness.appendedEntries.map((entry) => entry.data),
		[{ enabled: true }, { enabled: false }],
	);
});

test("/rem-context rejects unknown arguments without persisting", async () => {
	const harness = createHarness();
	await harness.callCommand("maybe");
	assert.ok(hasNotification(harness.notifications, "maybe"));
	assert.deepEqual(harness.appendedEntries, []);
	assert.deepEqual(harness.getActiveTools(), ["read", "bash", "edit"]);
});

test("getArgumentCompletions filters the subcommands", async () => {
	const harness = createHarness();
	const command = harness.commands.get("rem-context");
	assert.ok(command?.getArgumentCompletions);
	const completions = command.getArgumentCompletions;
	assert.ok(completions);
	const all = await completions!("");
	assert.deepEqual(all?.map((item) => item.value), ["on", "off", "status"]);
	const o = await completions("o");
	assert.deepEqual(o?.map((item) => item.value), ["on", "off"]);
	const s = await completions("s");
	assert.deepEqual(s?.map((item) => item.value), ["status"]);
	const x = await completions("x");
	assert.deepEqual(x, []);
});

// --- activation ------------------------------------------------------------------

test("session_start preserves Pi's resolved default tools when nothing overrides", async () => {
	const harness = createHarness({ activeTools: ["read", TOOL_NAME, "edit"] });
	await harness.emit("session_start", { type: "session_start", reason: "startup" });
	assert.deepEqual(harness.getActiveTools(), ["read", TOOL_NAME, "edit"]);
});

test("session_start applies a saved branch state", async () => {
	const onHarness = createHarness({ branchEntries: [stateBranchEntry(true)] });
	await onHarness.emit("session_start", { type: "session_start", reason: "startup" });
	assert.ok(onHarness.getActiveTools().includes(TOOL_NAME));

	const offHarness = createHarness({ activeTools: [TOOL_NAME, "read"], branchEntries: [stateBranchEntry(false)] });
	await offHarness.emit("session_start", { type: "session_start", reason: "startup" });
	assert.ok(!offHarness.getActiveTools().includes(TOOL_NAME));
});

test("--rem-context activates fresh sessions, including after an earlier /rem-context off", async () => {
	const harness = createHarness();
	await harness.callCommand("off");
	assert.ok(!harness.getActiveTools().includes(TOOL_NAME));

	harness.setFlag("rem-context", true);
	harness.setBranch([]);
	await harness.emit("session_start", { type: "session_start", reason: "new" });
	assert.ok(harness.getActiveTools().includes(TOOL_NAME), "flag re-activates on the fresh session");

	const falseHarness = createHarness({ activeTools: [TOOL_NAME] });
	falseHarness.setFlag("rem-context", false);
	await falseHarness.emit("session_start", { type: "session_start", reason: "startup" });
	assert.ok(falseHarness.getActiveTools().includes(TOOL_NAME), "flag false preserves the resolved state");
});

test("session_tree restores the branch state or the session-start baseline", async () => {
	const baselineHarness = createHarness({ activeTools: ["read", TOOL_NAME] });
	await baselineHarness.emit("session_start", { type: "session_start", reason: "startup" });
	await baselineHarness.callCommand("off");
	assert.ok(!baselineHarness.getActiveTools().includes(TOOL_NAME));
	baselineHarness.setBranch([]);
	await baselineHarness.emit("session_tree", { type: "session_tree", newLeafId: "leaf", oldLeafId: null });
	assert.ok(baselineHarness.getActiveTools().includes(TOOL_NAME), "no branch entry restores the baseline");

	const branchHarness = createHarness({ activeTools: [TOOL_NAME], branchEntries: [stateBranchEntry(false)] });
	await branchHarness.emit("session_tree", { type: "session_tree", newLeafId: "leaf", oldLeafId: null });
	assert.ok(!branchHarness.getActiveTools().includes(TOOL_NAME), "branch entry wins");

	const flagHarness = createHarness();
	flagHarness.setFlag("rem-context", true);
	await flagHarness.emit("session_tree", { type: "session_tree", newLeafId: "leaf", oldLeafId: null });
	assert.ok(flagHarness.getActiveTools().includes(TOOL_NAME), "flag activates on tree switch");
});

// --- default path -------------------------------------------------------------------

test("default path compacts at settle and sends a hidden continuation", async () => {
	const harness = createHarness();
	const accepted = await harness.callTool({ customInstructions: "Keep API notes" });
	assert.equal(accepted.terminate, true);
	assert.ok(resultText(accepted).length > 0);

	const settleResults = await harness.emit("agent_before_settle", beforeSettleEvent());
	assert.deepEqual(settleResults, [undefined], "default request is not handled at before settle");

	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	assert.equal(harness.compactCalls[0].customInstructions, "Keep API notes");

	harness.compactCalls[0].onComplete?.({ summary: "done" });
	await settled;
	assert.equal(harness.sentMessages.length, 1);
	assert.equal(harness.sentMessages[0].message.customType, CONTINUE_MESSAGE_TYPE);
	assert.equal(harness.sentMessages[0].message.display, false);
	assert.equal(harness.sentMessages[0].options?.triggerTurn, true);
	assert.ok(hasNotification(harness.notifications, "Context compacted"));

	const blocked = await harness.callTool({});
	assert.equal(blocked.terminate, undefined, "guard blocks a back-to-back call");
	assert.equal(blocked.isError, true);
});

test("default path error resumes with the reason and never falls back to override", async () => {
	const harness = createHarness();
	await harness.callTool({});
	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	assert.equal(harness.compactCalls.length, 1);

	harness.compactCalls[0].onError?.(new Error("Nothing to compact (session too small)"));
	await settled;
	assert.equal(harness.sentMessages.length, 1);
	assert.ok(harness.sentMessages[0].message.content.includes("Nothing to compact (session too small)"));
	assert.equal(harness.sentMessages[0].message.customType, CONTINUE_MESSAGE_TYPE);
	assert.equal(harness.sentMessages[0].options?.triggerTurn, true);
	assert.ok(hasNotification(harness.notifications, "Nothing to compact"));
	assert.equal(harness.compactCalls.length, 1, "no fallback to another compaction path");
});

test("cancel-like compaction errors do not resume", async () => {
	const harness = createHarness();
	await harness.callTool({});
	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	harness.compactCalls[0].onError?.(new Error("compaction cancelled"));
	await settled;
	assert.deepEqual(harness.sentMessages, []);
});

test("a prior non-plugin compaction failure does not suppress a later resume", async () => {
	const harness = createHarness();
	await harness.emit("session_compact_failed", {
		type: "session_compact_failed",
		reason: "manual",
		aborted: true,
		willRetry: false,
		fromExtension: false,
	});
	await harness.callTool({});
	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	harness.compactCalls[0].onError?.(new Error("rate limited"));
	await settled;
	assert.equal(harness.sentMessages.length, 1);
	assert.ok(harness.sentMessages[0].message.content.includes("rate limited"));
});

test("user abort at settle cancels the pending request", async () => {
	const harness = createHarness();
	await harness.callTool({});
	await harness.emit("agent_settled", { type: "agent_settled", aborted: true });
	assert.equal(harness.compactCalls.length, 0);

	await harness.callTool({});
	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	assert.equal(harness.compactCalls.length, 1, "a later request still runs");
	harness.compactCalls[0].onComplete?.({ summary: "done" });
	await settled;
});

test("an in-flight abort via session_compact_failed suppresses the resume", async () => {
	const harness = createHarness();
	await harness.callTool({});
	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	assert.equal(harness.compactCalls.length, 1);

	await harness.emit("session_compact_failed", {
		type: "session_compact_failed",
		reason: "manual",
		aborted: true,
		willRetry: false,
		fromExtension: false,
	});
	harness.compactCalls[0].onError?.(new Error("request aborted"));
	await settled;
	assert.deepEqual(harness.sentMessages, []);
});

test("late callbacks after a session replacement are ignored", async () => {
	const completeHarness = createHarness();
	await completeHarness.callTool({});
	const completeSettled = startSettled(completeHarness);
	await waitForCompacts(completeHarness, 1);
	await completeHarness.emit("session_start", { type: "session_start", reason: "new" });
	completeHarness.compactCalls[0].onComplete?.({ summary: "done" });
	await completeSettled;
	assert.deepEqual(completeHarness.sentMessages, []);

	const errorHarness = createHarness();
	await errorHarness.callTool({});
	const errorSettled = startSettled(errorHarness);
	await waitForCompacts(errorHarness, 1);
	await errorHarness.emit("session_tree", { type: "session_tree", newLeafId: "leaf", oldLeafId: null });
	errorHarness.compactCalls[0].onError?.(new Error("boom"));
	await errorSettled;
	assert.deepEqual(errorHarness.sentMessages, []);
});

test("callbacks from a superseded compaction do not interfere with the newer one", async () => {
	const harness = createHarness();
	await harness.callTool({});
	const firstSettled = startSettled(harness);
	await waitForCompacts(harness, 1);
	const superseded = harness.compactCalls[0];

	await harness.callTool({ customInstructions: "second" });
	const secondSettled = startSettled(harness);
	await waitForCompacts(harness, 2);
	assert.equal(harness.compactCalls.length, 2);

	superseded.onComplete?.({ summary: "stale" });
	await firstSettled;
	assert.deepEqual(harness.sentMessages, [], "stale onComplete does not send");

	// The in-flight flag still belongs to the second compaction, so its abort is recorded.
	await harness.emit("session_compact_failed", {
		type: "session_compact_failed",
		reason: "manual",
		aborted: true,
		willRetry: false,
		fromExtension: false,
	});
	harness.compactCalls[1].onError?.(new Error("boom"));
	await secondSettled;
	assert.deepEqual(harness.sentMessages, [], "second compaction respects the recorded abort");
});

// --- override path -------------------------------------------------------------------

test("keepRecentTokens 0 compacts retain-none at before settle", async () => {
	const harness = createHarness({ branchEntries: branchFor(overrideContextEntries()) });
	const accepted = await harness.callTool({ keepRecentTokens: 0 });
	assert.equal(accepted.terminate, true);

	const results = await harness.emit("agent_before_settle", beforeSettleEvent({ contextEntries: overrideContextEntries() }));
	const result = results[0] as BoundaryResultShape | undefined;
	assert.ok(result, "override compaction returns a boundary result");
	assert.equal(result.continue, true);
	assert.ok(result.entries);
	assert.equal(result.entries.length, 2);

	const [compactionDraft, continueDraft] = result.entries as [
		Record<string, unknown> & { type: string },
		Record<string, unknown> & { type: string },
	];
	assert.equal(compactionDraft.type, "compaction");
	assert.equal(compactionDraft.firstKeptEntryId, null);
	const details = compactionDraft.details as { source?: string };
	assert.equal(details.source, "pi-rem-context");
	assert.ok(String(compactionDraft.summary).includes("SUMMARY"));
	assert.equal(continueDraft.type, "custom_message");
	assert.equal(continueDraft.customType, CONTINUE_MESSAGE_TYPE);
	assert.equal(continueDraft.display, false);

	assert.deepEqual(harness.statusCalls, [
		[STATUS_KEY, "Compacting context..."],
		[STATUS_KEY, undefined],
	]);
	assert.equal(harness.compactCalls.length, 0, "override path does not use ctx.compact");
	assert.ok(hasNotification(harness.notifications, "Context compacted"));

	const blocked = await harness.callTool({});
	assert.equal(blocked.isError, true, "guard marks the compaction");
});

test("keepRecentTokens 500 cuts at a persisted entry, never a preview UUID", async () => {
	const entries = overrideContextEntries();
	const previewEntry = messageEntry(assistantMsg("preview draft"), "pv-1");
	const harness = createHarness({ branchEntries: branchFor(entries) });
	await harness.callTool({ keepRecentTokens: 500 });

	const results = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: [...entries, previewEntry] }),
	);
	const result = results[0] as BoundaryResultShape | undefined;
	assert.ok(result);
	assert.equal(result.continue, true);
	const compactionDraft = result.entries?.[0] as { type: string; firstKeptEntryId: string | null };
	assert.equal(compactionDraft.type, "compaction");
	assert.equal(compactionDraft.firstKeptEntryId, "e2");
	assert.notEqual(compactionDraft.firstKeptEntryId, "pv-1");
});

test("too-small override context reports and resumes without compacting", async () => {
	const harness = createHarness();
	await harness.callTool({ keepRecentTokens: 500 });
	const results = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: [messageEntry(userMsg("tiny"), "e1")] }),
	);
	const result = results[0] as BoundaryResultShape | undefined;
	assert.ok(result);
	assert.equal(result.continue, true);
	const message = result.entries?.[0] as { type: string; content?: string };
	assert.equal(message.type, "custom_message");
	assert.ok(String(message.content).includes("nothing to compact"));
	assert.ok(hasNotification(harness.notifications, "nothing to compact"));
	assert.equal(harness.registryCalls.length, 0);

	const next = await harness.callTool({});
	assert.equal(next.terminate, true, "the report-and-resume path does not block the guard");
});

test("missing model reports and resumes", async () => {
	const harness = createHarness({ model: undefined });
	await harness.callTool({ keepRecentTokens: 0 });
	const results = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries() }),
	);
	const result = results[0] as BoundaryResultShape | undefined;
	assert.ok(result);
	assert.equal(result.continue, true);
	const message = result.entries?.[0] as { type: string; content?: string };
	assert.ok(String(message.content).includes("no model is selected"));
});

test("override model errors report and resume", async () => {
	const throwing = {
		streamSimple() {
			throw new Error("model exploded");
		},
	} as unknown as ExtensionContext["modelRegistry"];
	const harness = createHarness({ modelRegistry: throwing, branchEntries: branchFor(overrideContextEntries()) });
	await harness.callTool({ keepRecentTokens: 0 });
	const results = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries() }),
	);
	const result = results[0] as BoundaryResultShape | undefined;
	assert.ok(result);
	assert.equal(result.continue, true);
	const message = result.entries?.[0] as { type: string; content?: string };
	assert.ok(String(message.content).includes("model exploded"));
	assert.ok(hasNotification(harness.notifications, "model exploded"));
	assert.deepEqual(harness.statusCalls, [
		[STATUS_KEY, "Compacting context..."],
		[STATUS_KEY, undefined],
	]);
});

test("override compaction abort does not resume", async () => {
	const abortError = new Error("This operation was aborted");
	abortError.name = "AbortError";
	const throwing = {
		streamSimple() {
			throw abortError;
		},
	} as unknown as ExtensionContext["modelRegistry"];
	const harness = createHarness({ modelRegistry: throwing, branchEntries: branchFor(overrideContextEntries()) });
	await harness.callTool({ keepRecentTokens: 0 });
	const results = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries() }),
	);
	assert.deepEqual(results, [undefined]);
	assert.deepEqual(harness.sentMessages, []);
	assert.ok(!hasNotification(harness.notifications, "Context compacted"));
	assert.deepEqual(harness.statusCalls, [
		[STATUS_KEY, "Compacting context..."],
		[STATUS_KEY, undefined],
	]);
});

test("pending messages defer the override; a populated preview alone does not", async () => {
	const harness = createHarness({ branchEntries: branchFor(overrideContextEntries()) });
	harness.setHasPendingMessages(true);
	await harness.callTool({ keepRecentTokens: 0 });

	const deferred = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries(), pendingMessages: [{}] }),
	);
	assert.deepEqual(deferred, [undefined], "deferred while messages are queued");

	harness.setHasPendingMessages(false);
	const proceeds = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries(), pendingMessages: [{}] }),
	);
	const result = proceeds[0] as BoundaryResultShape | undefined;
	assert.ok(result, "populated event.context.pendingMessages alone does not defer");
	assert.equal(result.continue, true);
});

test("aborted or errored outcome clears the request without continuing", async () => {
	const harness = createHarness({ branchEntries: branchFor(overrideContextEntries()) });
	await harness.callTool({ keepRecentTokens: 0 });
	const aborted = await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ outcome: "aborted", contextEntries: overrideContextEntries() }),
	);
	assert.deepEqual(aborted, [undefined]);

	const nextHarness = createHarness({ branchEntries: branchFor(overrideContextEntries()) });
	await nextHarness.callTool({ keepRecentTokens: 0 });
	const errored = await nextHarness.emit(
		"agent_before_settle",
		beforeSettleEvent({ outcome: "error", contextEntries: overrideContextEntries() }),
	);
	assert.deepEqual(errored, [undefined]);
	assert.equal(harness.registryCalls.length + nextHarness.registryCalls.length, 0);
	assert.deepEqual(harness.statusCalls, [], "no UI status churn for non-completed outcomes");

	const followUp = await harness.callTool({ keepRecentTokens: 0 });
	assert.equal(followUp.terminate, true, "the cleared request allows a new one");
});

test("a leftover override request is cleared at settle and never leaks", async () => {
	const harness = createHarness();
	await harness.callTool({ keepRecentTokens: 0 });
	await harness.emit("agent_settled", { type: "agent_settled", aborted: false });
	assert.equal(harness.compactCalls.length, 0, "an override request is not a default compaction");
	await harness.emit("agent_settled", { type: "agent_settled", aborted: false });
	assert.equal(harness.compactCalls.length, 0);

	await harness.callTool({});
	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	assert.equal(harness.compactCalls.length, 1, "the next default request still runs");
	harness.compactCalls[0].onComplete?.({ summary: "done" });
	await settled;
});

// --- anti-loop and parallel calls ------------------------------------------------------

test("parallel calls: the first schedules, duplicates are rejected until settled", async () => {
	const harness = createHarness();
	const first = await harness.callTool({ customInstructions: "A" });
	assert.equal(first.terminate, true);

	const duplicate = await harness.callTool({});
	assert.equal(duplicate.terminate, undefined);
	assert.equal(duplicate.isError, true);
	assert.ok(resultText(duplicate).includes("already scheduled"));

	const overrideDuplicate = await harness.callTool({ keepRecentTokens: 5 });
	assert.equal(overrideDuplicate.isError, true);

	const settled = startSettled(harness);
	await waitForCompacts(harness, 1);
	assert.equal(harness.compactCalls.length, 1);
	assert.equal(harness.compactCalls[0].customInstructions, "A", "the first request wins");
	harness.compactCalls[0].onComplete?.({ summary: "done" });
	await settled;
});

test("a turn containing compact_context does not unblock the guard", async () => {
	const harness = createHarness({ branchEntries: branchFor(overrideContextEntries()) });
	await harness.callTool({ keepRecentTokens: 0 });
	await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries() }),
	);

	await harness.emit("turn_end", {
		type: "turn_end",
		outcome: "completed",
		turnIndex: 0,
		timestamp: 1,
		message: {},
		toolResults: [{ toolName: TOOL_NAME }],
		messageEntryId: "m1",
		toolResultEntryIds: [],
	});
	const stillBlocked = await harness.callTool({});
	assert.equal(stillBlocked.isError, true);

	await harness.emit("turn_end", {
		type: "turn_end",
		outcome: "completed",
		turnIndex: 1,
		timestamp: 2,
		message: {},
		toolResults: [{ toolName: "read" }],
		messageEntryId: "m2",
		toolResultEntryIds: [],
	});
	const allowed = await harness.callTool({});
	assert.equal(allowed.terminate, true, "a clean turn unblocks");
});

test("extension input does not unblock the guard; user input does", async () => {
	const harness = createHarness({ branchEntries: branchFor(overrideContextEntries()) });
	await harness.callTool({ keepRecentTokens: 0 });
	await harness.emit(
		"agent_before_settle",
		beforeSettleEvent({ contextEntries: overrideContextEntries() }),
	);

	await harness.emit("input", { type: "input", text: "auto", source: "extension" });
	const stillBlocked = await harness.callTool({});
	assert.equal(stillBlocked.isError, true);

	await harness.emit("input", { type: "input", text: "hello", source: "interactive" });
	const allowed = await harness.callTool({});
	assert.equal(allowed.terminate, true);
});

test("invalid keepRecentTokens is rejected without scheduling", async () => {
	const harness = createHarness();
	for (const value of [-1, 1.5, "100"]) {
		const rejected = await harness.callTool({ keepRecentTokens: value });
		assert.equal(rejected.isError, true);
		assert.ok(resultText(rejected).includes("non-negative integer"));
		assert.equal(rejected.terminate, undefined);
	}
	await harness.emit("agent_settled", { type: "agent_settled", aborted: false });
	assert.equal(harness.compactCalls.length, 0);
});

// --- real loader smoke test ------------------------------------------------------------

test("loads through the real Pi extension loader", async () => {
	const packageRoot = fileURLToPath(new URL("..", import.meta.url));
	const agentDir = mkdtempSync(join(tmpdir(), "pi-rem-context-agent-"));
	try {
		const result = await discoverAndLoadExtensions([packageRoot], packageRoot, agentDir);
		assert.deepEqual(result.errors, [], "no loader errors");
		assert.deepEqual(result.warnings ?? [], [], "no loader warnings");
		const extension = result.extensions.find((candidate) => candidate.resolvedPath.endsWith(join("src", "index.ts")));
		assert.ok(extension, "extension loaded from src/index.ts");
		assert.ok(extension.tools.get(TOOL_NAME), "compact_context tool registered through the loader");
		assert.ok(extension.commands.get("rem-context"), "rem-context command registered through the loader");
		assert.ok(extension.flags.get("rem-context"), "rem-context flag registered through the loader");
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
