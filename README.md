# pi-rem-context

REM sleep for your Pi agent's context.

Long sessions accumulate stale tool output, dead-end explorations, and
superseded context — "context rot" that degrades reasoning long before you hit
the hard token limit. Just as REM sleep consolidates memories so you wake up
refreshed, `pi-rem-context` lets the agent proactively compact its context at
natural milestone boundaries (after research, large exploratory reads, or a
completed subtask) to keep working memory focused and lean.

It adds an opt-in, LLM-callable `compact_context` tool. Older history is
distilled into a structured summary through Pi's default compaction mechanism,
and the agent picks up the task refreshed automatically once the turn settles.

## Requirements

- Pi (`@earendil-works/pi-coding-agent`) 1.4 or newer.

## Installation

From a local checkout:

```bash
pi install ./
```

Or try it for a single invocation without changing settings:

```bash
pi -e ./
```

## Activation

The tool is inactive by default. Three ways to activate it, in precedence
order (branch state beats the CLI flag, which beats Pi's resolved defaults):

1. **Interactive toggle** — `/rem-context [on|off|status]`. The toggle is
   persisted as a branch state entry, so it follows the branch it was set on.
   `status` reports the current state without changing anything.
2. **CLI flag** — `--rem-context`. Process-scoped: it re-applies on `/new`
   (a fresh session activates the tool again even if an earlier session ran
   `/rem-context off`).
3. **Persistent default** — Pi's `settings.json` via `defaultTools`:
   `"+compact_context"` globally, or `"-compact_context"` per project. With no
   branch entry and no flag, Pi's resolved default is preserved as-is.

## The `compact_context` tool

```text
customInstructions?: string        focus areas or details to highlight in the summary
keepRecentTokens?: integer (>= 0)  approximate tokens of recent context to keep
```

A call is accepted with a scheduling confirmation; the compaction itself runs
when the turn settles, and a hidden continuation message resumes the
conversation. An anti-loop guard rejects back-to-back calls until one normal
turn without a `compact_context` call, or new user input, arrives.

### Native path (`keepRecentTokens` omitted)

Uses Pi's configured compaction settings, the same path as `/compact`.

### Override path (`keepRecentTokens` given)

Runs at `agent_before_settle` with the requested `keepRecentTokens`. `0` is a
full checkpoint: nothing before the compaction is kept. Cut points are
restricted to committed session entries, so uncommitted preview drafts are
never referenced.

Two trade-offs of the override path:

- **`fromHook: true` and file carry-over.** Override compactions are committed
  through Pi's boundary hook and marked `fromHook: true`. Pi's native
  compaction never carries file lists over from `fromHook` entries, so a later
  native `/compact` restarts file tracking. `pi-rem-context` tags its own
  entries and carries their file lists forward, so repeated override
  compactions keep tracking files that were read or modified.
- **Escape during override compaction.** Pi's `agent_before_settle` abort
  behavior stops the post-compaction continuation; the committed compaction
  itself is kept. Escape does not cancel the in-flight override summary
  request.

## Development

```bash
npm install        # devDependencies only; host packages stay peer-only
npm test           # unit, integration, and Pi loader smoke tests
npm run typecheck  # tsc against the installed Pi release
```

Tests and typecheck resolve the host-provided packages
(`@earendil-works/pi-coding-agent`, `typebox`) from the installed Pi release.
Set `PI_NODE_MODULES` to point at a `node_modules` directory that provides
them if auto-discovery does not find your installation.
