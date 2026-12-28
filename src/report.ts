import type { Leak, Report, TableResult } from './check.js'
import { redact } from './errors.js'

const ACTION: Record<Leak['action'], string> = {
  read: 'read the owner’s row',
  change: 'change the owner’s row',
  delete: 'delete the owner’s row',
  create: 'create a row in the owner’s name',
  take: 'take over the owner’s row',
  plant: 'move their own row into the owner’s account',
  attach: 'add their own row under something private of the owner’s (for example, join their team)',
}

export const LIMITS =
  'This check covers tables and views served by the project’s API. It does not cover file storage, edge functions, database functions (RPC) or the app’s own server code, and it cannot say that an app is secure.'

const leakLine = (l: Leak) => `${l.who} can ${ACTION[l.action]}${l.when ? ` (when ${l.when})` : ''}${l.after ? `, after ${l.after}` : ''}${l.detail ? ` [${l.detail}]` : ''}`

function block(t: TableResult): string[] {
  const out = [`  ${t.table}${t.owner ? `  (${t.owner})` : ''}`]
  for (const l of t.leaks) out.push(`    - ${leakLine(l)}`)
  for (const n of t.notTested) out.push(`    - not tested: ${n}`)
  for (const n of t.notes) out.push(`    note: ${n}`)
  if (t.fix) out.push('    Suggested fix (read it before running it):', ...t.fix.split('\n').map((l) => `      ${l}`))
  return out
}

export function exitCode(report: Report): number {
  if (report.totals.leaking) return 1
  return report.cleanup.verified ? 0 : 3
}

export function formatText(report: Report): string {
  const { totals, tables, cleanup } = report
  const out = [`Privacy check of ${report.target.kind} project ${report.target.id}`, `${totals.leaking} leaking, ${totals.protected} protected, ${totals.notTested} not tested`]
  if (!tables.length) out.push('', 'The API serves no tables, so nothing was tested.')
  for (const [title, verdict] of [['LEAKING', 'leaking'], ['NOT TESTED', 'not tested'], ['PROTECTED (in the actions tried)', 'protected']] as const) {
    const list = tables.filter((t) => t.verdict === verdict)
    if (!list.length) continue
    out.push('', title)
    for (const t of list) out.push(...block(t))
  }
  out.push('', cleanup.verified ? 'Cleanup: everything the check created was removed and confirmed.' : `CLEANUP NOT CONFIRMED:\n${cleanup.problems.map((p) => `  - ${p}`).join('\n')}\nRun: rowpeek cleanup`, '', LIMITS)
  return redact(out.join('\n'))
}

export const formatJson = (report: Report) => redact(JSON.stringify({ ...report, limits: LIMITS }, null, 2))
