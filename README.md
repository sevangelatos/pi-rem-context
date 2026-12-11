# pi-rem-context

[![Pi Version](https://img.shields.io/badge/Pi-1.4+-blue)](https://pi.dev)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

REM sleep for your [Pi](https://pi.dev) agent's context.

Long sessions get cluttered with old tool output and dead ends. This context rot degrades reasoning long before you hit the token limit. `pi-rem-context` lets the agent proactively summarize the conversation at natural breaks to keep the context focused.

The extension is lean and stays out of the way. It adds almost nothing to your context and is disabled by default.

To enable it by default, add `+compact_context` to your `defaultTools` list in `settings.json`.

## Requirements

- Pi 1.4 or newer.

## Installation

Install via git:

```bash
pi install git:github.com/sevangelatos/pi-rem-context
```

Try it once:

```bash
pi -e git:github.com/sevangelatos/pi-rem-context --rem-context
```

Local dev: `pi install ./`

## Activation

**Inactive by default.** Precedence is top to bottom.

| Method | Command / Flag | Scope |
|---|---|---|
| **Interactive** | `/rem-context [on\|off\|status]` | Branch state |
| **CLI Flag** | `--rem-context` | Process scoped |
| **Persistent** | `+compact_context` in `settings.json` | Global or project default |

## Usage

1. **Activate**: Run `/rem-context on` or use the flag.
2. **Work**: Do a large task. Prompt the agent to compact at milestones or add it to the plan.
3. **Compact**: The agent calls `compact_context`.
4. **Resume**: The agent continues the task automatically.

## The `compact_context` tool

```text
customInstructions?: string        what to highlight in the summary
keepRecentTokens?: integer (>= 0)  approximate tokens to keep
```

Compaction runs when the turn settles. An anti-loop guard prevents back-to-back calls.

### Native path

Leave `keepRecentTokens` empty to use Pi's default settings.

### Override path

Provide `keepRecentTokens` to force a specific size.

## Development

```bash
npm install
npm test
npm run typecheck
```

## License

MIT
