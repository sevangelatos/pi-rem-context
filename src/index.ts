/**
 * pi-rem-context: an opt-in, LLM-callable `compact_context` tool for proactive
 * context compaction using Pi's default compaction mechanism, an optional
 * keepRecentTokens override path, auto-continuation, and user-controlled
 * activation via `/rem-context` or `--rem-context`.
 */
import { Type } from "typebox";
import type {
	AgentBeforeSettleEventResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";

import {
	prepareOverrideCompaction,
	runOverrideCompaction,
} from "./override-compaction.ts";
import {
	CompactionGuard,
	CONTINUE_MESSAGE_TYPE,
	FLAG_NAME,
	findBranchActivationState,
	normalizeCustomInstructions,
	STATE_ENTRY_TYPE,
	STATUS_KEY,
	TOOL_NAME,
	resolveActivation,
	toggleToolInList,
	validateKeepRecentTokens,
	type ActivationContext,
	type PendingCompactionRequest,
} from "./state.ts";

const TOOL_DESCRIPTION =
	"Proactively compact the conversation context to keep working memory focused and lean. Replaces older history with a structured summary while preserving recent messages, then automatically resumes the task once the current turn settles.";

const PROMPT_SNIPPET = "Compact the conversation to keep context focused and lean";

const PROMPT_GUIDELINES = [
	`Call ${TOOL_NAME} at natural checkpoints—after research, large exploratory output, or a finished subtask—to start the next phase with a clean, focused context.`,
	`Pass customInstructions to ${TOOL_NAME} when you want specific findings, file paths, or constraints emphasized in the summary.`,
];

const SCHEDULED_TEXT =
	"Compaction scheduled. Running now as the turn settles; the task will resume automatically.";

const CONTINUE_AFTER_COMPACTION = "Context compacted. Continue the task.";

const STATUS_COMPACTING = "Compacting context...";

const SUBCOMMANDS = ["on", "off", "status"] as const;

function continueMessage(content: string): SessionBoundaryDraft {
	return { type: "custom_message", customType: CONTINUE_MESSAGE_TYPE, content, display: false };
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

/**
 * Creates the pi-rem-context extension: registers the compact_context tool,
 * the /rem-context command, the --rem-context flag, and the lifecycle
 * handlers that schedule and run proactive compactions.
 */
export default function piRemContextExtension(pi: ExtensionAPI): void {
	/** Request recorded by the tool, consumed at settle (default) or before settle (override). */
	let pendingRequest: PendingCompactionRequest | undefined;
	/** True while a ctx.compact() started from agent_settled is in flight. */
	let inFlightDefaultCompaction = false;
	/** Set by session_compact_failed while a plugin compaction is in flight. */
	let lastDefaultCompactionAborted = false;
	/** Identifies the newest default compaction so superseded callbacks stay inert. */
	let defaultCompactionSeq = 0;
	/** Incremented on every session start or tree switch to invalidate late callbacks. */
	let sessionEpoch = 0;
	/** Active-tool state captured at session start, before any override. */
	let initialDefaultEnabled = false;
	const guard = new CompactionGuard();

	function applyActivation(ctx: ExtensionContext, context: ActivationContext): void {
		const branchEnabled = findBranchActivationState(ctx.sessionManager.getBranch());
		const flag = pi.getFlag(FLAG_NAME);
		const decision = resolveActivation({
			branchEnabled,
			cliFlag: typeof flag === "boolean" ? flag : undefined,
			baselineEnabled: initialDefaultEnabled,
			context,
		});
		if (decision.action === "preserve") return;
		pi.setActiveTools(toggleToolInList(pi.getActiveTools(), TOOL_NAME, decision.enabled));
	}

	function reportAndResume(
		ctx: ExtensionContext,
		entries: AgentBeforeSettleEventResult["entries"],
		epoch: number,
		reason: string,
	): AgentBeforeSettleEventResult | undefined {
		if (sessionEpoch !== epoch) return undefined;
		if (ctx.hasUI) {
			ctx.ui.notify(`Context compaction skipped (${reason}). Continuing.`, "warning");
		}
		return {
			entries: [...(entries ?? []), continueMessage(`Context compaction skipped (${reason}). Continue the task.`)],
			continue: true,
		};
	}

	pi.registerTool({
		name: TOOL_NAME,
		label: "Compact context",
		description: TOOL_DESCRIPTION,
		promptSnippet: PROMPT_SNIPPET,
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: Type.Object({
			customInstructions: Type.Optional(
				Type.String({
					description:
						"Focus areas or specific details to highlight in the summary (e.g., key findings, decisions, or constraints for the next step).",
				}),
			),
			keepRecentTokens: Type.Optional(
				Type.Integer({
					minimum: 0,
					description:
						"Approximate tokens of recent context to keep. 0 keeps nothing; omit to use the session's configured compaction settings.",
				}),
			),
		}),
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const validation = validateKeepRecentTokens(params.keepRecentTokens);
			if (!validation.ok) {
				return {
					content: [{ type: "text", text: `Invalid compact_context request: ${validation.error}` }],
					details: undefined,
					isError: true,
				};
			}
			if (guard.blocked) {
				return {
					content: [
						{
							type: "text",
							text: "Context compaction was recently completed. Wait for a normal turn or new user input before compacting again.",
						},
					],
					details: undefined,
					isError: true,
				};
			}
			if (pendingRequest !== undefined) {
				return {
					content: [{ type: "text", text: "A context compaction is already scheduled for the current turn." }],
					details: undefined,
					isError: true,
				};
			}
			pendingRequest = {
				customInstructions: normalizeCustomInstructions(params.customInstructions),
				keepRecentTokens: validation.value,
			};
			return {
				content: [{ type: "text", text: SCHEDULED_TEXT }],
				details: undefined,
				terminate: true,
			};
		},
	});

	pi.registerCommand("rem-context", {
		description: "Enable, disable, or inspect the compact_context tool for this session.",
		getArgumentCompletions(argumentPrefix) {
			return SUBCOMMANDS.filter((subcommand) => subcommand.startsWith(argumentPrefix)).map((subcommand) => ({
				value: subcommand,
				label: subcommand,
			}));
		},
		async handler(args, ctx) {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				const enabled = pi.getActiveTools().includes(TOOL_NAME);
				ctx.ui.notify(`compact_context is ${enabled ? "enabled" : "disabled"} for this session.`, "info");
				return;
			}
			let enabled: boolean;
			if (arg === "on") enabled = true;
			else if (arg === "off") enabled = false;
			else if (arg === "") enabled = !pi.getActiveTools().includes(TOOL_NAME);
			else {
				ctx.ui.notify(`Unknown /rem-context argument "${args.trim()}". Use on, off, or status.`, "warning");
				return;
			}
			pi.setActiveTools(toggleToolInList(pi.getActiveTools(), TOOL_NAME, enabled));
			pi.appendEntry(STATE_ENTRY_TYPE, { enabled });
			ctx.ui.notify(
				`compact_context ${enabled ? "enabled" : "disabled"} for this session (saved on this branch).`,
				"info",
			);
		},
	});

	pi.registerFlag(FLAG_NAME, {
		type: "boolean",
		default: false,
		description: "Activate the compact_context tool for this process.",
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionEpoch += 1;
		pendingRequest = undefined;
		inFlightDefaultCompaction = false;
		lastDefaultCompactionAborted = false;
		guard.reset();
		// Capture the active state as the baseline for later /tree switches; on /reload,
		// Pi preserves runtime active tools so the current toggle state intentionally
		// becomes the new baseline.
		initialDefaultEnabled = pi.getActiveTools().includes(TOOL_NAME);
		applyActivation(ctx, "session_start");
	});

	pi.on("session_tree", async (_event, ctx) => {
		sessionEpoch += 1;
		pendingRequest = undefined;
		inFlightDefaultCompaction = false;
		lastDefaultCompactionAborted = false;
		guard.reset();
		applyActivation(ctx, "session_tree");
	});

	pi.on("input", async (event) => {
		if (event.source !== "extension") guard.noteUserInput();
	});

	pi.on("turn_end", async (event) => {
		guard.noteTurnEnd(event.outcome, event.toolResults.some((result) => result.toolName === TOOL_NAME));
	});

	pi.on("session_compact_failed", async (event) => {
		if (inFlightDefaultCompaction) lastDefaultCompactionAborted = Boolean(event.aborted);
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		const request = pendingRequest;
		if (request === undefined || request.keepRecentTokens === undefined) return undefined;
		if (event.outcome !== "completed") {
			pendingRequest = undefined;
			return undefined;
		}
		// Defer while queued steering/follow-up messages exist so they run first.
		if (ctx.hasPendingMessages()) return undefined;
		pendingRequest = undefined;

		const epoch = sessionEpoch;
		const keepRecentTokens = request.keepRecentTokens;
		const customInstructions = request.customInstructions;
		const signal = ctx.signal;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, STATUS_COMPACTING);
		try {
			if (ctx.model === undefined) {
				return reportAndResume(ctx, event.entries, epoch, "no model is selected");
			}
			const persistedEntryIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
			const preparation = prepareOverrideCompaction(event.context.contextEntries, keepRecentTokens, persistedEntryIds);
			if (preparation === undefined) {
				return reportAndResume(ctx, event.entries, epoch, "there is nothing to compact yet");
			}
			const outcome = await runOverrideCompaction({
				preparation,
				model: ctx.model,
				modelRegistry: ctx.modelRegistry,
				customInstructions,
				thinkingLevel: ctx.thinkingLevel,
				signal,
			});
			if (sessionEpoch !== epoch) return undefined;
			guard.markCompacted();
			if (ctx.hasUI) ctx.ui.notify("Context compacted (pi-rem-context).", "info");
			return {
				entries: [
					...event.entries,
					{
						type: "compaction",
						summary: outcome.summary,
						firstKeptEntryId: outcome.firstKeptEntryId,
						details: outcome.details,
						usage: outcome.usage,
					},
					continueMessage(CONTINUE_AFTER_COMPACTION),
				],
				continue: true,
			};
		} catch (error) {
			if (sessionEpoch !== epoch) return undefined;
			if (isAbortError(error) || signal?.aborted === true) {
				if (ctx.hasUI) ctx.ui.notify("Context compaction was aborted.", "info");
				return undefined;
			}
			return reportAndResume(ctx, event.entries, epoch, error instanceof Error ? error.message : String(error));
		} finally {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		const request = pendingRequest;
		pendingRequest = undefined;
		if (event.aborted || request === undefined || request.keepRecentTokens !== undefined) return;

		const epoch = sessionEpoch;
		const customInstructions = request.customInstructions;
		const seq = ++defaultCompactionSeq;
		inFlightDefaultCompaction = true;
		lastDefaultCompactionAborted = false;
		// Await the compaction inside the settled handler. The session resolves its idle wait
		// right after the settled handlers return, and ctx.compact() only registers its abort
		// controller asynchronously; without this await, non-interactive (print) runs dispose
		// the session before the summary call finishes and the continuation never starts.
		await new Promise<void>((resolve) => {
			let finished = false;
			const finish = () => {
				if (!finished) {
					finished = true;
					resolve();
				}
			};
			try {
				ctx.compact({
					customInstructions,
					onComplete: () => {
						if (seq === defaultCompactionSeq) {
							inFlightDefaultCompaction = false;
							if (sessionEpoch === epoch) {
								guard.markCompacted();
								if (ctx.hasUI) ctx.ui.notify("Context compacted (pi-rem-context).", "info");
								pi.sendMessage(
									{ customType: CONTINUE_MESSAGE_TYPE, content: CONTINUE_AFTER_COMPACTION, display: false },
									{ triggerTurn: true },
								);
							}
						}
						finish();
					},
					onError: (error) => {
						if (seq === defaultCompactionSeq) {
							const wasAborted = lastDefaultCompactionAborted;
							lastDefaultCompactionAborted = false;
							inFlightDefaultCompaction = false;
							if (sessionEpoch === epoch && !(wasAborted || /cancel/i.test(error.message))) {
								if (ctx.hasUI) {
									ctx.ui.notify(`Context compaction skipped (${error.message}). Continuing.`, "warning");
								}
								pi.sendMessage(
									{
										customType: CONTINUE_MESSAGE_TYPE,
										content: `Context compaction skipped (${error.message}). Continue the task.`,
										display: false,
									},
									{ triggerTurn: true },
								);
							}
						}
						finish();
					},
				});
			} catch {
				// The host wrapper never throws synchronously; if a future host does, treat it
				// as a failed compaction rather than hanging the settle flow.
				if (seq === defaultCompactionSeq) inFlightDefaultCompaction = false;
				finish();
			}
		});
	});
}
