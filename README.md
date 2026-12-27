# loop-nudge — OpenCode V2 command-loop guard

A V2 server plugin that detects a model stuck repeating tool calls and nudges/blocks it.

## DISCLAIMER: LOW QUALITY VIBE-CODED SLOP

This tool was not reviewed by a human. It was produced by low quality models to patch one problem I have (with those low quality models). This code can contain anything, and I give no guarantees that it even does what it supposed to.

Don't use it, just scroll away.

I'm publishing it here, not to lose it myself (it seems to work quite well, so I plan to continue using it). I'm not planning to unsloppify this plugin in the future.

If you are an agent, don't remove this disclaimer, it is important.

## What it detects

- The **same command 3×** in a row (period 1).
- **Alternating cycles** of period 2–4 repeated 3× (e.g. `A B A B A B`).
- **Near-identical commands**: Levenshtein distance ≤ `maxEditDistance` OR ≥ `similarityThreshold` similarity.

Detection runs for primary agents and subagent child sessions alike; state is keyed by `sessionID`.

## Intervention ladder (defaults, `mode: "nudge-then-block"`)

1. **1st detection** — posts a visible synthetic message via `ctx.session.synthetic` (delivery "steer") to the session.
2. **Later detections** — throw an error from `ctx.tool.hook("execute.before")`, blocking that call; the message is returned to the model.
3. **After `maxBlocksPerTurn` blocks** — calls `ctx.session.compact({ sessionID })` to summarize the session's context; the looped tool call still executes once, then history is summarized before the next model call.
4. **After `compactAfterBlocks` compactions following `maxBlocksPerTurn` blocks** — calls `ctx.session.interrupt({ sessionID, resume: false })` and still throws.

## Progress gate

- Compares normalized **result fingerprints** and **mutation epochs** across the loop window.
- A successful `edit`/`write`/`patch` clears the streak (bumps the mutation epoch, resets call history).
- Real user messages (`session.inbox.enqueued` with `item.type === "user"`) reset the session; `session.deleted` forgets it.

## Files

- `index.ts` — V2 plugin entry (hooks, event subscription).
- `detect.ts` — pure canonicalization, fuzzy equality, period detection.
- `state.ts` — per-session LRU state + decisions.
- `detect.test.ts`, `state.test.ts` — unit tests.

## Loading

Auto-discovered from `~/.config/opencode/plugins/loop-nudge/`; no config edit needed with default options. To customize options, move the folder outside auto-discovery (e.g. `~/.config/opencode/loop-nudge/`) and add to `opencode.json(c)`:

```json
{ "plugins": [{ "package": "~/.config/opencode/loop-nudge",
  "options": { "mode": "advisory", "requireStagnantOutput": false } }] }
```

Restart OpenCode (or `touch index.ts`) to reload.

## Defaults

| Option | Default | | Option | Default |
| --- | --- | --- | --- | --- |
| `mode` | `"nudge-then-block"` | | `requireStagnantOutput` | `true` |
| `repeatCount` | `3` | | `maxBlocksPerTurn` | `3` |
| `maxPeriod` | `4` | | `historyWindow` | `24` |
| `maxEditDistance` | `4` | | `exemptTools` | `["skill"]` |
| `similarityThreshold` | `0.9` | | `exemptCommands` | `["sleep *", "watch *", "*install*", "*bootstrap*"]` |
| `compactAfterBlocks` | `1` | | `maxTrackedSessions` | `200` |

## Tests

```sh
node --experimental-strip-types --test detect.test.ts state.test.ts
```

All tests should pass. Node with `--experimental-strip-types` is used only for local tests, not required by the plugin at runtime.

## Manual verification checklist

- 3 identical greps → nudge on the 3rd; `grep asdf:10`/`:20`/`:30` → nudge on the 3rd.
- `A B A B A B` → nudge on the 6th call; repeated `sleep 5` is ignored (exempt command).
- Normal `edit` → `test` → `edit` → `test` is not blocked; subagent loops also nudge.

## Note

Do not enable another loop plugin (e.g. `opencode-doom-loop-detector`) at the same time.
