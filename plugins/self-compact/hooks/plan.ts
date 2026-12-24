export type Options = {
  suggest_at: number
  resume: boolean
}

export const DEFAULTS: Options = { suggest_at: 60, resume: true }

/** What Claude hands over with the call: the compaction is written around it. */
export type Plan = {
  done: string[]
  remaining: string[]
  keep: string[]
  drop: string[]
  /** The first thing to do afterwards; absent when the person speaks next. */
  nextStep?: string
}

/** Below this, compacting frees too little to be worth it, unless the person asked. It also stops a compact-resume-compact loop. */
export const MIN_PERCENT = 25
/** After the first suggestion, another each time the context has grown by this much. */
export const SUGGEST_EVERY = 10

export function readOptions(raw: Partial<Record<keyof Options, unknown>> | undefined): Options {
  const o = { ...DEFAULTS }
  if (!raw) return o
  if (typeof raw.suggest_at === 'number' && Number.isFinite(raw.suggest_at)) {
    o.suggest_at = Math.min(95, Math.max(0, Math.round(raw.suggest_at)))
  }
  if (typeof raw.resume === 'boolean') o.resume = raw.resume
  return o
}

/** A list as the model may send it: an array, or one string with a line per item. */
export function toList(value: unknown): string[] {
  const items = typeof value === 'string' ? value.split('\n') : Array.isArray(value) ? value : []
  return items
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.replace(/^\s*[-*]\s+/, '').trim())
    .filter(item => item !== '')
}

/** The plan in a call's arguments, or undefined when it says neither what is done nor what remains. */
export function toPlan(input: Record<string, unknown>): Plan | undefined {
  const plan: Plan = {
    done: toList(input.done),
    remaining: toList(input.remaining),
    keep: toList(input.keep),
    drop: toList(input.drop),
  }
  if (plan.done.length === 0 && plan.remaining.length === 0) return undefined
  if (typeof input.next_step === 'string' && input.next_step.trim() !== '') plan.nextStep = input.next_step.trim()
  return plan
}

function section(title: string, items: string[]): string[] {
  return items.length === 0 ? [] : [`${title}\n${items.map(item => `- ${item}`).join('\n')}`]
}

/** What the summarizer is told. */
export function summaryInstructions(plan: Plan): string {
  return [
    'Write the summary around the plan below, which the assistant wrote just before this compaction.',
    ...section('DONE. State each outcome in a line; leave out how it was reached, unless remaining work depends on it:', plan.done),
    ...section('REMAINING. Keep every detail this work needs (file paths, names, commands, decisions and their reasons, errors not yet fixed):', plan.remaining),
    ...section('KEEP word for word:', plan.keep),
    ...section('NO LONGER NEEDED. Leave out:', plan.drop),
    ...(plan.nextStep ? [`NEXT STEP: ${plan.nextStep}`] : []),
    "Always keep the user's requests, constraints and corrections that still apply, even where the plan omits them. Where the conversation contradicts the plan, or the user said something after it, follow the conversation.",
  ].join('\n\n')
}

/** The plan as Claude reads it back afterwards, so nothing in it depends on the summary. */
export function planText(plan: Plan): string {
  return [
    'The plan you wrote just before this conversation was compacted:',
    ...section('Done:', plan.done),
    ...section('Remaining:', plan.remaining),
    ...section('Keep:', plan.keep),
  ].join('\n\n')
}

export function resumeText(plan: Plan): string {
  return [
    'The compaction you asked for is finished. Carry on with the same task; this message adds no new request and no new permission.',
    planText(plan),
    `Next step: ${plan.nextStep}`,
  ].join('\n\n')
}

export function failedText(plan: Plan, why: string): string {
  return [
    `The compaction you asked for did not happen (${why}). The conversation is unchanged. Do not try again unless the person asks.`,
    `Carry on with the same task. Next step: ${plan.nextStep}`,
  ].join('\n\n')
}

export function formatTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

/** The step a percentage has reached (60, 70, 80...), or 0 below the first. */
export function suggestionLevel(percent: number, suggestAt: number): number {
  if (suggestAt === 0 || percent < suggestAt) return 0
  return suggestAt + Math.floor((percent - suggestAt) / SUGGEST_EVERY) * SUGGEST_EVERY
}

export function suggestion(tool: string, tokens: number, limit: number, percent: number): string {
  return `Context check: ${formatTokens(tokens)} tokens in use, ${percent}% of the ${formatTokens(limit)} at which this conversation has to be compacted. If you are at a natural break (a step finished and verified, a long exploration whose conclusions you have), call \`${tool}\` now. If you are in the middle of something, finish that first. Do not cut work short or mention this to the person.`
}

export function instructions(tool: string, isSuggesting: boolean): string {
  return [
    '# Compacting your own context',
    '',
    `You can compact this conversation yourself with \`${tool}\`: it is replaced by a summary written around the plan you pass, and you then carry on. You know what is finished and what is still needed, so this keeps more of what matters than automatic compaction, which runs wherever the limit happens to fall.`,
    '',
    '- When the person asks for it, in any words ("compact", "free up context", "compact once the tests pass, but keep the API notes"), do it at the point they name and put what they want kept or dropped in the plan. Set `user_asked`.',
    isSuggesting
      ? '- Otherwise use your judgment: call it at a natural break when much of the context is no longer needed and real work remains. You are told when the context is filling up. Never in the middle of an edit or an investigation, and not when the task is nearly finished.'
      : '- Otherwise do not call it: the person chose to have it only on request.',
    '- The call ends your turn, so make it the last thing you do, on its own. Save anything long that you still need to a file first and name the file in the plan.',
  ].join('\n')
}
