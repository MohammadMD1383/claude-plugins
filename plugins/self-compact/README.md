# self-compact

**Lets Claude compact its own conversation, at a good moment and around a plan: what is done, what remains, what to keep word for word. Then it carries on.**

Automatic compaction runs wherever the limit happens to fall, often in the middle of something, and summarizes without knowing what matters next. `/compact` needs you to be there, and to know what to tell it. Claude knows both: it has just finished a step, and it knows what the next one needs. This plugin gives it the tool to act on that.

```text
> Migrate the parsers to the new API. Compact whenever a parser is finished and tested.

● 3 of 7 parsers done, tests pass. Compacting before the next one.
  self-compact: Claude compacted the conversation (142k → 18k tokens)
● Starting on src/parsers/toml.ts...
```

This is a **mod**: a plugin of function hooks that runs inside Claude Code. It needs Claude Code 2.1.333 or later and nothing else.

## Install

```text
/plugin marketplace add MohammadMD1383/claude-plugins
/plugin install self-compact@mohammadmd-plugins
```

## Ask for it in your own words

There is no command to learn. Say it in a prompt, for now or for later:

- "Compact now, but keep the API notes."
- "When the tests pass, compact and start on the docs."
- "Compact between files. You can forget the log output."

Without being asked, Claude uses its judgment. As the context fills up it is told how full it is, and it compacts at the next natural break if real work remains. To have it only on request, set `suggest_at` to `0`.

## How it works

1. **Claude writes a plan.** It calls the `compact` tool (listed to it as `mcp__self-compact__compact`) with what is done, what remains, what to keep word for word, what can go, and the next step. You are not asked to approve it.
2. **The turn ends and the conversation is compacted**, the same way `/compact` does it, with the plan as its instructions. Finished work shrinks to its outcome, remaining work keeps its details. Your own requests and corrections are always to be kept, even if the plan leaves them out.
3. **Claude carries on.** The done, remaining and keep lists are handed back word for word, not only through the summary, along with the next step. If Claude gave no next step because it is your turn to speak, the plan goes along with your next prompt.

| When | What happens |
| --- | --- |
| You press Esc before the turn has ended | The plan is dropped and nothing is compacted. |
| You send a message before it carries on | The conversation is still compacted, but Claude does not go back to the old plan by itself. |
| The context is under 25% full | Claude is refused, so it cannot lose detail for nothing or compact in a loop. Asking for it yourself overrides this. |
| Compaction fails or another hook blocks it | A line in the transcript says why, and Claude carries on in the full conversation. |
| `/compact` or automatic compaction runs first | It uses the plan, and the conversation is not compacted twice. |
| A subagent calls the tool | It is refused. Only the main conversation compacts itself. |

Automatic compaction and `/compact` otherwise work as before. Percentages are measured against the point where automatic compaction would run, or the context window when it is off.

## Cost

Each compaction is one extra model request over the whole conversation, as `/compact` is, and counts toward your usage. After it, every request is smaller. The plugin also adds a short instruction to the system prompt, one tool definition, and a one-line note each time the context fills by another 10%.

## Configuration

Change these in `/config`, or under `pluginConfigs` in `settings.json`.

| Option | Default | What it does |
| --- | --- | --- |
| `suggest_at` | `60` | How full the context gets (percent) before Claude is told, 0 to 95. It is told again every 10% after that. `0` means never: Claude compacts only when you ask. |
| `resume` | `true` | Start Claude's next turn after compacting. Off, it waits for you, and the plan goes along with your next prompt. |

```json
{
  "pluginConfigs": {
    "self-compact@mohammadmd-plugins": {
      "options": { "suggest_at": 75 }
    }
  }
}
```

## Limits

- If compaction is switched off with `DISABLE_COMPACT`, it is off for this plugin too.
- On Team and Enterprise accounts, Claude Code's built-in guard can keep an installed mod from hearing some events. Claude is then told how full the context is only when you send a prompt, not during a long turn.
- A summary is still a summary. Ask Claude to write long notes to a file and name the file in the plan.

## Works well with

[usage-bar](../usage-bar), which shows how full the context is, and [progress-bar](../progress-bar), which shows how far along a long task is.

## Development

```bash
claude plugin validate .
claude plugin test .          # the plan, compacting, resuming, interruptions, refusals, suggestions
claude --plugin-dir .         # try it locally; edits hot-reload
```

- `hooks/register.ts` holds the hooks. `tool.run` takes the plan and ends the turn, `turn.complete` compacts, `session.compact` lends the plan to a compaction that got there first, `prompt.submit` and `classic.PostToolBatch` tell Claude how full the context is, and `prompt.compose` adds the instruction.
- `hooks/plan.ts` holds the pure logic: reading a plan and every text Claude or the summarizer reads.

## License

MIT
