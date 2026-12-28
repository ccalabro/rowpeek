import { q, qrel, type Catalog, type Relation } from './catalog.js'
import type { Leak } from './check.js'
import type { Ownership } from './ownership.js'

const COMMANDS = { read: 'select', change: 'update', take: 'update', plant: 'update', delete: 'delete', create: 'insert', attach: 'insert' } as const
const CODE = { select: 'r', insert: 'a', update: 'w', delete: 'd' } as const

const who = (kind: 'id' | 'email', text: boolean) => (kind === 'email' ? `(select auth.jwt() ->> 'email')` : text ? `(select auth.uid())::text` : `(select auth.uid())`)

/** A condition that is true only for the user the row belongs to. */
function ownsRow(rel: Relation, own: Ownership, all: Map<string, Ownership>, alias = qrel(rel), depth = 0): string {
  if (own.how === 'direct') {
    const c = rel.columns.find((x) => x.name === own.column.name)!
    return `${alias}.${q(c.name)} = ${who(own.column.kind, c.base !== 'uuid')}`
  }
  const t = `t${depth + 1}`
  const pairs = own.fk.columns.map((c, i) => (own.how === 'parent' ? `${t}.${q(own.fk.refColumns[i]!)} = ${alias}.${q(c)}` : `${t}.${q(c)} = ${alias}.${q(own.fk.refColumns[i]!)}`))
  const next = own.how === 'parent' ? own.parent : own.via
  return `exists (select 1 from ${qrel(next)} ${t} where ${pairs.join(' and ')} and ${ownsRow(next, all.get(next.id)!, all, t, depth + 1)})`
}

/** Takes away the user's own way in, and leaves the rule that trusts it alone. */
function closeSteps(leaks: Leak[], catalog: Catalog): string[] {
  const out: string[] = []
  const wanted = new Map<string, Set<string>>()
  for (const v of leaks.flatMap((l) => l.via ?? [])) wanted.set(v.table, (wanted.get(v.table) ?? new Set()).add(v.column ?? ''))
  for (const [id, columns] of wanted) {
    const rel = catalog.relations.get(id)!
    const t = qrel(rel)
    const list = (kind: 'insert' | 'update') => rel.columns.filter((c) => c[kind].authenticated && !c.generated && !columns.has(c.name)).map((c) => q(c.name)).join(', ')
    const names = [...columns].filter(Boolean).join(', ')
    out.push(`-- Users can ${names ? `set ${names} in` : 'add themselves to'} ${id} themselves. Let your server do that instead.`)
    if (columns.has('')) out.push(`revoke insert on ${t} from anon, authenticated;`)
    if (names) {
      out.push(`revoke insert, update on ${t} from anon, authenticated;`)
      if (list('insert') && !columns.has('')) out.push(`grant insert (${list('insert')}) on ${t} to authenticated;`)
      if (list('update')) out.push(`grant update (${list('update')}) on ${t} to authenticated;`)
    }
  }
  return out
}

/** SQL that closes the leaks found. It is a starting point to read, not something the tool runs. */
export function suggestFix(rel: Relation, own: Ownership, found: Leak[], all: Map<string, Ownership>, catalog: Catalog): string {
  const steps = closeSteps(found, catalog)
  const leaks = found.filter((l) => !l.via)
  if (!leaks.length) return steps.join('\n')
  const table = qrel(rel)
  const lines: string[] = []
  // With no row level security in force, every command is open, including ones the test could not reach.
  const commands = rel.rls ? (['select', 'insert', 'update', 'delete'] as const).filter((c) => leaks.some((l) => COMMANDS[l.action] === c)) : (['select', 'insert', 'update', 'delete'] as const)
  if (!rel.rls) lines.push(`alter table ${table} enable row level security;`)
  const dropped = rel.policies.filter((p) => p.permissive && (p.command === '*' || commands.some((c) => CODE[c] === p.command)))
  // A policy for all commands also covers the ones that were fine, so those need a new rule too.
  const wide = dropped.some((p) => p.command === '*')
  const recreate = wide ? (['select', 'insert', 'update', 'delete'] as const) : commands
  for (const p of dropped) lines.push(`drop policy ${q(p.name)} on ${table};`)
  const rule = ownsRow(rel, own, all)
  let newRule = rule
  // A new row may only point at things its writer can already see. Row level security applies inside "exists".
  if (leaks.some((l) => l.action === 'attach') && own.how === 'direct') {
    const owners = new Set(own.all.map((c) => c.name))
    const seen = rel.foreignKeys
      .filter((f) => !f.columns.some((c) => owners.has(c)) && f.ref !== rel.id && all.has(f.ref))
      .map((f) => {
        const [schema, name] = [f.ref.slice(0, f.ref.indexOf('.')), f.ref.slice(f.ref.indexOf('.') + 1)]
        const pairs = f.columns.map((c, i) => `p.${q(f.refColumns[i]!)} = ${table}.${q(c)}`).join(' and ')
        const nullable = f.columns.map((c) => `${table}.${q(c)} is null`).join(' or ')
        return `(${nullable} or exists (select 1 from ${qrel({ schema, name })} p where ${pairs}))`
      })
    if (seen.length) {
      lines.push('-- New rows may only point at things the writer can already see. If people join by invitation, add that rule here.')
      newRule = [rule, ...seen].join(' and ')
    }
  }
  for (const c of recreate) {
    const policy = q(`Owner can ${c}`)
    const using = c === 'insert' ? '' : `\n  using (${rule})`
    const check = c === 'insert' || c === 'update' ? `\n  with check (${newRule})` : ''
    lines.push(`drop policy if exists ${policy} on ${table};`, `create policy ${policy} on ${table} for ${c} to authenticated${using}${check};`)
  }
  return [...lines, ...steps].join('\n')
}

export const suggestViewFix = (rel: Relation) => `alter view ${qrel(rel)} set (security_invoker = on);`
