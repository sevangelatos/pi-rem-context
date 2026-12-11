/**
 * Override-path compaction: builds Pi's compaction preparation from the
 * `agent_before_settle` boundary context and runs Pi's exported `compact()`
 * with the session model registry as the stream function.
 *
 * The cut-point algorithm mirrors Pi's internal `prepareCompaction()` so the
 * override path summarizes and keeps exactly what the native path would, with
 * two additions: cut points may be restricted to persisted entry ids (the
 * boundary preview assigns throwaway ids to uncommitted drafts), and
 * `keepRecentTokens: 0` means "keep nothing" via a self-retaining compaction
 * draft instead of Pi's "keep the last messages" behavior.
 */
import {
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import type {
	CompactionResult,
	CutPointResult,
	ExtensionContext,
	FileOperations,
	ProjectedSessionEntry,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** AgentMessage is not re-exported from the package root; derive it structurally. */
type AgentMessage = ProjectedSessionEntry["messages"][number];
type HostModel = NonNullable<ExtensionContext["model"]>;
type HostThinkingLevel = ExtensionContext["thinkingLevel"];
type HostModelRegistry = ExtensionContext["modelRegistry"];

/** Marks compaction entries this package committed, so repeated override compactions keep their file lists. */
export const REM_CONTEXT_SOURCE = "pi-rem-context";

/**
 * Placeholder first-kept entry id for retain-none compactions. Pi's `compact()`
 * rejects an empty first-kept id, so retain-none passes this sentinel and the
 * committed draft uses `firstKeptEntryId: null` instead.
 */
export const RETAIN_NONE_FIRST_KEPT_ENTRY_ID = "pi-rem-context-retain-none";

/** Structural match for the preparation parameter of Pi's exported `compact()`. */
export interface OverridePreparationData {
	firstKeptEntryId: string;
	messagesToSummarize: AgentMessage[];
	turnPrefixMessages: AgentMessage[];
	isSplitTurn: boolean;
	tokensBefore: number;
	previousSummary?: string;
	fileOps: FileOperations;
	/** Resolved compaction settings shape; the root-exported CompactionSettings is the settings-file variant. */
	settings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
}

export interface OverrideCompactionPreparation {
	preparation: OverridePreparationData;
	/** First-kept id for the committed compaction draft; `null` keeps no preceding entries. */
	draftFirstKeptEntryId: string | null;
}

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

/** A cut must reference a committed, context-visible entry; anything else would orphan kept tool results. */
function isProjectedCutCandidate(entry: ProjectedSessionEntry, persistedEntryIds?: ReadonlySet<string>): boolean {
	return (
		entry.sourceEntry.type !== "compaction" &&
		entry.messages.some(isCutPointMessage) &&
		(persistedEntryIds === undefined || persistedEntryIds.has(entry.sourceEntry.id))
	);
}

function findProjectedTurnStartIndex(entries: readonly ProjectedSessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

function findProjectedCutPoint(
	entries: readonly ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
	persistedEntryIds?: ReadonlySet<string>,
): CutPointResult {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		if (isProjectedCutCandidate(entries[i], persistedEntryIds)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry) =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry) => isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) => entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry),
		) &&
		suffix.every((entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)));
	if (isRecoveryOmissionSuffix) cutIndex++;

	// Never hand an uncommitted preview id or a non-cut entry (such as a tool
	// result) to the session: walk back to the nearest persisted cut candidate
	// before including any leading persisted zero-message metadata entries.
	if (persistedEntryIds !== undefined) {
		while (cutIndex > startIndex && !isProjectedCutCandidate(entries[cutIndex], persistedEntryIds)) cutIndex--;
	}
	const cutCandidateIndex = cutIndex;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		if (persistedEntryIds !== undefined && !persistedEntryIds.has(previous.sourceEntry.id)) break;
		cutIndex--;
	}

	const startsTurn = isProjectedTurnStart(entries[cutCandidateIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

/** Messages a projected entry contributes to the conversation, excluding prompt state. */
function conversationMessagesOf(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	return entry.messages.filter((message) => message.role !== "system");
}

function createFileOps(): FileOperations {
	return { read: new Set(), written: new Set(), edited: new Set() };
}

function addFileOp(toolName: string, args: unknown, fileOps: FileOperations): void {
	const path =
		typeof args === "object" && args !== null && typeof (args as { path?: unknown }).path === "string"
			? (args as { path: string }).path
			: undefined;
	if (path === undefined) return;
	if (toolName === "read") fileOps.read.add(path);
	else if (toolName === "write") fileOps.written.add(path);
	else if (toolName === "edit") fileOps.edited.add(path);
}

function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	if (message.role === "toolResult") {
		// Calls made from codemode scripts are recorded on the script's result.
		for (const call of message.nestedCalls?.calls ?? []) addFileOp(call.name, call.arguments, fileOps);
		return;
	}
	if (message.role !== "assistant") return;
	for (const block of message.content) {
		if (block.type === "toolCall") addFileOp(block.name, block.arguments, fileOps);
	}
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** True when details were written by this package's override path with valid file lists. */
function isRemContextDetails(details: unknown): boolean {
	if (typeof details !== "object" || details === null) return false;
	const record = details as { source?: unknown; readFiles?: unknown; modifiedFiles?: unknown };
	return record.source === REM_CONTEXT_SOURCE && isStringArray(record.readFiles) && isStringArray(record.modifiedFiles);
}

/**
 * Carries file lists from a previous compaction into the new preparation.
 * Pi skips `fromHook` details; this package opts its own override compactions
 * back in so repeated override compactions do not lose file tracking.
 */
function carryOverFileOps(fileOps: FileOperations, prevCompaction: SessionEntry | undefined): void {
	if (prevCompaction === undefined || prevCompaction.type !== "compaction") return;
	const details = prevCompaction.details;
	if (details === undefined || details === null) return;
	if (prevCompaction.fromHook === true && !isRemContextDetails(details)) return;
	const record = details as { readFiles?: unknown; modifiedFiles?: unknown };
	if (Array.isArray(record.readFiles)) {
		for (const file of record.readFiles) if (typeof file === "string") fileOps.read.add(file);
	}
	if (Array.isArray(record.modifiedFiles)) {
		for (const file of record.modifiedFiles) if (typeof file === "string") fileOps.edited.add(file);
	}
}

/**
 * Builds the compaction preparation for the override path from the boundary
 * context preview. Returns undefined when there is nothing to summarize.
 *
 * @param contextEntries projected session entries from `agent_before_settle`
 * @param keepRecentTokens tokens to keep after the cut; `0` keeps nothing
 * @param persistedEntryIds when given, cut points must reference ids from this
 *   set so uncommitted preview drafts are never referenced
 */
export function prepareOverrideCompaction(
	contextEntries: readonly ProjectedSessionEntry[],
	keepRecentTokens: number,
	persistedEntryIds?: ReadonlySet<string>,
): OverrideCompactionPreparation | undefined {
	if (contextEntries.length === 0) return undefined;
	if (contextEntries[contextEntries.length - 1].sourceEntry.type === "compaction") return undefined;

	let previousSummary: string | undefined;
	let boundaryStart = 0;
	let prevCompactionIndex = -1;
	for (let i = 0; i < contextEntries.length; i++) {
		const entry = contextEntries[i];
		if (entry.sourceEntry.type === "compaction" && entry.messages.length > 0) {
			prevCompactionIndex = i;
			break;
		}
	}
	if (prevCompactionIndex >= 0) {
		const prevSource = contextEntries[prevCompactionIndex].sourceEntry;
		if (prevSource.type === "compaction") previousSummary = prevSource.summary;
		boundaryStart = prevCompactionIndex + 1;
	}

	let tokensBefore = 0;
	for (const entry of contextEntries) {
		for (const message of entry.messages) tokensBefore += estimateTokens(message);
	}

	const retainNone = keepRecentTokens === 0;
	let firstKeptEntryId: string;
	let isSplitTurn = false;
	let historyEnd: number;
	let turnPrefixMessages: AgentMessage[] = [];

	if (retainNone) {
		firstKeptEntryId = RETAIN_NONE_FIRST_KEPT_ENTRY_ID;
		historyEnd = contextEntries.length;
	} else {
		const cutPoint = findProjectedCutPoint(contextEntries, boundaryStart, contextEntries.length, keepRecentTokens, persistedEntryIds);
		const cutEntry = contextEntries[cutPoint.firstKeptEntryIndex];
		if (cutEntry === undefined) return undefined;
		if (
			persistedEntryIds !== undefined &&
			(!persistedEntryIds.has(cutEntry.sourceEntry.id) ||
				(cutEntry.messages.length > 0 && !isProjectedCutCandidate(cutEntry, persistedEntryIds)))
		) {
			return undefined;
		}
		firstKeptEntryId = cutEntry.sourceEntry.id;
		isSplitTurn = cutPoint.isSplitTurn;
		historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
		if (cutPoint.isSplitTurn) {
			turnPrefixMessages = contextEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(conversationMessagesOf);
		}
	}

	const messagesToSummarize = contextEntries.slice(boundaryStart, historyEnd).flatMap(conversationMessagesOf);
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	const fileOps = createFileOps();
	carryOverFileOps(fileOps, prevCompactionIndex >= 0 ? contextEntries[prevCompactionIndex].sourceEntry : undefined);
	for (const message of messagesToSummarize) extractFileOpsFromMessage(message, fileOps);
	if (isSplitTurn) {
		for (const message of turnPrefixMessages) extractFileOpsFromMessage(message, fileOps);
	}

	return {
		preparation: {
			firstKeptEntryId,
			messagesToSummarize,
			turnPrefixMessages,
			isSplitTurn,
			tokensBefore,
			...(previousSummary === undefined ? {} : { previousSummary }),
			fileOps,
			settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens },
		},
		draftFirstKeptEntryId: retainNone ? null : firstKeptEntryId,
	};
}

export interface OverrideCompactionRequest {
	preparation: OverrideCompactionPreparation;
	model: HostModel;
	modelRegistry: HostModelRegistry;
	customInstructions?: string;
	thinkingLevel?: HostThinkingLevel;
	signal?: AbortSignal;
}

export interface OverrideCompactionOutcome {
	summary: string;
	firstKeptEntryId: string | null;
	details: { readFiles: string[]; modifiedFiles: string[]; source: typeof REM_CONTEXT_SOURCE };
	usage: CompactionResult["usage"];
	tokensBefore: number;
}

/**
 * Runs Pi's exported `compact()` for the override path. Auth is resolved at
 * request time by `modelRegistry.streamSimple`, so no API key is passed.
 */
export async function runOverrideCompaction(request: OverrideCompactionRequest): Promise<OverrideCompactionOutcome> {
	const result = await compact(
		request.preparation.preparation,
		request.model,
		undefined,
		undefined,
		request.customInstructions,
		request.signal,
		request.thinkingLevel,
		(model, context, options) => request.modelRegistry.streamSimple(model, context, options),
	);
	const details = result.details as { readFiles?: string[]; modifiedFiles?: string[] } | undefined;
	return {
		summary: result.summary,
		firstKeptEntryId: request.preparation.draftFirstKeptEntryId,
		details: {
			readFiles: details?.readFiles ?? [],
			modifiedFiles: details?.modifiedFiles ?? [],
			source: REM_CONTEXT_SOURCE,
		},
		usage: result.usage,
		tokensBefore: result.tokensBefore,
	};
}
