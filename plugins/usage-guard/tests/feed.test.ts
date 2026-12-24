import { expect, test } from 'claude-code/testing'
import type { On, SessionRateLimit } from 'claude-code'

const LIMITS: SessionRateLimit[] = [{ kind: 'five_hour', percentUsed: 96, resetsAt: '2026-12-24T22:00:00Z' }]
const measure = (rateLimits: SessionRateLimit[]) => ({
  context: { window: 200_000 },
  rateLimits,
  changed: ['rateLimits' as const],
})

function host(on: On, missing: string[] = []) {
  const runs: { argv: readonly string[]; init?: { stdin?: string; env?: Record<string, string> } }[] = []
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data' } }) as never)
  on('process.run', (_$, e) => {
    const call = e as never as (typeof runs)[number]
    runs.push(call)
    if (missing.includes(call.argv[0] ?? '')) return { deny: 'not found' } as never
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  return runs
}

test('hands the limits to the script', async ($, on) => {
  const runs = host(on)
  await $.session.measure(measure(LIMITS))
  expect(runs).toHaveLength(1)
  expect(runs[0]?.argv[0]).toBe('sh')
  expect(runs[0]?.argv[1]).toMatch(/scripts\/run\.sh$/)
  expect(runs[0]?.argv[2]).toBe('measure')
  expect(JSON.stringify(runs[0])).toContain('/data')
  expect(JSON.stringify(runs[0])).toContain('five_hour')
})

test('runs nothing off a subscription', async ($, on) => {
  const runs = host(on)
  await $.session.measure(measure([]))
  expect(runs).toEqual([])
})

test('falls back to python where there is no sh', async ($, on) => {
  const runs = host(on, ['sh'])
  await $.session.measure(measure(LIMITS))
  expect(runs.map(r => r.argv[0])).toEqual(['sh', 'python'])
})
