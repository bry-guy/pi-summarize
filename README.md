# pi-summarize

A [pi](https://github.com/earendil-works/pi) extension package with two features, both driven by a cheap side model:

1. **Live activity line.** While the agent works, the working indicator shows one short, specific present-progressive line (≤ 12 words) describing the goal rather than the command, e.g. `Checking why the sync test fails`. Tool calls summarize immediately; text and thinking summarize at most every `intervalMs` (2 s). Only one summary runs at a time: activity that arrives meanwhile waits for it, then one more summary covers the latest activity, so a model that is slower than the updates still gets its lines on screen. A line that arrives after its step has ended shows until the new step has its own, but is never recorded for the new step. Subagents run their own copy of the extension and narrate themselves; the parent shows only what a tool reports as its own progress. While a tool runs, the line shows elapsed time every 5 s (display only, not recorded), so long waits visibly move. Only pi-projects' `role_agent` (which reports what the role run is doing) replaces the line with the last line of its own progress (`onUpdate` partial results) plus the elapsed time, until it ends; other tools' progress (bash's raw log, subagents' tool counts) leaves the line alone. Calls are cancelled only when the run ends, and failures or timeouts (10 s) fall back to a deterministic line such as `Reading files.js…` or `Working…`.

   In the transcript, tool rows and collapsed `"Thinking..."` stubs are hidden (`setHiddenThinkingLabel("")`; Ctrl+T still toggles full thinking blocks). While running, the live line starts as `"Working..."` and keeps each summarized step visible until a newer summary replaces it. Each step (one model turn that runs tools) still records a `kind: "activity"` breadcrumb at `turn_end` for non-TUI hosts, and at `agent_end` the TUI renders one compact clickable `▸ Worked Xs · N steps` line for the run. Set `tuiBreadcrumbs: true` (or `PI_SUMMARIZE_TUI_BREADCRUMBS=1`) to also show each finished step in interactive CLI/TUI scrollback as it happens; non-TUI hosts such as `pi-web` are unaffected. Clicking the run line toggles just that run's steps and tool calls; Ctrl+O expands or collapses all tool rows and run summaries globally. Thinking is never written to the session. With `activity` off, tools and `"Thinking..."` render normally.
2. **Auto-title.** After the first assistant reply in a session with no name, it sets a 2–4 word session name. It never overwrites a name you set, and it does not retry once it has named the session.

Each breadcrumb and each generated title is persisted with `pi.appendEntry("pi-summarize", …)`. These custom entries are not sent to the LLM. Hosts can read them from the session JSONL.

```jsonc
// {"type":"custom","customType":"pi-summarize","data":{"kind":"activity","text":"Reading files.js…","at":1760000000000,"turn":2,"source":"fallback","toolCallIds":["t1"]}}
// {"type":"custom","customType":"pi-summarize","data":{"kind":"title","text":"Fix Sync Adapter","auto":true,"at":1760000000000}}
```

## Host integration

A non-TUI host (such as pi-web) needs only two things: show the extension's `setWorkingMessage` text as the live line (falling back to `Working…` when it is cleared), and render the `activity` entries above, grouping each step's tools by `toolCallIds`. An entry with `"continues": true` is a step that merged into the previous breadcrumb (its `text` repeats that breadcrumb); add its tools to that group instead of showing a new line. Subagents write their own `pi-summarize` activity entries into their session JSONL (the subagent `outputFile`).

## Install

From npm:

```sh
pi install npm:pi-summarize
```

From git:

```sh
pi install git:github.com/bry-guy/pi-summarize
```

From a local checkout:

```sh
pi install /path/to/pi-summarize
```

## Configuration

Set these in `~/.pi/agent/settings.json` under the `pi-summarize` key, or override with environment variables (env wins):

```json
{
  "pi-summarize": {
    "model": "anthropic/claude-haiku-5-5",
    "thinking": "low",
    "activity": true,
    "tuiBreadcrumbs": false,
    "title": true,
    "intervalMs": 2000,
    "maxTokens": 300
  }
}
```

| Setting | Env var | Default | Notes |
|---|---|---|---|
| `model` | `PI_SUMMARIZE_MODEL` | session's current model | `provider/id`. If not found, a warning is shown once and only fallback lines are used. |
| `thinking` | `PI_SUMMARIZE_THINKING` | `off` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`. Invalid values become `off`. |
| `activity` | `PI_SUMMARIZE_ACTIVITY` | `true` | Live working line. `0`/`false`/`off`/`no` disable it. |
| `tuiBreadcrumbs` | `PI_SUMMARIZE_TUI_BREADCRUMBS` | `false` | Show each completed step in interactive CLI/TUI scrollback as it happens. Ignored in non-TUI modes (e.g. `pi-web`). |
| `title` | `PI_SUMMARIZE_TITLE` | `true` | Auto-title. Same false values. |
| `intervalMs` | `PI_SUMMARIZE_INTERVAL_MS` | `2000` | Shortest wait, in milliseconds, between live-line summaries while text or thinking streams. Tool calls and an update that waited for a running summary don't wait for it. Raise it for fewer calls. |
| `maxTokens` | `PI_SUMMARIZE_MAX_TOKENS` | `300` | Output token cap for one live-line summary or session title. Lines stay at 12 words or fewer and titles at 2–4 words; the rest is room for models whose thinking can't be turned off, which would otherwise return nothing. |

`intervalMs` and `maxTokens` must be whole numbers from 1 up; anything else becomes the default. Changes apply from the next session start.

The extension reads `settings.json` from `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Project-level settings are not read.

## Try it

Run pi in the TUI and send a prompt that uses tools. The working line should change from the default spinner text to activity lines. After the first reply, the session name should be set (check `/name` or the session selector).

Non-interactive check:

```sh
cd /tmp && pi --session-dir /tmp/ps-sessions -p "list files in /tmp briefly"
grep '"customType":"pi-summarize"' /tmp/ps-sessions/*.jsonl
```

## Development

```sh
npm test   # node --test on test/*.test.ts (Node ≥ 22.18, native TS type stripping)
mise run release   # tests, refuses an already-published version, then npm publish
```

- `src/core.ts`: config, fallback lines, debounced `ActivityTracker`, auto-title rules. No pi imports.
- `extensions/index.ts`: pi wiring (events, model call via `ctx.modelRegistry.streamSimple`, `setWorkingMessage`, `appendEntry`, `setSessionName`).
- `test/core.test.ts`: unit tests with an injected mock completion.
- `test/extension.test.ts`: loads the extension against a fake pi API and mock registry.

## Limits

- Model calls use `streamSimple`, not `complete()`, because only `streamSimple` accepts a reasoning level. `complete()` is used in pi's own examples.
- Activity entries record `toolCallIds` but not `fromEntryIds`, because streaming events do not carry transcript entry ids.
- Each activity line costs one side-model call. A long run with text streaming makes roughly one call every 2 s. Use a small model.
- Only user-scope settings are read. The extension does not add a settings UI.
