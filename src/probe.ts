import { randomUUID } from 'node:crypto'
import type { Api, Actor, ApiResult } from './api.js'
import type { Column, Relation, RoleName } from './catalog.js'
import type { Row } from './db.js'
import type { SampleRow, Samples } from './sample.js'

export type Action = 'read' | 'change' | 'delete' | 'create' | 'take' | 'plant' | 'attach'
export type Outcome = { result: 'allowed' | 'refused' | 'unclear'; detail?: string }

const allowed = (detail?: string): Outcome => ({ result: 'allowed', detail })
const refused: Outcome = { result: 'refused' }
const unclear = (detail: string): Outcome => ({ result: 'unclear', detail })
const why = (r: ApiResult) => `${r.status || 'no answer'}${r.code ? ` ${r.code}` : ''}${r.message ? `: ${r.message}` : ''}`

const NO_ACCESS = '42501'
/**
 * The database checks its access rules before these data rules, and only on rows the caller reached.
 * So on an existing row, one of these means that access was given.
 */
const isDataRule = (code?: string) => !!code && /^23/.test(code)

const name = (n: string) => encodeURIComponent(/^[a-z_][a-z0-9_]*$/i.test(n) ? n : `"${n.replace(/(["\\])/g, '\\$1')}"`)
export const filterFor = (match: Row): string =>
  Object.entries(match)
    .map(([c, v]) => `${name(c)}=${v === null ? 'is.null' : `eq.${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : String(v))}`}`)
    .join('&')

const byName = (rel: Relation, n: string) => rel.columns.find((c) => c.name === n)!

export class Probe {
  constructor(
    private readonly api: Api,
    private readonly samples: Samples,
  ) {}

  /** `match` must identify one of our own rows. Every request below is limited to it. */
  async read(actor: Actor, rel: Relation, match: Row): Promise<Outcome> {
    const role = actor.role
    const open = rel.columns.filter((c) => c.select[role])
    if (open.length && Object.keys(match).some((c) => !byName(rel, c).select[role]))
      return unclear('some columns can be read but not the ones that identify the row')
    // Ask only for columns this role may read. Asking for all would be refused and hide a leak.
    const select = open.length && open.length < rel.columns.length ? open.map((c) => name(c.name)).join(',') : '*'
    const r = await this.api.rest(actor, 'GET', rel.schema, rel.name, `select=${select}&${filterFor(match)}`)
    if (r.rows) return r.rows.length ? allowed() : refused
    return r.code === NO_ACCESS ? refused : unclear(why(r))
  }

  private filterProblem(actor: Actor, rel: Relation, match: Row): Outcome | null {
    const closed = Object.keys(match).some((c) => !byName(rel, c).select[actor.role])
    return closed && rel.columns.some((c) => c.select[actor.role]) ? unclear('some columns can be read but not the ones that identify the row') : null
  }

  private changeable(rel: Relation, role: RoleName, avoid: Set<string>): Column {
    const usable = rel.columns.filter((c) => !c.generated && c.identity !== 'a')
    const list = usable.filter((c) => c.update[role])
    const pool = list.length ? list : usable
    return pool.find((c) => !avoid.has(c.name)) ?? pool[0] ?? rel.columns[0]!
  }

  /** Writes a value back to itself. The row's version still changes, so nothing needs guessing. */
  async change(actor: Actor, row: SampleRow, stamp?: Row): Promise<Outcome> {
    const { rel } = row
    const match = this.samples.match(row)
    const problem = this.filterProblem(actor, rel, match)
    if (problem) return problem
    const before = await this.samples.look(rel, match)
    if (!before) return unclear('the sample row disappeared')
    const avoid = new Set([...Object.keys(match), ...rel.foreignKeys.flatMap((f) => f.columns), ...this.samples.linkColumns(rel)])
    const col = this.changeable(rel, actor.role, avoid)
    const r = await this.api.rest(actor, 'PATCH', rel.schema, rel.name, filterFor(match), { [col.name]: before.json[col.name], ...stamp })
    const after = await this.samples.look(rel, match)
    if (!after || after.version !== before.version) {
      if (stamp && after) await this.samples.set(rel, match, before.json, row.user)
      return allowed()
    }
    if (isDataRule(r.code)) return allowed('stopped only by a data rule')
    if (rel.ignoresSameValue && r.status >= 200 && r.status < 300) return unclear('a trigger ignores updates that change nothing, so the tool cannot tell')
    if (r.code === NO_ACCESS || (r.status >= 200 && r.status < 300)) return refused
    return unclear(why(r))
  }

  /** Can this user give their own row this value, through the API? The row is put back. */
  async selfSet(actor: Actor, row: SampleRow, change: Row): Promise<'yes' | 'no' | 'unclear'> {
    const match = this.samples.match(row)
    const before = await this.samples.look(row.rel, match)
    if (!before) return 'unclear'
    const r = await this.api.rest(actor, 'PATCH', row.rel.schema, row.rel.name, filterFor(match), change)
    const after = await this.samples.look(row.rel, match)
    if (after?.version !== before.version) {
      // The column may be part of the key, so the row can now be found under its new value.
      const now = after ? match : Object.fromEntries(Object.entries(match).map(([c, v]) => [c, c in change ? change[c] : v]))
      const json = (after ?? (await this.samples.look(row.rel, now)))?.json
      const did = !!json && Object.entries(change).every(([c, v]) => String(json[c]) === String(v))
      await this.samples.set(row.rel, now, before.json, row.user)
      return did ? 'yes' : 'no'
    }
    return r.code === NO_ACCESS || r.code === 'P0001' || isDataRule(r.code) || (r.status >= 200 && r.status < 300) ? 'no' : 'unclear'
  }

