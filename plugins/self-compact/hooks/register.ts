import type { EngineInterface, Register } from 'claude-code'

import {
  failedText,
  formatTokens,
  instructions,
  MIN_PERCENT,
  planText,
  readOptions,
  resumeText,
  suggestion,
  suggestionLevel,
  summaryInstructions,
  toPlan,
} from './plan'
import type { Options, Plan } from './plan'

const NAME = 'compact'
const TOOL = `mcp__self-compact__${NAME}`

const list = (description: string) => ({ type: 'array', items: { type: 'string' }, description })

const SPEC = {
  name: NAME,
  description:
    'Compacts this conversation now: replaces it with a summary written around the plan you give, then lets you carry on with next_step. Ends your turn. Be specific: the plan is handed back to you word for word afterwards, and everything outside it survives only as a summary.',
  inputSchema: {
    type: 'object',
    properties: {
      done: list('What is finished, one outcome per item, e.g. "Auth moved to src/auth/session.ts, tests pass".'),
      remaining: list('What is still to do, one item each, with the paths, names and decisions it needs.'),
      keep: list('Facts to keep word for word: constraints the person gave, exact commands, ids, error messages, file paths.'),
      drop: list('What is no longer needed, e.g. "The log output from the flaky-test hunt".'),
      next_step: {
        type: 'string',
        description: 'The first thing you will do afterwards. You are started again with it. Leave it out when the person should speak next.',
      },
      user_asked: { type: 'boolean', description: 'True when the person asked for this compaction.' },
    },
    required: ['done', 'remaining'],
  },
}

/** Prompts nobody typed: they start a turn, but leave the plan as it was. */
const AUTOMATIC = ['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message']
const RETRY_MS = 1_000

type Job = {
  plan: Plan
  /** The person sent something after the plan was made: do not start work on top of it. */
  isOvertaken: boolean
  isRetried: boolean
}

// The compaction the last tool call asked for, until the turn is over.
let pending: Job | null = null
// The one whose summary is being written now.
let running: Job | null = null
// A plan whose conversation was compacted with no turn started after it: it goes along with the next prompt.
let carried: Plan | null = null
// The fill Claude was last told about, so each step is said once.
let toldLevel = 0
// Where automatic compaction runs, for the window it was read for.
let limitFor: { window: number; limit: number } | null = null

function reset() {
  pending = null
  carried = null
  toldLevel = 0
  limitFor = null
}

async function declareTool($: EngineInterface) {
  try {
    await $.tool.register({ ...SPEC, isDeferred: false })
  } catch {
    // The session is not bound yet; session.start tries again.
  }
}

/** How full the context is against the point of automatic compaction; undefined before the first response. */
async function readFill($: EngineInterface) {
  const { context } = await $.session.usage()
  if (context.tokens === undefined) return undefined
  if (limitFor?.window !== context.window) {
    const { breakdown } = (await $.session.usage({ breakdown: 'summary' })).context
    limitFor = { window: context.window, limit: breakdown?.autoCompactThreshold ?? breakdown?.rawMaxTokens ?? context.window }
  }
  const limit = limitFor?.limit || context.window
  return { tokens: context.tokens, limit, percent: Math.round((context.tokens / limit) * 100) }
}

/** The line that tells Claude its context is filling up, once per step; undefined when there is nothing new to say. */
async function suggest($: EngineInterface, o: Options): Promise<string | undefined> {
  if (o.suggest_at === 0 || pending !== null) return undefined
  try {
    const fill = await readFill($)
    if (fill === undefined) return undefined
    const level = suggestionLevel(fill.percent, o.suggest_at)
    const isNew = level > toldLevel
    toldLevel = level
    return isNew ? suggestion(TOOL, fill.tokens, fill.limit, fill.percent) : undefined
  } catch {
    // Not worth failing a prompt or a tool call over.
    return undefined
  }
}

async function start($: EngineInterface, text: string) {
  try {
    await $.prompt.submit({ text })
  } catch {
    // The session is going away.
  }
}

