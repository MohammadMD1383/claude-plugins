import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { DEFAULTS, formatTokens, readOptions, suggestionLevel, summaryInstructions, toList, toPlan } from '../hooks/plan'

const TOOL = 'mcp__self-compact__compact'
const PLAN = {
  done: ['Parser moved to src/parse.ts, tests pass'],
  remaining: ['Port the printer in src/print.ts'],
  keep: ['Never touch src/legacy'],
  drop: ['The flaky-test logs'],
  next_step: 'Open src/print.ts',
}

// What a compaction leaves; Claude Code refuses an empty conversation.
const SUMMARY = [{ role: 'user' as const, text: 'summary', toolUses: [] }]

type World = {
  tokens: number | undefined
  compact: () => { messages: typeof SUMMARY; tokensBefore?: number; tokensAfter?: number } | { skip: string } | { deny: string }
}

/** Claude Code's side: what the mod asked for, and answers the test can change. */
function world(on: On) {
  const w: World = { tokens: 100_000, compact: () => ({ messages: SUMMARY, tokensBefore: 142_000, tokensAfter: 18_000 }) }
  const seen = { compactions: [] as string[], prompts: [] as string[], contexts: [] as (readonly string[])[], logs: [] as string[], tools: [] as string[] }
  const clock = mock.clock(on)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('classic.SessionStart', () => ({}))
  on('classic.PostToolBatch', () => ({}))
  on('tool.register', (_$, e) => {
    seen.tools.push(e.name)
    return { value: { tool: TOOL } }
  })
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: w.tokens, window: 200_000, breakdown: { autoCompactThreshold: 160_000, rawMaxTokens: 200_000 } },
      rateLimits: [],
      cost: {},
    } as never,
  }))
  on('session.compact', (_$, e) => {
    seen.compactions.push(e.instructions ?? '')
    return w.compact() as never
  })
  on('turn.complete', () => ({ text: '' }))
  on('ui.log', (_$, e) => {
    seen.logs.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    seen.prompts.push(e.text)
    seen.contexts.push(e.context ?? [])
    return { text: e.text }
  })
  return { w, seen, clock }
}

const call = ($: Engine, input: object = PLAN) => $.tool.run({ tool: TOOL, ...input } as never)
const end = ($: Engine, reason: 'answer' | 'aborted' | 'error' = 'answer', agentId?: string) =>
  $.turn.complete({ turnId: 't', reason, answer: '', durationMs: 0, isAborted: reason === 'aborted', ...(agentId ? { agentId } : {}) } as never)
const type = ($: Engine, text: string, kind = 'composer') => $.prompt.submit({ text, wait: false, origin: { kind } } as never)
const batch = ($: Engine, agent_id?: string) =>
  $.classic.PostToolBatch({ tool_calls: [], ...(agent_id ? { agent_id } : {}) } as never) as Promise<{ additionalContext?: string[] }>

describe('plan', () => {
  test('lists are read as an array or as lines', () => {
    expect(toList(['a', ' b ', '', 3])).toEqual(['a', 'b'])
    expect(toList('- a\n* b\n\nc')).toEqual(['a', 'b', 'c'])
    expect(toList(undefined)).toEqual([])
  })

  test('a plan needs something done or remaining', () => {
    expect(toPlan({ done: [], remaining: [], keep: ['x'] })).toBeUndefined()
    expect(toPlan({ done: ['x'], remaining: [], next_step: ' ' })?.nextStep).toBeUndefined()
  })

  test('the summarizer gets every part, and no empty heading', () => {
    const text = summaryInstructions(toPlan(PLAN)!)
    for (const part of [...PLAN.done, ...PLAN.remaining, ...PLAN.keep, ...PLAN.drop, PLAN.next_step]) expect(text).toContain(part)
    expect(summaryInstructions(toPlan({ done: ['x'], remaining: [] })!)).not.toContain('REMAINING')
  })

  test('options are clamped and default', () => {
    expect(readOptions(undefined)).toEqual(DEFAULTS)
    expect(readOptions({ suggest_at: 400, resume: 'no' })).toEqual({ suggest_at: 95, resume: true })
  })

  test('levels step up by ten', () => {
    expect([59, 60, 69, 70, 91].map(p => suggestionLevel(p, 60))).toEqual([0, 60, 60, 70, 90])
    expect(suggestionLevel(99, 0)).toBe(0)
  })

  test('token counts are short', () => {
    expect([900, 142_300, 1_200_000].map(formatTokens)).toEqual(['900', '142k', '1.2M'])
  })
})

