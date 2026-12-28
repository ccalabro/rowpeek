import { q, SYSTEM_SCHEMAS } from './catalog.js'
import { DbError, type Db } from './db.js'
import { messageOf } from './errors.js'
import type { Journal } from './journal.js'

export interface CleanupResult {
  verified: boolean
  /** What is still there, or what could not be confirmed. */
  problems: string[]
  /** Worth knowing, but nothing of ours is left. */
  warnings?: string[]
}

const HASH_LIMIT = 200_000
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`
const print = (rel: string) =>
  `(select count(*)::text || ':' || case when count(*) <= ${HASH_LIMIT} then coalesce(sum(hashtextextended(x::text, 0)), 0)::text else 'large' end from ${rel} x)`

async function appTables(db: Db): Promise<{ id: string; sql: string }[]> {
  const rows = await db.query(
    `select n.nspname as s, c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind = 'r' and n.nspname !~ '^pg_' and n.nspname <> all($1::text[]) and has_table_privilege(c.oid, 'select') order by 1, 2`,
    [SYSTEM_SCHEMAS],
  )
  return rows.map((r) => ({ id: `${r.s}.${r.t}`, sql: `${q(r.s)}.${q(r.t)}` }))
}

/** Row count and content hash of every app table, to prove later that nothing changed. */
export async function fingerprint(db: Db): Promise<Record<string, string>> {
  const tables = await appTables(db)
  if (!tables.length) return {}
  const rows = await db.query(tables.map((t) => `select ${lit(t.id)} as id, ${print(t.sql)} as f`).join(' union all '))
  return Object.fromEntries(rows.map((r) => [r.id, r.f]))
}

/** Tables with rows that mention this run's users. The ids are random, so a match can only be ours. */
async function mentioning(db: Db, words: string[]): Promise<string[]> {
  const tables = await appTables(db)
  if (!tables.length || !words.length) return []
  const cond = words.map((w) => `x::text like ${lit(`%${w}%`)}`).join(' or ')
  const rows = await db.query(tables.map((t) => `select ${lit(t.id)} as id, exists (select 1 from ${t.sql} x where ${cond}) as hit`).join(' union all '))
  return rows.filter((r) => r.hit).map((r) => r.id)
}

/**
 * Removes rows that the app's own triggers made during the run. Each delete is kept only if it
 * puts the table back exactly as it was, so a row that existed before can never be lost.
 */
async function sweep(db: Db, words: string[], baseline: Record<string, string>): Promise<void> {
  const sqlOf = new Map((await appTables(db)).map((t) => [t.id, t.sql]))
  for (let pass = 0; pass < 4; pass++) {
    const hits = await mentioning(db, words)
    let progress = false
    for (const id of hits) {
      const before = baseline[id]
      const table = sqlOf.get(id)
      if (before === undefined || !table) continue
      const cond = words.map((w) => `x::text like ${lit(`%${w}%`)}`).join(' or ')
      try {
        await db.query(
          `do $apc$ begin delete from ${table} x where ${cond}; if ${print(table)} is distinct from ${lit(before)} then raise exception 'not restored'; end if; end $apc$`,
        )
        progress = true
      } catch (e) {
        if (!(e instanceof DbError)) throw e
      }
    }
    if (!progress) return
  }
}

/** `late` is for a run that died earlier: the app's own data may have changed since. */
export async function cleanUp(db: Db, journal: Journal, late = false): Promise<CleanupResult> {
  const { data } = journal
  const problems: string[] = []
  const warnings: string[] = []
  const found = await db.query(`select id::text as id from auth.users where email = any($1::text[]) or id::text = any($2::text[])`, [data.emails, data.users])
  const ids = [...new Set([...data.users, ...found.map((r) => r.id as string)])]
  const words = [...ids, data.runId]

  // The users go last. If they are gone, the database was already cleaned or was reset since, and
  // a recorded row number could now belong to somebody else's row.
  if (found.length) {
    let left = [...data.entries].reverse()
    for (let pass = 0; pass < 5 && left.length; pass++) {
      const failed: typeof left = []
      for (const e of left) {
        const rel = `${q(e.schema)}.${q(e.table)}`
        const cols = Object.keys(e.match)
        try {
          await db.query(`delete from ${rel} x using jsonb_populate_record(null::${rel}, $1::jsonb) r where ${cols.map((c) => `x.${q(c)} = r.${q(c)}`).join(' and ')}`, [JSON.stringify(e.match)])
        } catch (err) {
          if (!(err instanceof DbError)) throw err
          if (err.code !== '42P01' && err.code !== '42703') failed.push(e)
        }
      }
      if (failed.length === left.length) await sweep(db, words, data.baseline)
      left = failed
    }
    await sweep(db, words, data.baseline)
    try {
      await db.query(`delete from auth.users where id::text = any($1::text[]) and raw_app_meta_data ? 'rowpeek'`, [ids])
    } catch (e) {
      problems.push(`the temporary users could not be deleted (${messageOf(e)})`)
    }
    // Something may react to the users being deleted.
    await sweep(db, words, data.baseline)
  }
  // The sign-in service keeps its own log of the temporary users.
  await db.query(`delete from auth.audit_log_entries where payload::text like any($1::text[])`, [words.map((w) => `%${w}%`)]).catch(() => {})

  const [users] = await db.query(`select count(*)::int as n from auth.users where email = any($1::text[]) or id::text = any($2::text[])`, [data.emails, ids])
  if (users!.n) problems.push(`${users!.n} temporary user(s) are still there`)
  const still = await mentioning(db, words)
  for (const t of still) problems.push(`${t} still has rows made during the check. They contain one of: ${words.join(', ')}`)
  const now = await fingerprint(db)
  for (const [t, before] of Object.entries(data.baseline))
    if (now[t] !== undefined && now[t] !== before && !still.includes(t)) {
      if (late) warnings.push(`${t} changed since that check started. If you did not change it, look at it.`)
      else problems.push(`${t} is not exactly as it was before the check. Either the check or something else changed it.`)
    }

  const verified = problems.length === 0
  if (verified) journal.remove()
  return { verified, problems, ...(warnings.length && { warnings }) }
}
