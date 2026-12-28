#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { cleanUpEarlierRuns, openTarget, runCheck } from './check.js'
import { COUNT_URL, countChoice, EXPLANATION, sendCount, setCounting } from './count.js'
import { messageOf, Refused } from './errors.js'
import { exitCode, formatJson, formatText, LIMITS } from './report.js'
import { resolveTarget } from './target.js'

const HELP = `rowpeek: can one user of your Supabase app reach another user's data?

  rowpeek                 check your local Supabase (supabase start)
  rowpeek cleanup         remove what an interrupted check left behind
  rowpeek mcp             run as an MCP server for a coding agent
  rowpeek count on|off    let us count this project (off unless you turn it on)

Options
  --public <tables>     comma-separated tables that everyone is meant to read
  --json                print the report as JSON

It checks a Supabase running on this computer. Settings come from environment variables, all optional:
  SUPABASE_URL, SUPABASE_DB_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY

Exit code: 0 no leak found, 1 leak found, 2 not run or failed, 3 cleanup not confirmed.

${LIMITS}`

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'project-ref': { type: 'string' }, public: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  })
  const command = positionals[0] ?? 'check'
  if (values.help || command === 'help') {
    console.log(HELP)
    return 0
  }
  if (command === 'mcp') {
    const { serve } = await import('./mcp.js')
    await serve()
    return new Promise(() => {})
  }
  if (command === 'count') {
    if (positionals[1] !== 'on' && positionals[1] !== 'off') {
      console.log(`Counting is ${countChoice() ? 'on' : 'off'}. ${EXPLANATION}`)
      return 0
    }
    setCounting(positionals[1] === 'on')
    console.log(`Counting is ${positionals[1]}. ${EXPLANATION}`)
    return 0
  }
  if (command !== 'check' && command !== 'cleanup') {
    console.error(`Unknown command "${command}".\n\n${HELP}`)
    return 2
  }
  const target = resolveTarget(process.env, values['project-ref'])
  if (command === 'cleanup') {
    const db = await openTarget(target)
    try {
      const r = await cleanUpEarlierRuns(db, target)
      console.log(r.verified ? (r.runs ? 'Cleaned up and confirmed.' : 'Nothing to clean up.') : `Not finished:\n${r.problems.join('\n')}`)
      return r.verified ? 0 : 3
    } finally {
      await db.close()
    }
  }
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      console.error('Stopping. Removing what the check created first…')
      stop.abort(new Error('Stopped before finishing.'))
    })
  const report = await runCheck(target, {
    publicRead: values.public?.split(',').map((s) => s.trim()).filter(Boolean),
    signal: stop.signal,
    onProgress: (m) => console.error(m),
  })
  console.log(values.json ? formatJson(report) : formatText(report))
  // Asked once, and only of a person at a terminal. The answer defaults to no.
  if (COUNT_URL && countChoice() === undefined && process.stdin.isTTY && process.stderr.isTTY && !values.json) {
    const ask = createInterface({ input: process.stdin, output: process.stderr })
    const answer = await ask.question(`\n${EXPLANATION}\nCount this project? [y/N] `).catch(() => '')
    ask.close()
    setCounting(/^y(es)?$/i.test(answer.trim()))
  }
  await sendCount(report)
  return exitCode(report)
}

main().then(
  (code) => (process.exitCode = code),
  (e) => {
    console.error(`${e instanceof Refused ? 'Refused: ' : 'Could not check: '}${messageOf(e)}`)
    process.exitCode = 2
  },
)
