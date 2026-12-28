import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { mentions, q, qrel, type Catalog, type Column, type ForeignKey, type Relation } from './catalog.js'
import { DbError, type Db, type Row } from './db.js'
import type { Journal } from './journal.js'
import { isText, type Ownership } from './ownership.js'

export interface TempUser {
  key: 'a' | 'b'
  id: string
  email: string
  token: string
}

export interface SampleRow {
  rel: Relation
  /** Null for rows nobody owns, such as a category that a test row needs. */
  user: TempUser | null
  json: Row
  /** The app made this row itself when the temporary user signed up. */
  byApp?: boolean
}

/** Why a table could not be tested, in words for the report. */
export class NotTestable extends Error {}

/** Our own code for "that key is taken", next to the database's five-letter ones. */
const KEY_TAKEN = 'key taken'

const same = (a: Row, b: Row) => Object.keys(a).every((k) => String(a[k]) === String(b[k]))

const pick = (json: Row, cols: string[]): Row => Object.fromEntries(cols.map((c) => [c, json[c]]))

/** Literal values that a rule compares a column with: 'open', 10 and so on. */
export function literalsFor(text: string, col: string): string[] {
  const c = `"?${col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?`
  const out: string[] = []
  const near = new RegExp(`${c}\\)?(?:::[\\w ]+)?\\)?\\s*(?:=|<>|!=|<=|>=|<|>|~\\*?|~~\\*?|IN|IS)\\s*(ANY|ALL|SOME)?\\s*(\\((?:[^()]|\\([^()]*\\))*\\)|'(?:[^']|'')*'|-?[\\d.]+)`, 'gi')
  for (const m of text.matchAll(near)) {
    const chunk = m[2]!
    for (const s of chunk.matchAll(/'((?:[^']|'')*)'/g)) out.push(s[1]!.replace(/''/g, "'"))
    if (!chunk.includes("'")) for (const n of chunk.matchAll(/-?\d+(?:\.\d+)?/g)) out.push(n[0])
  }
  return [...new Set(out)]
}

const direct = (col: string) => {
  const c = `(?:"?\\w+"?\\.)?"?${col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?`
  const value = `(?:'(?:[^']|'')*'|-?[\\d.]+|true|false|null)`
  return new RegExp(`\\(?${c}\\)?(?:::[\\w ]+)?\\)?\\s*(?:=|<>|!=|<=|>=|<|>|IN|IS NOT|IS)\\s*(?:(?:ANY|ALL)\\s*)?(?:\\(+(?:ARRAY)?\\[?(?:\\s*,?\\s*${value}(?:::[\\w ]+)?)+\\]?\\)*|${value})`, 'gi')
}

/** True when a rule uses the column in some way other than comparing it with plain values. */
export const usedIndirectly = (rule: string, col: string) => mentions(rule.replace(direct(col), ' '), col)

