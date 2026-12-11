/**
 * Pure state helpers for pi-rem-context: pending compaction requests,
 * activation precedence, active-tool list editing, and the anti-loop guard.
 * No imports: every helper here is dependency-free and side-effect-free.
 */

/** Name of the tool exposed to the model. */
export const TOOL_NAME = "compact_context";

/** Custom entry type persisting the /rem-context toggle on a branch. */
export const STATE_ENTRY_TYPE = "pi-rem-context-state";

/** Custom message type for the hidden auto-continuation message. */
export const CONTINUE_MESSAGE_TYPE = "pi-rem-context-continue";

/** Status key used for UI feedback. */
export const STATUS_KEY = "pi-rem-context";

/** CLI flag name registered by the extension. */
export const FLAG_NAME = "rem-context";

/** A compaction request recorded by the tool, consumed at settle time. */
export interface PendingCompactionRequest {
	customInstructions?: string;
	/** `undefined` selects the native compaction path; a number selects the override path. */
	keepRecentTokens?: number;
}

/** Trims user instructions; blank or non-string input becomes undefined. */
export function normalizeCustomInstructions(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

export type KeepRecentTokensValidation =
	| { ok: true; value: number | undefined }
	| { ok: false; error: string };

/** Validates the optional keepRecentTokens parameter: non-negative safe integer. */
export function validateKeepRecentTokens(value: unknown): KeepRecentTokensValidation {
	if (value === undefined) return { ok: true, value: undefined };
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		return { ok: false, error: `keepRecentTokens must be a non-negative integer, received ${String(value)}` };
	}
	return { ok: true, value };
}

/** Minimal shape of a session entry needed to scan for persisted state. */
export interface StateLikeEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/**
 * Returns the enabled flag of the newest valid `pi-rem-context-state` entry,
 * scanning from the newest entry backwards. Malformed entries are skipped.
 */
export function findBranchActivationState(entries: readonly StateLikeEntry[]): boolean | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
		const data = entry.data;
		if (data !== null && typeof data === "object" && typeof (data as { enabled?: unknown }).enabled === "boolean") {
			return (data as { enabled: boolean }).enabled;
		}
	}
	return undefined;
}

/** When activation runs: at session start, or after a branch switch. */
export type ActivationContext = "session_start" | "session_tree";

export type ActivationDecision =
	/** Set the tool active state explicitly (branch entry or CLI flag). */
	| { action: "apply"; enabled: boolean }
	/** Leave the current active state untouched (session start, nothing overrides). */
	| { action: "preserve" }
	/** Restore the baseline captured at session start (branch switch, nothing overrides). */
	| { action: "restore"; enabled: boolean };

export interface ActivationInput {
	/** Newest persisted state entry on the current branch, if any. */
	branchEnabled: boolean | undefined;
	/** Value of the --rem-context CLI flag; only `true` activates. */
	cliFlag: boolean | undefined;
	/** Active-tool state captured at session start, before any override. */
	baselineEnabled: boolean;
	context: ActivationContext;
}

/**
 * Activation precedence: branch entry > CLI flag (when true) > baseline.
 * At session start the baseline means "whatever Pi resolved" (settings,
 * --tools, defaultActive), so nothing is changed when no override applies.
 * After a branch switch, "nothing applies" restores the captured baseline so
 * a toggle on one branch does not stick on a branch without saved state.
 */
export function resolveActivation(input: ActivationInput): ActivationDecision {
	if (input.branchEnabled !== undefined) return { action: "apply", enabled: input.branchEnabled };
	if (input.cliFlag === true) return { action: "apply", enabled: true };
	return input.context === "session_start" ? { action: "preserve" } : { action: "restore", enabled: input.baselineEnabled };
}

/**
 * Returns a new list with the tool enabled or disabled. Other tool names keep
 * their order; enabling an active tool or disabling an inactive one is a
 * no-op copy.
 */
export function toggleToolInList(tools: readonly string[], toolName: string, enabled: boolean): string[] {
	const exists = tools.includes(toolName);
	if (enabled) return exists ? [...tools] : [...tools, toolName];
	return exists ? tools.filter((name) => name !== toolName) : [...tools];
}

/**
 * Blocks back-to-back voluntary compactions: after a compaction succeeds,
 * further calls are rejected until one completed turn without a compaction
 * call, or new user input, arrives.
 */
export class CompactionGuard {
	#blocked = false;

	get blocked(): boolean {
		return this.#blocked;
	}

	markCompacted(): void {
		this.#blocked = true;
	}

	/** Unblocks after a completed turn that did not itself call the tool. */
	noteTurnEnd(outcome: "completed" | "aborted" | "error", includesToolCall: boolean): void {
		if (outcome === "completed" && !includesToolCall) this.#blocked = false;
	}

	noteUserInput(): void {
		this.#blocked = false;
	}

	reset(): void {
		this.#blocked = false;
	}
}