  /** Changes who a row belongs to: the other user takes it, or puts their own into the owner's account. */
  async reassign(actor: Actor, row: SampleRow, to: Row): Promise<Outcome> {
    const { rel } = row
    const match = this.samples.match(row)
    const problem = this.filterProblem(actor, rel, match)
    if (problem) return problem
    const before = await this.samples.look(rel, match)
    if (!before) return unclear('the sample row disappeared')
    const r = await this.api.rest(actor, 'PATCH', rel.schema, rel.name, filterFor(match), to)
    const moved = Object.fromEntries(Object.entries(match).map(([c, v]) => [c, c in to ? to[c] : v]))
    const stayed = await this.samples.look(rel, match)
    if (stayed && stayed.version === before.version) {
      if (isDataRule(r.code)) return allowed('stopped only by a data rule')
      // A trigger that raises an error here is the app refusing the move.
      if (r.code === NO_ACCESS || r.code === 'P0001' || (r.status >= 200 && r.status < 300)) return refused
      return unclear(why(r))
    }
    const now = stayed ?? (await this.samples.look(rel, moved))
    const did = !!now && Object.entries(to).every(([c, v]) => String(now.json[c]) === String(v))
    await this.samples.set(rel, stayed ? match : moved, before.json, row.user)
    if (!(await this.samples.look(rel, match))) return did ? allowed() : unclear('the sample row could not be put back')
    // The write went through but a trigger kept the owner the same.
    return did ? allowed() : refused
  }

  async delete(actor: Actor, row: SampleRow): Promise<Outcome> {
    const { rel } = row
    const match = this.samples.match(row)
    const problem = this.filterProblem(actor, rel, match)
    if (problem) return problem
    const before = await this.samples.look(rel, match)
    if (!before) return unclear('the sample row was already gone')
    const r = await this.api.rest(actor, 'DELETE', rel.schema, rel.name, filterFor(match))
    const after = await this.samples.look(rel, match)
    if (!after) {
      await this.samples.insert(rel, before.json, row.user)
      return allowed()
    }
    // Some apps turn a delete into a change, such as setting a "deleted" date.
    if (after.version !== before.version || isDataRule(r.code)) return allowed(after.version === before.version ? 'stopped only by a data rule' : undefined)
    if (r.code === NO_ACCESS || (r.status >= 200 && r.status < 300)) return refused
    return unclear(why(r))
  }

  /**
   * The other user adds a row of their own under something private of the owner's, such as adding
   * themselves to the owner's team. `link` points the new row at the owner's thing.
   */
  async attach(actor: Actor, mine: SampleRow, link: Row): Promise<Outcome> {
    const { rel } = mine
    const match = { ...this.samples.links(mine), ...link }
    if (await this.samples.count(rel, match)) return unclear('such a row already existed')
    const values: Row = { ...mine.json, ...link }
    for (const key of rel.primaryKey) {
      if (key in match) continue
      const c = byName(rel, key)
      if (c.hasDefault || c.identity) delete values[key]
      else if (c.base === 'uuid') values[key] = randomUUID()
    }
    const may = rel.columns.filter((c) => c.insert[actor.role])
    if (may.length && Object.keys(match).some((l) => !may.some((c) => c.name === l))) return refused
    const cols = (may.length ? may : rel.columns).filter((c) => !c.generated && c.identity !== 'a' && values[c.name] !== null && values[c.name] !== undefined)
    this.samples.note(rel, match)
    const r = await this.api.rest(actor, 'POST', rel.schema, rel.name, '', pickCols(values, cols))
    if (await this.samples.count(rel, match)) {
      await this.samples.remove(rel, match)
      return allowed()
    }
    // Access rules are checked before uniqueness and other data rules.
    if (isDataRule(r.code)) return allowed('stopped only by a data rule')
    if (r.code === NO_ACCESS || r.code === 'P0001' || (r.status >= 200 && r.status < 300)) return refused
    return unclear(why(r))
  }

  /** Needs the owner's sample row to be absent, so that nothing but access rules can refuse the new one. */
  async create(actor: Actor, row: SampleRow): Promise<Outcome> {
    const { rel } = row
    const links = this.samples.links(row)
    const absent = await this.samples.count(rel, links)
    if (absent) return unclear('the sample row could not be removed first')
    const may = rel.columns.filter((c) => c.insert[actor.role])
    const cols = (may.length ? may : rel.columns).filter((c) => !c.generated && c.identity !== 'a' && row.json[c.name] !== null && row.json[c.name] !== undefined)
    if (may.length && Object.keys(links).some((l) => !may.some((c) => c.name === l))) return refused
    const r = await this.api.rest(actor, 'POST', rel.schema, rel.name, '', pickCols(row.json, cols))
    const made = await this.samples.count(rel, links)
    if (made) {
      await this.samples.remove(rel, links)
      return allowed()
    }
    if (r.code === NO_ACCESS || (r.status >= 200 && r.status < 300)) {
      // Accepted but filed under someone else: a trigger replaced the owner. Remove that copy.
      if (rel.primaryKey.length) await this.samples.remove(rel, this.samples.match(row))
      return refused
    }
    return unclear(why(r))
  }
}

const pickCols = (json: Row, cols: Column[]): Row => Object.fromEntries(cols.map((c) => [c.name, json[c.name]]))