async function compact($: EngineInterface, o: Options, job: Job) {
  const { plan } = job
  running = job
  let why: string
  try {
    const done = await $.session.compact({ instructions: summaryInstructions(plan) })
    if (done.skip === undefined) {
      toldLevel = 0
      const sizes =
        done.tokensBefore !== undefined && done.tokensAfter !== undefined
          ? ` (${formatTokens(done.tokensBefore)} → ${formatTokens(done.tokensAfter)} tokens)`
          : ''
      $.ui.log(`Claude compacted the conversation${sizes}`)
      // job.isOvertaken is read now: the person may have typed while it ran.
      if (plan.nextStep && o.resume && !job.isOvertaken) void start($, resumeText(plan))
      else carried = plan
      return
    }
    why = done.skip
  } catch (error) {
    why = error instanceof Error ? error.message : String(error)
    if (why.includes('a turn is running')) {
      // Either this turn is still winding down, so try once more in a moment, or
      // something queued got in first, and the end of that turn tries again.
      pending ??= job
      if (!job.isRetried) {
        job.isRetried = true
        $.clock.after(RETRY_MS, () => compactPending($, o))
      }
      return
    }
  } finally {
    running = null
  }
  $.ui.log(`the conversation was not compacted: ${why}`)
  if (plan.nextStep && o.resume && !job.isOvertaken) void start($, failedText(plan, why))
}

async function compactPending($: EngineInterface, o: Options) {
  if (pending === null) return
  const job = pending
  pending = null
  await compact($, o, job)
}

export const register: Register = (on, options) => {
  const o = readOptions(options as Parameters<typeof readOptions>[0])

  on('session.start', async ($, e, next) => {
    await declareTool($)
    return next(e)
  })

  // /clear and /resume swap the conversation with no session.start: a plan for the old one must not reach the new one.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.source === 'clear' || e.source === 'resume') {
      reset()
      await declareTool($)
    }
    return result
  })

  on('tool.check', { tool: TOOL }, () => ({ decision: 'allow' as const }))

  // tool.run rather than tool.call: only its answer can end the turn, and a conversation compacts between turns.
  on('tool.run', { tool: TOOL }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'Only the main conversation can compact itself. Finish your task and report back.' }
    const input = e as unknown as Record<string, unknown>
    const plan = toPlan(input)
    if (plan === undefined) return { deny: 'Say what is done and what remains: the summary is written around them.' }
    if (input.user_asked !== true) {
      if (o.suggest_at === 0) return { deny: 'The person chose to have the conversation compacted only when they ask. Carry on.' }
      const fill = await readFill($).catch(() => undefined)
      if (fill !== undefined && fill.percent < MIN_PERCENT) {
        return { deny: `The context is only ${fill.percent}% full, so compacting would lose detail for little gain. Carry on.` }
      }
    }
    pending = { plan, isOvertaken: false, isRetried: false }
    return { result: 'The conversation is compacted as soon as this turn ends, which is now.', isEnd: true }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    // Esc means stop, and after an error the plan may describe work that never happened.
    if (e.reason === 'answer') await compactPending($, o)
    else pending = null
    return result
  })

  // /compact or automatic compaction got there first: let it use the plan rather than compact twice.
  on('session.compact', { trigger: ['manual', 'auto'] }, async (_$, e, next) => {
    if (e.agentId !== undefined || pending === null) return next(e)
    const { plan } = pending
    const added = summaryInstructions(plan)
    const result = await next({ ...e, instructions: e.instructions ? `${e.instructions}\n\n${added}` : added })
    if (result.skip === undefined) {
      pending = null
      carried = plan
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    if (!AUTOMATIC.includes(e.origin.kind)) {
      if (pending !== null) pending.isOvertaken = true
      if (running !== null) running.isOvertaken = true
    }
    const extra: string[] = []
    if (carried !== null) {
      extra.push(planText(carried))
      carried = null
    }
    const line = await suggest($, o)
    if (line !== undefined) extra.push(line)
    return next(extra.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...extra] })
  })

  // A long turn fills the context with no prompt in between, so say it after a batch of tool calls too.
  on('classic.PostToolBatch', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id !== undefined) return result
    const line = await suggest($, o)
    return line === undefined ? result : { ...result, additionalContext: [...(result.additionalContext ?? []), line] }
  })

  on('prompt.compose', async (_$, e, next) => {
    const composed = await next(e)
    const section = { id: 'self-compact:when', text: instructions(TOOL, o.suggest_at > 0), scope: 'session' as const }
    return { ...composed, sections: [...composed.sections, section] }
  })
}
