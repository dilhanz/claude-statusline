# claude-statusline

A status line for [Claude Code](https://claude.com/claude-code). One line, no dependencies, pure Node.js built-ins.

```
Claude Opus 5 │ Refactoring the parser │ ship@main │ 47k/200k ████░░░░░░ 40% │ think on │ 5h ●●○○○○ 31% @2h14m │ 7d ●●●●○○ 68% @3d │ $1.42
```

## Segments

| Segment | Shown when |
|---|---|
| **Model** — the display name Claude Code reports | always |
| **Active task** — the in-progress todo's `activeForm` | a todo is in progress |
| **dir@branch** — cwd basename + current git branch | always (branch omitted outside a repo) |
| **Context** — tokens used / window size + a 10-cell bar | always |
| **Thinking** — `think on` | `alwaysThinkingEnabled` is set in `~/.claude/settings.json` |
| **Rate limits** — 5h and 7d windows with a bar and reset countdown | Claude Code supplies `rate_limits` |
| **Cost** — session spend in USD | Claude Code supplies a non-zero `cost.total_cost_usd` |

The context bar is scaled against 80% of the window (the usable budget before auto-compact), so it reads 100% when raw usage hits 80%. It shifts green → yellow → orange → blinking red as pressure rises.

## Install

Requires Node.js 18+.

Clone it anywhere:

```bash
git clone https://github.com/dilhanz/claude-statusline.git ~/.claude/claude-statusline
```

Then point `statusLine` at it in `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/claude-statusline/statusline.cjs"
  }
}
```

Restart Claude Code (or run `/config`) and the line appears.

## How it works

Claude Code invokes the command on its **StatusLine** event, pipes a JSON payload on stdin, and renders whatever the process writes to stdout. This script parses that payload, gathers two extras locally (git branch via `git rev-parse`, the active todo from `~/.claude/todos`), and writes one ANSI-coloured line.

Every failure path is swallowed: a missing field, an unreadable settings file, or a git call that times out degrades to a shorter line rather than breaking the status bar. Empty stdin prints `Claude`.

### Context bridge

Alongside rendering, the script writes context metrics to:

```
${CLAUDE_PLUGIN_DATA:-$TMPDIR/claude-ship}/claude-ctx-{session_id}.json
```

```json
{ "session_id": "...", "remaining_percentage": 42, "used_pct": 72, "timestamp": 1755950000 }
```

The status line is only visible to *you* — a hook that wants Claude to react to context pressure has no other way to learn about it. Consuming that file is optional; if nothing reads it, the write is harmless. It is written atomically (temp file + rename) so a reader never sees a partial JSON document.

## Customising

Everything lives in one file. The pieces worth touching are at the top:

- `C` — the ANSI colour table (24-bit truecolor).
- `contextBar()` — bar width, glyphs, and the 63/81/95 colour thresholds.
- `rateBar()` — the 5h/7d dot bars and their 50/70/90 thresholds.
- `main()` — the `parts.push(...)` order, which is the segment order.

## Tests

```bash
npm test
```

14 tests over `node --test`, covering the context scaling math, bar rendering, colour thresholds, model/directory display, and the atomic bridge write.

## Credit

Extracted from the status line built for [Ship](https://github.com/dilhanz/ship), a feature-centric development framework for Claude Code.

## License

MIT
