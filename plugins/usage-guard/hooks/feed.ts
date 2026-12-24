import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

/**
 * Hands the limits Claude Code reads with each response to usage_guard.py, the
 * engine behind the command hooks. Command hooks aren't given the limits, and a
 * status line, which is, runs only in the terminal; this runs on every surface.
 */
async function record($: EngineInterface, rateLimits: readonly SessionRateLimit[]) {
  let env: Record<string, string> = {}
  try {
    env = await $.process.hookEnv()
  } catch {
    // An older Claude Code: the script finds the plugin's data folder itself.
  }
  const scripts = `${$.plugin.root}/scripts`
  const stdin = JSON.stringify({ rateLimits })
  // Windows may have no `sh` on PATH; its Python is `python`.
  for (const argv of [['sh', `${scripts}/run.sh`], ['python', `${scripts}/usage_guard.py`]]) {
    try {
      const { exitCode } = await $.process.run([...argv, 'measure'], { env, stdin, timeoutMs: 10_000 })
      if (exitCode === 0) return
    } catch {
      // Not there; try the next.
    }
  }
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    if (e.rateLimits.length > 0) await record($, e.rateLimits)
    return next(e)
  })
}