describe('compacting', () => {
  test('the call ends the turn, then the conversation is compacted around the plan and work resumes', async ($, on) => {
    const { seen } = world(on)
    const answer = await call($)
    expect(answer.isEnd).toBe(true)
    expect(seen.compactions).toHaveLength(0)

    await end($)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.compactions[0]).toContain('Port the printer in src/print.ts')
    expect(seen.logs[0]).toContain('142k → 18k')
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toContain('Never touch src/legacy')
    expect(seen.prompts[0]).toContain('Next step: Open src/print.ts')

    // Once: the resumed turn ends without another compaction.
    await end($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('with no next step it waits, and the plan goes along with the next prompt only', async ($, on) => {
    const { seen } = world(on)
    await call($, { ...PLAN, next_step: undefined })
    await end($)
    expect(seen.prompts).toHaveLength(0)
    await type($, 'go on')
    await type($, 'and then')
    expect(seen.contexts[0]!.join('\n')).toContain('Never touch src/legacy')
    expect(seen.contexts[1]!.join('\n')).not.toContain('Never touch src/legacy')
  })

  test('resume off waits for the person', { options: { resume: false } }, async ($, on) => {
    const { seen } = world(on)
    await call($)
    await end($)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.prompts).toHaveLength(0)
  })

  test('an interrupted or failed turn drops the plan', async ($, on) => {
    const { seen } = world(on)
    await call($)
    await end($, 'aborted')
    await end($)
    await call($)
    await end($, 'error')
    await end($)
    expect(seen.compactions).toHaveLength(0)
  })

  test("a subagent's turn end does not trigger it", async ($, on) => {
    const { seen } = world(on)
    await call($)
    await end($, 'answer', 'a1')
    expect(seen.compactions).toHaveLength(0)
    await end($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('a message typed meanwhile stops it from resuming the old plan', async ($, on) => {
    const { seen } = world(on)
    await call($)
    await type($, 'actually, stop there')
    await end($)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.prompts).toEqual(['actually, stop there'])
  })

  test('a background notification does not', async ($, on) => {
    const { seen } = world(on)
    await call($)
    await type($, 'task done', 'task-notification')
    await end($)
    expect(seen.prompts).toHaveLength(2)
  })

  test('when compaction is refused, the work still carries on', async ($, on) => {
    const { w, seen } = world(on)
    w.compact = () => ({ skip: 'a hook said no' })
    await call($)
    await end($)
    expect(seen.logs[0]).toContain('a hook said no')
    expect(seen.prompts[0]).toContain('did not happen')
    expect(seen.prompts[0]).toContain('Open src/print.ts')
  })

  test('a turn that got in first only delays it', async ($, on) => {
    const { w, seen, clock } = world(on)
    const succeed = w.compact
    w.compact = () => ({ deny: 'a turn is running' })
    await call($)
    await end($)
    expect(seen.prompts).toHaveLength(0)
    w.compact = succeed
    await clock.advance(1_000)
    expect(seen.compactions).toHaveLength(2)
    expect(seen.prompts[0]).toContain('Open src/print.ts')
    await end($)
    expect(seen.compactions).toHaveLength(2)
  })

  test('/compact that runs first uses the plan, and nothing is compacted twice', async ($, on) => {
    const { seen } = world(on)
    await call($)
    await $.session.compact({ trigger: 'manual', instructions: 'keep the API notes', messages: SUMMARY } as never)
    expect(seen.compactions[0]).toContain('keep the API notes')
    expect(seen.compactions[0]).toContain('Never touch src/legacy')
    await end($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('/clear forgets the plan and registers the tool again', async ($, on) => {
    const { seen } = world(on)
    await call($)
    await $.classic.SessionStart({ source: 'clear' } as never)
    await end($)
    expect(seen.compactions).toHaveLength(0)
    expect(seen.tools).toEqual(['compact'])
  })
})

describe('when it is allowed', () => {
  test('not on a nearly empty context, unless the person asked', async ($, on) => {
    const { w } = world(on)
    w.tokens = 16_000
    expect((await call($)).deny).toContain('10% full')
    expect((await call($, { ...PLAN, user_asked: true })).isEnd).toBe(true)
  })

  test('not without a plan, and not from a subagent', async ($, on) => {
    world(on)
    expect((await call($, { done: [], remaining: [] })).deny).toBeDefined()
    expect((await call($, { ...PLAN, agentId: 'a1' })).deny).toContain('main conversation')
  })

  test('only on request when suggestions are off', { options: { suggest_at: 0 } }, async ($, on) => {
    const { w } = world(on)
    w.tokens = 150_000
    expect((await call($)).deny).toContain('only when they ask')
    expect((await call($, { ...PLAN, user_asked: true })).isEnd).toBe(true)
    expect((await batch($)).additionalContext).toBeUndefined()
  })
})

describe('suggestions', () => {
  test('Claude is told once per step, against the automatic compaction point', async ($, on) => {
    const { w } = world(on)
    w.tokens = 80_000
    expect((await batch($)).additionalContext).toBeUndefined()
    w.tokens = 100_000
    expect((await batch($)).additionalContext?.[0]).toContain('63% of the 160k')
    expect((await batch($)).additionalContext).toBeUndefined()
    w.tokens = 115_000
    expect((await batch($, 'a1')).additionalContext).toBeUndefined()
    expect((await batch($)).additionalContext).toHaveLength(1)
  })

  test('a prompt carries it too', async ($, on) => {
    const { seen } = world(on)
    await type($, 'hello')
    expect(seen.contexts[0]).toHaveLength(1)
  })
})