/** Every plain value in a rule and the functions it calls, for columns that are compared out of sight. */
export function allLiterals(text: string): string[] {
  const bare = text.replace(/->>?\s*'[^']*'/g, ' ')
  const strings = [...bare.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'")).filter((s) => s && s.length <= 60)
  const numbers = [...bare.replace(/'(?:[^']|'')*'/g, ' ').matchAll(/(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g)].map((m) => m[0])
  return [...new Set([...strings, ...numbers])]
}

/** Roles that open doors go last, so that sample users stay ordinary where the app allows it. */
const POWER = /(admin|owner|super|staff|moderator|manager|root|service)/i
const ordinaryFirst = <T>(list: T[]) => [...list].sort((a, b) => Number(POWER.test(String(a))) - Number(POWER.test(String(b))))

const NUMERIC = new Set(['int2', 'int4', 'int8', 'numeric', 'float4', 'float8', 'money'])

/** Plausible values for a column, most likely first. */
export function candidates(col: Column, checks: string[], tag: string): unknown[] {
  if (col.enumValues) return ordinaryFirst(col.enumValues)
  const lits = checks.flatMap((c) => literalsFor(c, col.name))
  if (isText(col)) {
    const fit = (s: string) => (col.maxLen && s.length > col.maxLen ? s.slice(0, col.maxLen) : s)
    const wanted = checks.length ? lits.filter((l) => !/[\\^$[\]%]/.test(l) && !/^\d+$/.test(l)) : []
    return [...new Set([...ordinaryFirst(wanted), `apc-${tag}`, `apc${tag}`, `apc-${tag}@example.com`, `https://example.com/${tag}`, tag, 'a', 'abc', 'ABC', 'US', 'USD', 'ZZ', 'QX', 'XQ', 'ZZZ', 'en', 'zz', '1', '12345', '#aabbcc', '+15555550100', '2026-01-01', '10:00', `privacy check sample text ${tag} `.repeat(6).trim(), ...lits].map(fit))]
  }
  if (NUMERIC.has(col.base)) {
    const n = lits.map(Number).filter(Number.isFinite)
    return [...new Set([1, ...n, ...n.map((x) => x + 1), ...n.map((x) => x - 1), 0, 5, 50, 1000, 0.5, -1])].filter((x) => !col.base.startsWith('int') || Number.isInteger(x))
  }
  if (col.base.startsWith('_')) return [[], col.base === '_text' ? ['a'] : null].filter((x) => x !== null)
  switch (col.base) {
    case 'bool': return [false, true]
    case 'uuid': return [randomUUID()]
    case 'json': case 'jsonb': return [{}, []]
    case 'timestamptz': case 'timestamp': case 'date': return ['2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z']
    case 'time': case 'timetz': return ['10:00:00', '18:00:00']
    case 'interval': return ['1 day']
    case 'bytea': return ['\\x00']
    case 'inet': case 'cidr': return ['192.0.2.1']
    case 'macaddr': return ['08:00:2b:01:02:03']
    case 'tsvector': return ['']
    case 'point': return ['(0,0)']
    case 'vector': case 'halfvec': {
      const dim = Number(/\((\d+)\)/.exec(col.type)?.[1] ?? 3)
      return [`[${Array(dim).fill(0.1).join(',')}]`]
    }
    case 'geometry': case 'geography': return ['SRID=4326;POINT(0 0)']
    case 'int4range': case 'int8range': case 'numrange': return ['[1,2)']
    case 'tstzrange': case 'tsrange': case 'daterange': return ['[2026-01-01,2026-01-02)']
    default: return []
  }
}

/** Creates rows and looks at them, always as the database owner. */
export class Samples {
  private readonly made = new Map<string, SampleRow | NotTestable>()
  private readonly busy = new Set<string>()
  /** Rows in the order they were made, so parents come before children. */
  readonly order: SampleRow[] = []

  constructor(
    private readonly db: Db,
    private readonly catalog: Catalog,
    readonly ownership: Map<string, Ownership>,
    private readonly journal: Journal,
  ) {}

  /** Columns whose values identify a sample row. */
  matchColumns(rel: Relation): string[] {
    if (rel.primaryKey.length) return rel.primaryKey
    return this.linkColumns(rel)
  }

  /** Columns that tie a row to its owner. Empty for shared things such as teams. */
  linkColumns(rel: Relation): string[] {
    const own = this.ownership.get(rel.id)
    if (own?.how === 'direct') return [own.column.name]
    if (own?.how === 'parent') return own.fk.columns
    return []
  }

  async get(rel: Relation, user: TempUser | null): Promise<SampleRow> {
    const owned = this.ownership.has(rel.id)
    const who = owned ? user : null
    const key = `${rel.id}:${who?.key ?? '-'}`
    const known = this.made.get(key)
    if (known instanceof NotTestable) throw known
    if (known) return known
    if (this.busy.has(key)) throw new NotTestable(`its required links form a loop through ${rel.id}`)
    this.busy.add(key)
    try {
      const row = await this.create(rel, who)
      this.made.set(key, row)
      this.order.push(row)
      return row
    } catch (e) {
      const err = e instanceof NotTestable ? e : new NotTestable(`a sample row could not be created (${e instanceof Error ? e.message : e})`)
      this.made.set(key, err)
      throw err
    } finally {
      this.busy.delete(key)
    }
  }

  private async create(rel: Relation, user: TempUser | null): Promise<SampleRow> {
    if (rel.fromExtension) throw new NotTestable(`${rel.id} belongs to a database extension`)
    if (rel.kind !== 'table') throw new NotTestable(`${rel.id} is a ${rel.kind}`)
    if (rel.callsOut) throw new NotTestable(`writing to ${rel.id} makes the database contact another service, so the tool leaves it alone`)
    const own = this.ownership.get(rel.id)
    const tag = randomBytes(5).toString('hex')
    const values: Row = {}
    const fixed = new Set<string>()

    if (user && own?.how === 'direct') {
      // The app may already have made this row itself when the temporary user signed up.
      const value = own.column.kind === 'id' ? user.id : user.email
      const existing = await this.db.query(`select to_jsonb(x) as j from ${qrel(rel)} x where x.${q(own.column.name)}::text = $1 limit 2`, [value])
      if (existing[0]) {
        const row = { rel, user, json: existing[0].j as Row, byApp: true }
        this.journal.add({ schema: rel.schema, table: rel.name, match: { [own.column.name]: value } })
        return row
      }
      for (const c of own.all) {
        values[c.name] = c.kind === 'id' ? user.id : user.email
        fixed.add(c.name)
      }
    }

    for (const fk of rel.foreignKeys) {
      if (fk.columns.some((c) => fixed.has(c))) {
        // Link to a profile-like row: that row has to exist.
        const ref = this.catalog.relations.get(fk.ref)
        if (ref && ref.id !== rel.id && user) await this.get(ref, user)
        continue
      }
      const cols = fk.columns.map((n) => rel.columns.find((c) => c.name === n)!)
      const isOwnerLink = own?.how === 'parent' && own.fk === fk
      const required = cols.every((c) => c.notNull) && !cols.every((c) => c.hasDefault)
      const inRules = fk.columns.some((c) => mentions(rel.policyText, c))
      if (!required && !isOwnerLink && !inRules) continue
      const parent = this.catalog.relations.get(fk.ref)
      if (!parent || parent.id === rel.id) {
        if (required) throw new NotTestable(`it needs a row in ${fk.ref}, which the tool does not create`)
        continue
      }
      try {
        const p = await this.get(parent, user)
        fk.columns.forEach((c, i) => {
          values[c] = p.json[fk.refColumns[i]!]
          fixed.add(c)
        })
      } catch (e) {
        if (required || isOwnerLink) throw e
      }
    }

    // Keys are picked here and never taken from a sequence: apps seeded with fixed ids have sequences
    // that point at rows which already exist.
    const rolled = rel.primaryKey.filter((n) => !(n in values))
    const roll = () => {
      let any = false
      for (const name of rolled) {
        const c = rel.columns.find((x) => x.name === name)!
        if (c.base === 'uuid') values[name] = randomUUID()
        else if (c.base === 'int2') values[name] = randomInt(20_000, 32_000)
        else if (NUMERIC.has(c.base)) values[name] = randomInt(1_000_000_000, 2_000_000_000)
        else continue
        any = true
      }
      return any
    }
    roll()

    const open = rel.columns.filter((c) => !(c.name in values) && !c.generated && !c.identity && c.notNull && !c.hasDefault)
    const options = new Map<string, unknown[]>()
    const at = new Map<string, number>()
    const load = (c: Column) => {
      const list = candidates(c, rel.checks.filter((k) => k.columns.includes(c.name)).map((k) => k.definition), tag)
      if (!list.length) throw new NotTestable(`column ${c.name} has a type the tool cannot fill in (${c.type})`)
      options.set(c.name, list)
      at.set(c.name, 0)
      values[c.name] = list[0]
    }
    open.forEach(load)

    for (let tries = 0; tries < 300; tries++) {
      try {
        const json = await this.insert(rel, values, user)
        return { rel, user, json }
      } catch (e) {
        if (!(e instanceof DbError)) throw e
        const missing = e.code === '23502' && rel.columns.find((c) => c.name === e.column && !(c.name in values))
        if (missing) {
          load(missing)
          continue
        }
        if (e.code === KEY_TAKEN) {
          if (roll()) continue
          const key = rel.primaryKey.find((n) => options.has(n) && at.get(n)! + 1 < options.get(n)!.length)
          if (!key) throw new NotTestable('every key the tool could use for a sample row is already taken')
          at.set(key, at.get(key)! + 1)
          values[key] = options.get(key)![at.get(key)!]
          continue
        }
        const check = e.code === '23514' && rel.checks.find((k) => k.name === e.constraint)
        if (!check) throw new NotTestable(`the database refused a sample row (${e.message})`)
        for (const name of check.columns) if (!(name in values)) load(rel.columns.find((c) => c.name === name)!)
        // Count through the combinations of the columns this rule covers.
        const turn = check.columns.filter((n) => options.has(n))
        let moved = false
        for (const n of turn) {
          const next = at.get(n)! + 1
          const wrap = next >= options.get(n)!.length
          at.set(n, wrap ? 0 : next)
          values[n] = options.get(n)![wrap ? 0 : next]
          if (!wrap) {
            moved = true
            break
          }
        }
        if (!moved) break
      }
    }
    throw new NotTestable('the tool could not find sample values that its rules accept')
  }

  private claims(user: TempUser | null): string {
    return user ? JSON.stringify({ sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated' }) : ''
  }

  /** Runs with the owner's identity set, because defaults and triggers often ask who is signed in. */
  async insert(rel: Relation, values: Row, user: TempUser | null): Promise<Row> {
    const cols = Object.keys(values).filter((n) => !rel.columns.find((c) => c.name === n)?.generated)
    const links = Object.fromEntries(this.linkColumns(rel).filter((c) => values[c] !== undefined && user).map((c) => [c, values[c]]))
    const pk = rel.primaryKey.length && rel.primaryKey.every((c) => values[c] !== undefined) ? pick(values, rel.primaryKey) : null
    const match = pk ?? (Object.keys(links).length ? links : null)
    // The journal decides what cleanup deletes, so a key that already exists must never get into it.
    if (pk && (await this.count(rel, pk))) throw new DbError('a row with this key already exists', KEY_TAKEN)
    const entry = match && { schema: rel.schema, table: rel.name, match }
    const added = entry ? this.journal.add(entry) : false
    const query = this.db.query(
      `with who as materialized (select set_config('request.jwt.claims', $2, true) as a, set_config('request.jwt.claim.sub', $3, true) as b)
       insert into ${qrel(rel)} as x (${cols.map(q).join(', ')}) overriding system value
       select ${cols.map((c) => `r.${q(c)}`).join(', ')} from who, jsonb_populate_record(null::${qrel(rel)}, $1::jsonb) r
       returning to_jsonb(x) as j`,
      [JSON.stringify(values), this.claims(user), user?.id ?? ''],
    )
    let row: Row | undefined
    try {
      row = (await query)[0]
    } catch (e) {
      if (added && e instanceof DbError) this.journal.drop(entry!)
      throw e
    }
    if (!row) {
      if (added) this.journal.drop(entry!)
      throw new NotTestable('the database silently dropped the sample row')
    }
    if (added && pk && !same(pick(row.j, rel.primaryKey), pk)) this.journal.drop(entry!)
    const made = this.matchColumns(rel)
    if (!made.length && !match) throw new NotTestable('it has no primary key')
    this.journal.add({ schema: rel.schema, table: rel.name, match: pick(row.j, made) })
    return row.j
  }

  private where(rel: Relation, cols: string[]): string {
    return cols.map((c) => `x.${q(c)} = r.${q(c)}`).join(' and ')
  }

  /** The row now, plus a version that changes on any write, even one that keeps the same values. */
  async look(rel: Relation, match: Row): Promise<{ version: string; json: Row } | null> {
    const cols = Object.keys(match)
    const [r] = await this.db.query(
      `select x.ctid::text || ':' || x.xmin::text as v, to_jsonb(x) as j from ${qrel(rel)} x, jsonb_populate_record(null::${qrel(rel)}, $1::jsonb) r where ${this.where(rel, cols)} limit 1`,
      [JSON.stringify(match)],
    )
    return r ? { version: r.v, json: r.j } : null
  }

  async count(rel: Relation, match: Row): Promise<number> {
    const [r] = await this.db.query(
      `select count(*)::int as n from ${qrel(rel)} x, jsonb_populate_record(null::${qrel(rel)}, $1::jsonb) r where ${this.where(rel, Object.keys(match))}`,
      [JSON.stringify(match)],
    )
    return r!.n
  }

  async remove(rel: Relation, match: Row): Promise<void> {
    await this.db.query(
      `delete from ${qrel(rel)} x using jsonb_populate_record(null::${qrel(rel)}, $1::jsonb) r where ${this.where(rel, Object.keys(match))}`,
      [JSON.stringify(match)],
    )
  }

  /** Sets columns on one row. `current` identifies it, which matters after its key was changed. */
  async set(rel: Relation, current: Row, values: Row, user: TempUser | null): Promise<void> {
    const cols = Object.keys(values).filter((n) => {
      const c = rel.columns.find((x) => x.name === n)!
      return !c.generated && c.identity !== 'a'
    })
    await this.db.query(
      `with who as materialized (select set_config('request.jwt.claims', $3, true) as a, set_config('request.jwt.claim.sub', $4, true) as b)
       update ${qrel(rel)} x set ${cols.map((c) => `${q(c)} = n.${q(c)}`).join(', ')}
       from who, jsonb_populate_record(null::${qrel(rel)}, $1::jsonb) r, jsonb_populate_record(null::${qrel(rel)}, $2::jsonb) n
       where ${this.where(rel, Object.keys(current))}`,
      [JSON.stringify(current), JSON.stringify(values), this.claims(user), user?.id ?? ''],
    )
  }

  note(rel: Relation, match: Row): void {
    this.journal.add({ schema: rel.schema, table: rel.name, match })
  }

  /**
   * Could this user add this row through the API? Tried inside a transaction that always ends in an
   * error, so the database keeps nothing. The user's sample rows are out of the way while it runs.
   * A row the app itself made for them is only out of the way if they may delete it.
   */
  async couldInsert(row: SampleRow, json: Row, changed: string[], user: TempUser): Promise<'yes' | 'no' | 'unclear'> {
    const { rel } = row
    const cols = rel.columns.filter((c) => c.insert.authenticated && !c.generated && c.identity !== 'a' && json[c.name] !== null && json[c.name] !== undefined).map((c) => c.name)
    if (!cols.length || this.linkColumns(rel).some((c) => !cols.includes(c))) return 'no'
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`
    const record = (r: Relation, j: Row) => `jsonb_populate_record(null::${qrel(r)}, ${lit(JSON.stringify(j))}::jsonb)`
    const mine = [...this.order].reverse().filter((r) => r.user?.key === user.key && !r.byApp)
    const drop = (r: SampleRow) => `delete from ${qrel(r.rel)} x using ${record(r.rel, this.match(r))} r where ${this.where(r.rel, this.matchColumns(r.rel))};`
    const wipe = mine.map(drop).join('\n')
    // A column the user may not fill in gets its default, which only counts if it is already the value wanted.
    const wanted = JSON.stringify(pick(json, [...new Set([...cols, ...changed])]))
    try {
      await this.db.query(`do $apc$ declare me text := current_user; ok boolean; begin
        ${wipe}
        perform set_config('request.jwt.claims', ${lit(this.claims(user))}, true), set_config('request.jwt.claim.sub', ${lit(user.id)}, true), set_config('role', 'authenticated', true);
        ${row.byApp ? `begin ${drop(row)} exception when others then null; end;` : ''}
        insert into ${qrel(rel)} (${cols.map(q).join(', ')}) select ${cols.map((c) => `r.${q(c)}`).join(', ')} from ${record(rel, json)} r;
        perform set_config('role', me, true);
        select exists (select 1 from ${qrel(rel)} x where to_jsonb(x) @> ${lit(wanted)}::jsonb) into ok;
        raise exception 'apc_result:%', ok;
      end $apc$`)
      return 'unclear'
    } catch (e) {
      if (!(e instanceof DbError)) throw e
      if (/apc_result:t/.test(e.message)) return 'yes'
      if (/apc_result:f/.test(e.message) || e.code === '42501' || (row.byApp && e.code === '23505')) return 'no'
      return 'unclear'
    }
  }

  match = (row: SampleRow): Row => pick(row.json, this.matchColumns(row.rel))
  links = (row: SampleRow): Row => pick(row.json, this.linkColumns(row.rel))
}
