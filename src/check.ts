import { randomBytes, randomUUID } from 'node:crypto'
import { Api, type Actor } from './api.js'
import { loadCatalog, mentions, qrel, type Catalog, type Column, type Relation } from './catalog.js'
import { cleanUp, fingerprint, type CleanupResult } from './cleanup.js'
import { connectHosted, connectLocal, DbError, type Db, type Row } from './db.js'
import { CheckError, messageOf, Refused, registerSecret } from './errors.js'
import { suggestFix, suggestViewFix } from './fix.js'
import { Journal } from './journal.js'
import { isText, resolveOwnership, type Ownership } from './ownership.js'
import { Probe, type Action, type Outcome } from './probe.js'
import { allLiterals, candidates, literalsFor, NotTestable, Samples, type SampleRow, type TempUser, usedIndirectly } from './sample.js'
import type { Target } from './target.js'

export type Verdict = 'leaking' | 'protected' | 'not tested'
export type Who = 'another user' | 'a visitor'

export interface Leak {
  who: Who
  action: Action
  /** Set when it only happens for some rows, such as "status = open". */
  when?: string
  /** Set when the other user first has to do something they are allowed to, such as "setting their own role". */
  after?: string
  /** What they changed to get there. No column means that they added a row. */
  via?: { table: string; column?: string }[]
  detail?: string
}

export interface TableResult {
  table: string
  kind: Relation['kind']
  verdict: Verdict
  /** How the tool decided whose rows these are. */
  owner?: string
  leaks: Leak[]
  /** Why the table, or part of it, was not tested. */
  notTested: string[]
  notes: string[]
  fix?: string
}

export interface Report {
  target: { kind: Target['kind']; id: string }
  tables: TableResult[]
  totals: { leaking: number; protected: number; notTested: number }
  cleanup: CleanupResult
}

export interface CheckOptions {
  /** Tables that are meant to be readable by everyone. Reading them is not reported as a leak. */
  publicRead?: string[]
  signal?: AbortSignal
  onProgress?: (message: string) => void
  /** For tests only. */
  managementApi?: string
  api?: Api
}

const PUBLIC_NAME = /(public|publish|share|visib|private|listed|draft|hidden|privacy)/i
const PUBLIC_VALUE = /^(public|published|shared|visible|listed|unlisted|everyone|anyone|live)$/i

export const openTarget = (target: Target, managementApi?: string): Promise<Db> =>
  target.kind === 'local' ? connectLocal(target) : connectHosted(target, managementApi)

/** Live apps are refused: any user this tool did not create means real people may be using it. */
export async function refuseIfLive(db: Db, target: Target): Promise<void> {
  if (target.devStack) return
  const [r] = await db.query(`select count(*)::int as n from auth.users where not coalesce(raw_app_meta_data, '{}'::jsonb) ? 'rowpeek'`)
  if (r!.n)
    throw new Refused(
      `This project has ${r!.n} user(s) that this tool did not create, so it may be a live app. Live apps are never checked. Use your local Supabase or an empty test project.`,
    )
}

const PERSONAL = /(e_?mail|phone|customer|first_?name|last_?name|full_?name|address|birth|password)/i

async function refuseIfUserData(db: Db, target: Target, catalog: Catalog, ownership: Map<string, Ownership>): Promise<void> {
  if (target.devStack) return
  // Not every live app keeps its users in Supabase, so any table about people has to be empty.
  for (const rel of catalog.relations.values()) {
    if (rel.kind !== 'table' || rel.fromExtension || !(ownership.has(rel.id) || rel.columns.some((c) => PERSONAL.test(c.name)))) continue
    const [r] = await db.query(`select exists (select 1 from ${qrel(rel)}) as hit`)
    if (r!.hit) throw new Refused(`${rel.id} already has rows that seem to be about people, so this may be a live app. Live apps are never checked. Use your local Supabase or an empty test project.`)
  }
}

/** Finishes the cleanup of any earlier run that died. */
export async function cleanUpEarlierRuns(db: Db, target: Target): Promise<CleanupResult & { runs: number }> {
  const problems: string[] = []
  const warnings: string[] = []
  const journals = Journal.pending(target.id)
  for (const j of journals) {
    if (j.running) throw new CheckError('Another check of this project is still running.')
    const r = await cleanUp(db, j, true)
    problems.push(...r.problems)
    warnings.push(...(r.warnings ?? []))
  }
  const [r] = await db.query(`select count(*)::int as n from auth.users where raw_app_meta_data ? 'rowpeek'`)
  if (r!.n && !problems.length) problems.push(`${r!.n} temporary user(s) from a check on another computer are still there`)
  return { runs: journals.length, verified: problems.length === 0, problems, ...(warnings.length && { warnings }) }
}

export async function runCheck(target: Target, options: CheckOptions = {}): Promise<Report> {
  const say = options.onProgress ?? (() => {})
  const db = await openTarget(target, options.managementApi)
  const api = options.api ?? new Api(target)
  try {
    await refuseIfLive(db, target)
    const earlier = await cleanUpEarlierRuns(db, target)
    if (earlier.runs) say('Cleaned up after an earlier check that did not finish.')
    for (const w of earlier.warnings ?? []) say(w)
    if (!earlier.verified) throw new CheckError(`An earlier check left something behind: ${earlier.problems.join('; ')}. Sort this out before checking again.`)

    say('Reading the database structure')
    const catalog = await loadCatalog(db, await api.exposedSchemas())
    if (catalog.signUpCallsOut) throw new CheckError('Creating a user makes this database contact another service, so the check cannot create its temporary users safely.')
    const ownership = resolveOwnership(catalog)
    await refuseIfUserData(db, target, catalog, ownership)

    const runId = `apc${randomBytes(8).toString('hex')}`
    const journal = Journal.start(runId, target.id, await fingerprint(db))
    let tables: TableResult[] | undefined
    let failure: unknown
    try {
      const users: TempUser[] = []
      for (const key of ['a', 'b'] as const) {
        const email = `${runId}-${key}@example.com`
        const password = `${randomBytes(18).toString('base64url')}aA1!`
        registerSecret(password)
        journal.addEmail(email)
        const id = await api.createUser(email, password, runId)
        journal.addUser(id)
        const [seen] = await db.query('select count(*)::int as n from auth.users where id::text = $1', [id])
        if (!seen!.n) {
          const gone = await api.deleteUser(id)
          throw new CheckError(`SUPABASE_URL and SUPABASE_DB_URL point to different projects.${gone ? '' : ` Delete the user ${email} from the first one.`}`)
        }
        const token = await api.signIn(email, password)
        registerSecret(token)
        users.push({ key, id, email, token })
      }
      await refuseIfLive(db, target)
      const samples = new Samples(db, catalog, ownership, journal)
      tables = await new Run(db, api, catalog, ownership, samples, users[0]!, users[1]!, options).all()
    } catch (e) {
      failure = e
    }
    say('Removing everything the check created')
    let cleanup: CleanupResult
    try {
      cleanup = await cleanUp(db, journal)
    } catch (e) {
      cleanup = { verified: false, problems: [messageOf(e)] }
    }
    if (failure || !tables) {
      const extra = cleanup.verified ? 'Everything the check created was removed.' : `Cleanup is not finished: ${cleanup.problems.join('; ')}. Run the cleanup command.`
      if (failure instanceof Refused) throw new Refused(`${failure.message} ${extra}`)
      throw new CheckError(`${messageOf(failure)} ${extra}`)
    }
    const n = (v: Verdict) => tables!.filter((t) => t.verdict === v).length
    return {
      target: { kind: target.kind, id: target.id },
      tables,
      totals: { leaking: n('leaking'), protected: n('protected'), notTested: n('not tested') },
      cleanup,
    }
  } finally {
    await db.close().catch(() => {})
  }
}

/** One value to try in one column of the sample row, or of the parent row its access depends on. */
interface Variant {
  row: SampleRow
  column: string
  value: unknown
  label: string
  meansPublic: boolean
  /** The rules use this column in a way the tool only guessed at. */
  guessed: boolean
}

/** Something the other user can do alone to gain access, such as giving themselves the admin role. */
interface Step {
  rel: Relation
  /** Nothing here means that having a row at all is what counts. */
  change: Row
  column?: string
  label: string
}

/** One situation to test: kinds of rows, and what the other user did first. */
interface State {
  variants: Variant[]
  steps: Step[]
}

interface Work {
  rel: Relation
  own: Ownership
  result: TableResult
  a: SampleRow
  b: SampleRow | null
  variants: Variant[]
  /** Every combination of steps that the other user can really take. */
  stepSets: Step[][]
  /** Columns the other user can set, that the rules use in a way the tool only guessed at. */
  openGuesses: string[]
  /** Values found in the lookup tables that the rules read. */
  lookups: { table: string; value: string; text: boolean }[]
  /** The other user's rows that would give them access the app may never have given. */
  aside: SampleRow[]
}

class Run {
  private readonly probe: Probe
  private readonly other: Actor
  private readonly owner: Actor
  private readonly actors: [Who, Actor][]
  private readonly publicRead: Set<string>

  constructor(
    private readonly db: Db,
    private readonly api: Api,
    private readonly catalog: Catalog,
    private readonly ownership: Map<string, Ownership>,
    private readonly samples: Samples,
    private readonly a: TempUser,
    private readonly b: TempUser,
    private readonly options: CheckOptions,
  ) {
    this.probe = new Probe(api, samples)
    this.owner = { role: 'authenticated', token: a.token }
    this.other = { role: 'authenticated', token: b.token }
    this.actors = [
      ['another user', this.other],
      ['a visitor', { role: 'anon' }],
    ]
    this.publicRead = new Set((options.publicRead ?? []).map((t) => (t.includes('.') ? t : `public.${t}`)))
    for (const t of this.publicRead) if (!catalog.relations.get(t)?.exposed) throw new CheckError(`There is no table ${t} in the project's API. Check the list of public tables.`)
  }

  private step(message: string) {
    this.options.signal?.throwIfAborted()
    this.options.onProgress?.(message)
  }

  async all(): Promise<TableResult[]> {
    const results: TableResult[] = []
    const work: Work[] = []
    const views: [Relation, TableResult][] = []

    for (const rel of this.catalog.relations.values()) {
      if (!rel.exposed || rel.fromExtension) continue
      if (rel.isPartition) {
        // Usually served only through the table it is part of.
        const r = await this.api.rest({ role: 'anon' }, 'GET', rel.schema, rel.name, 'limit=0')
        if (r.code === 'PGRST205') continue
      }
      const result: TableResult = { table: rel.id, kind: rel.kind, verdict: 'not tested', leaks: [], notTested: [], notes: [] }
      results.push(result)
      if (rel.kind === 'view') {
        views.push([rel, result])
        continue
      }
      if (rel.kind !== 'table') {
        result.notTested.push(`this version does not test a ${rel.kind}`)
        if (rel.grants.select.anon || rel.grants.select.authenticated) result.notes.push('Row level security does not apply here, and the API can read it.')
        continue
      }
      const own = this.ownership.get(rel.id)
      if (!own) {
        result.notTested.push('the tool could not tell which user its rows belong to')
        if (!rel.rls && Object.values(rel.grants).some((g) => g.anon)) result.notes.push('Row level security is off, so anyone with the app’s public key can use this table. Check that this is intended.')
        continue
      }
      result.owner = describe(own)
      this.step(`Preparing ${rel.id}`)
      try {
        const a = await this.samples.get(rel, this.a)
        const b = await this.samples.get(rel, this.b).catch((e) => {
          result.notTested.push(`a row for the second user: ${messageOf(e)}`)
          return null
        })
        const link = this.samples.links(a)
        for (const [c, v] of Object.entries(link)) if (v === null || v === undefined) throw new NotTestable(`column ${c} did not keep its owner`)
        if (own.how === 'direct' && String(a.json[own.column.name]) !== (own.column.kind === 'id' ? this.a.id : this.a.email)) throw new NotTestable('the app changed who the sample row belongs to')
        work.push({ rel, own, result, a, b, variants: [], stepSets: [], openGuesses: [], lookups: [], aside: [] })
      } catch (e) {
        result.notTested.push(messageOf(e))
      }
    }

    // Rules may also look at tables outside the API, so those need rows too.
    for (const w of work)
      for (const rel of this.catalog.relations.values())
        if (this.ownership.get(rel.id)?.how === 'direct' && mentions(w.rel.policyText, rel.name)) for (const u of [this.a, this.b]) await this.samples.get(rel, u).catch(() => {})
    for (const w of work) {
      this.step(`Reading the rules of ${w.rel.id}`)
      await this.guard(w, () => this.planSteps(w))
    }

    // Everything exists now. First the actions that leave the rows in place.
    for (const w of work) {
      this.step(`Testing ${w.rel.id}`)
      await this.guard(w, () => this.apart(w, () => this.testInPlace(w)))
    }
    for (const w of work) await this.guard(w, () => this.apart(w, () => this.testAttach(w)))
    for (const [rel, result] of views) {
      this.step(`Testing ${rel.id}`)
      await this.testView(rel, result).catch((e) => {
        this.options.signal?.throwIfAborted()
        result.notTested.push(messageOf(e))
      })
    }
    // Then deleting and creating, children before parents.
    for (const row of [...this.samples.order].reverse()) {
      if (row.user?.key !== 'a') continue
      const w = work.find((x) => x.rel === row.rel)
      if (w) {
        this.step(`Testing ${w.rel.id} (delete and create)`)
        await this.guard(w, () => this.apart(w, () => this.testDelete(w)))
      }
      await this.samples.remove(row.rel, this.samples.match(row)).catch(() => {})
      if (w && this.samples.linkColumns(w.rel).length && !this.alwaysThere(w.a)) await this.guard(w, () => this.apart(w, () => this.testCreate(w)))
    }

    for (const w of work) if (w.result.leaks.length) w.result.fix = suggestFix(w.rel, w.own, w.result.leaks, this.ownership, this.catalog)
    for (const w of work)
      if (!w.result.leaks.length) for (const g of w.openGuesses) w.result.notTested.push(`its rules use ${g}, which users can set for themselves, in a way the tool cannot follow`)
    for (const r of results) {
      r.notTested = [...new Set(r.notTested)]
      r.notes = [...new Set(r.notes)]
      const tested = r.kind === 'view' ? !!r.owner : work.some((w) => w.result === r)
      r.verdict = r.leaks.length ? 'leaking' : tested && !r.notTested.length ? 'protected' : 'not tested'
    }
    return results
  }

  private async guard(w: Work, f: () => Promise<void>) {
    try {
      await f()
    } catch (e) {
      this.options.signal?.throwIfAborted()
      w.result.notTested.push(messageOf(e))
    }
  }

  private record(result: TableResult, who: Who, action: Action, o: Outcome, state: State = PLAIN) {
    if (o.result === 'refused') return
    if (o.result === 'unclear') {
      result.notTested.push(`${who} trying to ${ACTION_WORDS[action]}: ${o.detail}`)
      return
    }
    if (action === 'read' && this.publicRead.has(result.table)) {
      result.notes.push('Everyone can read this table, which you marked as intended.')
      return
    }
    // The plain case comes first and says the most.
    if (result.leaks.some((l) => l.who === who && l.action === action)) return
    const when = state.variants.map((v) => v.label).join(' and ')
    if (action === 'read' && !state.steps.length && state.variants.some((v) => v.meansPublic)) {
      result.notes.push(`${cap(who)} can read rows where ${when}. That looks intended.`)
      return
    }
    result.leaks.push({
      who,
      action,
      ...(when && { when }),
      ...(state.steps.length && { after: state.steps.map((e) => e.label).join(' and '), via: state.steps.map((e) => ({ table: e.rel.id, ...(e.column && { column: e.column }) })) }),
      ...(o.detail && { detail: o.detail }),
    })
  }

  private async refresh(row: SampleRow) {
    const now = await this.samples.look(row.rel, this.samples.match(row))
    if (!now) throw new NotTestable('the sample row disappeared during the check')
    row.json = now.json
  }

  private async withVariant(w: Work, v: Variant, f: () => Promise<void>): Promise<boolean> {
    const { row, column, value } = v
    if (row !== w.a && !(await this.samples.look(row.rel, this.samples.match(row)))) {
      // Its own delete test is over and took it away. The rules of this table still look at it.
      await this.samples.insert(row.rel, row.json, row.user)
      try {
        return await this.withVariant(w, v, f)
      } finally {
        await this.samples.remove(row.rel, this.samples.match(row))
      }
    }
    const old = row.json[column]
    const match = this.samples.match(row)
    try {
      await this.samples.set(row.rel, match, { [column]: value }, row.user)
    } catch (e) {
      if (e instanceof DbError) return false
      throw e
    }
    await this.refresh(row)
    if (!same(row.json[column], value)) return false
    try {
      await f()
    } finally {
      await this.samples.set(row.rel, match, { [column]: old }, row.user)
      await this.refresh(row)
    }
    return true
  }

  private async testInPlace(w: Work) {
    const { rel, result, a } = w
    await this.refresh(a)
    const plan = this.planVariants(w)
    w.variants = plan.variants
    result.notTested.push(...plan.problems)

    const canRead = async () => {
      const out: Outcome[] = []
      for (const [, actor] of this.actors) out.push(await this.probe.read(actor, rel, this.samples.match(a)))
      return out
    }
    let base = await canRead()
    if (base.some((o) => o.result === 'allowed')) {
      // Perhaps the sample row is one its owner chose to share. Look for the private version of it.
      for (const v of w.variants.filter((x) => PUBLIC_NAME.test(x.column) || PUBLIC_VALUE.test(String(x.row.json[x.column])))) {
        const old = v.row.json[v.column]
        const match = this.samples.match(v.row)
        const applied = await this.samples.set(v.row.rel, match, { [v.column]: v.value }, v.row.user).then(() => true, () => false)
        if (!applied) continue
        await this.refresh(v.row)
        const again = await canRead()
        if (again.every((o) => o.result === 'refused')) {
          result.notes.push(`Everyone can read rows where ${label(v.row.rel === rel ? '' : v.row.rel.name, v.column, old)}. That looks intended.`)
          base = again
          w.variants = this.planVariants(w).variants
          break
        }
        await this.samples.set(v.row.rel, match, { [v.column]: old }, v.row.user)
        await this.refresh(v.row)
      }
    }
    this.actors.forEach(([who], i) => this.record(result, who, 'read', base[i]!))

    // If the owner is refused too, a refusal to someone else proves nothing.
    const control = await this.probe.read(this.owner, rel, this.samples.match(a))
    const someoneMayRead = rel.columns.some((c) => c.select.authenticated) && (!rel.rls || rel.policies.some((p) => 'r*'.includes(p.command) && p.permissive && p.roles.some((r) => r === 'public' || r === 'authenticated')))
    if (control.result !== 'allowed' && someoneMayRead) result.notTested.push('the owner could not read their own row either, so refusing the other user proves nothing')

    await this.writesInPlace(w)
    for (const steps of w.stepSets.filter((x) => x.length === 1)) {
      const state = { variants: [], steps }
      await this.inState(w, state, async () => {
        this.record(result, 'another user', 'read', await this.probe.read(this.other, rel, this.samples.match(a)), state)
        await this.writesInPlace(w, state, this.actors.slice(0, 1))
      })
    }
    const failed = new Map<string, boolean>()
    const guesses = new Map<string, boolean>()
    for (const v of w.variants) {
      const key = `${v.row.rel.id}.${v.column}`
      const seen = result.leaks.length + result.notes.length
      const ok = await this.withVariant(w, v, async () => {
        for (const [who, actor] of this.actors) this.record(result, who, 'read', await this.probe.read(actor, rel, this.samples.match(a)), { variants: [v], steps: [] })
        await this.writesInPlace(w, { variants: [v], steps: [] })
      })
      failed.set(key, (failed.get(key) ?? true) && !ok)
      if (v.guessed) guesses.set(key, (guesses.get(key) ?? false) || result.leaks.length + result.notes.length > seen)
    }
    for (const [key, hit] of guesses) if (!hit) result.notTested.push(`its rules use ${key} in a way the tool cannot follow, and no value it tried made a difference`)
    for (const [key, all] of failed) if (all) result.notTested.push(`access depends on ${key}, and the tool could not try another value there`)
    await this.mixed(w, async (state) => {
      const actors = state.steps.length ? this.actors.slice(0, 1) : this.actors
      for (const [who, actor] of actors) this.record(result, who, 'read', await this.probe.read(actor, rel, this.samples.match(a)), state)
      await this.writesInPlace(w, state, actors)
    })
  }

  private async writesInPlace(w: Work, v?: State, actors = this.actors) {
    const { result, a, b, own } = w
    // "Last changed by" columns often have to name whoever makes the change.
    const stamp = own.how === 'direct' ? Object.fromEntries(own.all.slice(1).filter((c) => !w.rel.primaryKey.includes(c.name)).map((c) => [c.name, c.kind === 'id' ? this.b.id : this.b.email])) : {}
    for (const [who, actor] of actors) {
      let changed = await this.probe.change(actor, a)
      if (changed.result === 'refused' && who === 'another user' && Object.keys(stamp).length) changed = await this.probe.change(actor, a, stamp)
      this.record(result, who, 'change', changed, v)
      if (!b || own.how === 'member') continue
      const toB = this.samples.links(b)
      const toA = this.samples.links(a)
      this.record(result, who, 'take', await this.probe.reassign(actor, a, toB), v)
      if (!v) this.record(result, who, 'plant', await this.probe.reassign(actor, b, toA), v)
    }
  }

  private async testAttach(w: Work) {
    const { rel, own, result, b } = w
    if (own.how !== 'direct' || !b) return
    const ownerColumns = new Set(own.all.map((c) => c.name))
    for (const fk of rel.foreignKeys) {
      if (fk.columns.some((c) => ownerColumns.has(c))) continue
      const theirs = this.samples.order.find((r) => r.rel.id === fk.ref && r.user?.key === 'a')
      if (!theirs || theirs.rel.id === rel.id) continue
      // Adding to something the other user can already see is how comments and likes work.
      const visible = await this.probe.read(this.other, theirs.rel, this.samples.match(theirs))
      if (visible.result === 'allowed') continue
      const link = Object.fromEntries(fk.columns.map((c, i) => [c, theirs.json[fk.refColumns[i]!]]))
      this.record(result, 'another user', 'attach', await this.probe.attach(this.other, b, link))
    }
  }

  /** The app makes this row for every user, and there can be only one, so nobody can add it for them. */
  private alwaysThere = (row: SampleRow) => !!row.byApp && row.rel.primaryKey.length === 1 && this.samples.linkColumns(row.rel)[0] === row.rel.primaryKey[0]

  private readonly now = new Map<string, Row | null>()

  /** Runs in a given situation and puts everything back. */
  private async inState(w: Work, state: State, f: () => Promise<void>, ownRowGone = false): Promise<void> {
    const [step, ...restSteps] = state.steps
    if (step) return this.withStep(step, () => this.inState(w, { ...state, steps: restSteps }, f, ownRowGone))
    const variants = ownRowGone ? state.variants.filter((v) => v.row !== w.a) : state.variants
    const [v, ...rest] = variants
    if (!v) return f()
    await this.withVariant(w, v, () => this.inState(w, { variants: rest, steps: [] }, f, ownRowGone))
  }

  /**
   * Some rules need two things at once, such as role = 'admin' and approved = true. Tries every
   * combination until something leaks. Tables that already leak have their verdict.
   */
  private async mixed(w: Work, f: (state: State) => Promise<void>, ownRowGone = false) {
    if (w.result.leaks.length) return
    const byColumn = new Map<string, Variant[]>()
    for (const v of w.variants) byColumn.set(`${v.row.rel.id}.${v.column}`, [...(byColumn.get(`${v.row.rel.id}.${v.column}`) ?? []), v])
    const total = [...byColumn.values()].reduce((n, l) => n * (l.length + 1), w.stepSets.length + 1)
    if (total > 400) {
      w.result.notTested.push('its rules depend on more combinations than the tool tries')
      return
    }
    for (const variants of product([...byColumn.values()]))
      for (const steps of [[], ...w.stepSets]) {
        if (variants.length + steps.length < 2) continue
        const state = { variants, steps }
        await this.inState(w, state, () => f(state), ownRowGone)
        if (w.result.leaks.length) return
      }
  }

  private async testDelete(w: Work) {
    const once = async (v?: Variant) => {
      for (const [who, actor] of this.actors) this.record(w.result, who, 'delete', await this.probe.delete(actor, w.a), v && { variants: [v], steps: [] })
    }
    await this.refresh(w.a)
    await once()
    for (const v of w.variants) await this.withVariant(w, v, () => once(v))
    const one = async (state: State) => {
      for (const [who, actor] of state.steps.length ? this.actors.slice(0, 1) : this.actors) this.record(w.result, who, 'delete', await this.probe.delete(actor, w.a), state)
    }
    for (const steps of w.stepSets.filter((x) => x.length === 1)) await this.inState(w, { variants: [], steps }, () => one({ variants: [], steps }))
    await this.mixed(w, one)
  }

  private async testCreate(w: Work) {
    const once = async (row: SampleRow, v?: Variant) => {
      for (const [who, actor] of this.actors) this.record(w.result, who, 'create', await this.probe.create(actor, row), v && { variants: [v], steps: [] })
    }
    await once(w.a)
    for (const v of w.variants) {
      if (v.row === w.a) await once({ ...w.a, json: { ...w.a.json, [v.column]: v.value } }, v)
      else await this.withVariant(w, v, () => once(w.a, v))
    }
    const one = async (state: State) => {
      const own = Object.fromEntries(state.variants.filter((v) => v.row === w.a).map((v) => [v.column, v.value]))
      const row = { ...w.a, json: { ...w.a.json, ...own } }
      for (const [who, actor] of state.steps.length ? this.actors.slice(0, 1) : this.actors) this.record(w.result, who, 'create', await this.probe.create(actor, row), state)
    }
    for (const steps of w.stepSets.filter((x) => x.length === 1)) await this.inState(w, { variants: [], steps }, () => one({ variants: [], steps }))
    // The owner's row is absent here, so its own values travel in the request instead.
    await this.mixed(w, one, true)
  }

  /** The rules that decide about a table, with those of every table they look into. */
  private rulesOf(w: Work): { chain: SampleRow[]; plain: string } {
    let text = w.rel.policyText
    const chain: SampleRow[] = [w.a]
    for (const row of chain) {
      if (row !== w.a) text += `\n${row.rel.policyText}`
      for (const next of this.samples.order) if (next.user?.key === 'a' && !chain.includes(next) && mentions(text, next.rel.name)) chain.push(next)
    }
    return { chain, plain: tidy(text) }
  }

  /** Values that the table's own rules treat differently, so that each kind of row gets tested. */
  private planVariants(w: Work): { variants: Variant[]; problems: string[] } {
    const variants: Variant[] = []
    const problems: string[] = []
    if (!w.rel.rls || !w.rel.policyText.trim()) return { variants, problems }
    const { chain, plain } = this.rulesOf(w)
    if (/user_metadata|raw_user_meta_data/i.test(plain)) problems.push('its rules trust user metadata, which every user can edit for themselves, so access could be gained that way')
    for (const row of chain) {
      const { rel } = row
      const own = this.ownership.get(rel.id)
      const ownRules = tidy(rel.policies.map((p) => `${p.using ?? ''} ; ${p.check ?? ''}`).join(' ; '))
      const links = new Set(rel.foreignKeys.flatMap((f) => f.columns))
      // Columns that say whose row it is stay as they are. Otherwise it would not be the owner's row.
      const fixed = new Set([...rel.primaryKey, ...this.samples.linkColumns(rel)])
      const people = new Set(own?.how === 'direct' ? own.all.map((c) => c.name) : [])
      for (const c of rel.columns) {
        if (fixed.has(c.name) || c.generated || !mentions(plain, c.name)) continue
        const add = (values: unknown[], guessed: boolean) => {
          const list = values.filter((v) => !same(v, row.json[c.name]))
          if (list.length > 12) problems.push(`column ${rel.name}.${c.name} has more values than the tool tries`)
          for (const value of list.slice(0, 12))
            variants.push({ row, column: c.name, value, guessed, label: labelOf(w, rel === w.rel ? '' : rel.name, c.name, value, plain), meansPublic: PUBLIC_NAME.test(c.name) || PUBLIC_VALUE.test(String(value)) })
          return list.length
        }
        if (links.has(c.name) || people.has(c.name) || c.base === 'uuid' || c.base === '_uuid') {
          // Links to people and things are how rows are shared on purpose, except when an empty one opens the row.
          const empty = !c.notNull && new RegExp(`\\b${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?\\)?\\s+IS\\s+(NOT\\s+)?NULL|coalesce`, 'i').test(plain)
          add([...(empty ? [null] : []), ...(c.base.startsWith('_') ? [] : literalsFor(plain, c.name))], false)
          continue
        }
        const checks = rel.checks.filter((k) => k.columns.includes(c.name)).map((k) => k.definition)
        const { values, sure } = otherValues(c, plain, checks, w.lookups)
        // Other tables' columns can share this name, so only the table's own rules count as unclear.
        const guessed = !sure && usedIndirectly(ownRules, c.name)
        const known = values.some((v) => v !== null)
        if (!add(values, guessed) || !known) problems.push(`access depends on column ${rel === w.rel ? '' : `${rel.name}.`}${c.name}, which the tool cannot vary`)
      }
    }
    // Rules can also look things up in tables whose rows belong to nobody the tool can name.
    for (const other of this.catalog.relations.values()) {
      if (other.kind !== 'table' || other === w.rel || chain.some((r) => r.rel === other) || !mentions(plain, other.name)) continue
      if (this.selfService(other)) problems.push(`access depends on ${other.id}, which users can write to, and the tool did not vary it`)
      else w.result.notes.push(`Access also depends on what is in ${other.id}, which users cannot change through the API.`)
    }
    if (variants.length > 40) problems.push('its rules depend on more combinations than the tool tries')
    return { variants: variants.slice(0, 40), problems }
  }

  /**
   * Rules often give access to users with a certain role or listed in a certain table. This finds
   * which of those the other user could reach alone. Rows that only the tool gave them are set aside.
   */
  private async planSteps(w: Work) {
    if (!w.rel.rls || !w.rel.policyText.trim()) return
    const { plain } = this.rulesOf(w)
    for (const rel of this.catalog.relations.values()) {
      if (rel.kind !== 'table' || this.ownership.has(rel.id) || !mentions(plain, rel.name)) continue
      for (const c of rel.columns) {
        if (!isText(c) && !NUMBER.test(c.base)) continue
        const rows = await this.db.query(`select distinct x."${c.name.replace(/"/g, '""')}"::text as v from ${qrel(rel)} x where x."${c.name.replace(/"/g, '""')}" is not null limit 12`)
        for (const r of rows) w.lookups.push({ table: rel.name, value: r.v, text: isText(c) })
      }
    }

    const dims: Step[][] = []
    for (const rel of this.catalog.relations.values()) {
      const own = this.ownership.get(rel.id)
      if (!own || !mentions(plain, rel.name)) continue
      if (rel === w.rel && !new RegExp(`\\b(from|join)\\s+[("]*(\\w+"?\\.)?"?${rel.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(plain)) continue
      const row = this.samples.order.find((r) => r.rel === rel && r.user?.key === 'b')
      const open = this.selfService(rel)
      if (!row) {
        if (open) w.result.notTested.push(`access depends on ${rel.id}, where the tool could not create a row for the second user`)
        continue
      }
      this.now.set(rel.id, row.json)
      const isMembership = [...this.ownership.values()].some((o) => o.how === 'member' && o.via === rel)
      const needed = this.samples.order.some((r) => r !== row && r.user?.key === 'b' && r.rel.foreignKeys.some((f) => f.ref === rel.id && f.columns.every((c, i) => same(r.json[c], row.json[f.refColumns[i]!]))))
      if (own.how === 'direct' && rel !== w.rel && !isMembership && !needed && !row.byApp) {
        w.aside.push(row)
        if (open) await this.addDimension(w, dims, row, [{ rel, change: {}, label: `adding themselves to ${rel.name}` }])
      }
      if (!open) continue

      const theirs = this.samples.order.find((r) => r.rel === rel && r.user?.key === 'a')
      const links = new Set(this.samples.linkColumns(rel))
      const people = new Set(own.how === 'direct' ? own.all.map((c) => c.name) : [])
      for (const c of rel.columns) {
        if (links.has(c.name) || people.has(c.name) || c.generated || !mentions(plain, c.name)) continue
        if (!(c.update.authenticated || c.insert.authenticated)) continue
        const key = `${rel.name}.${c.name}`
        const step = (value: unknown, text: string): Step => ({ rel, change: { [c.name]: value }, column: c.name, label: text })
        const fk = rel.foreignKeys.find((f) => f.columns.length === 1 && f.columns[0] === c.name)
        let steps: Step[] = []
        let guessed = false
        if (fk || c.base === 'uuid' || c.base === '_uuid') {
          if (rel.primaryKey.includes(c.name) && !fk) continue
          // Pointing their own row at the owner's team, say.
          const value = theirs?.json[c.name]
          if (value !== null && value !== undefined && !same(value, row.json[c.name])) steps.push(step(value, `setting their own ${key} to the owner’s`))
          const target = fk && this.catalog.relations.get(fk.ref)
          if (target && !this.ownership.has(target.id)) {
            const rows = await this.db.query(`select to_jsonb(x) as j from ${qrel(target)} x limit 12`)
            for (const r of rows) if (!same(r.j[fk.refColumns[0]!], row.json[c.name])) steps.push(step(r.j[fk.refColumns[0]!], `setting their own ${key} to a row of ${target.name}`))
          }
          guessed = !fk || (!!target && !this.ownership.has(target.id))
          if (!steps.length && c.base === 'uuid' && !fk) steps.push(step(randomUUID(), `setting their own ${key}`))
        } else {
          const { values, sure } = otherValues(c, plain, rel.checks.filter((k) => k.columns.includes(c.name)).map((k) => k.definition), w.lookups)
          guessed = !sure
          steps = values.filter((v) => v !== null && !same(v, row.json[c.name])).slice(0, 16).map((v) => step(v, `setting their own ${labelOf(w, rel.name, c.name, v, plain)}`))
        }
        if (!steps.length) {
          w.openGuesses.push(key)
          continue
        }
        if ((await this.addDimension(w, dims, row, steps)) && guessed) w.openGuesses.push(key)
      }
    }

    const total = dims.reduce((n, d) => n * (d.length + 1), 1)
    if (total > 200) w.result.notTested.push('users can change more things that its rules depend on than the tool tries together')
    const sets = total > 200 ? dims.flatMap((d) => d.map((e) => [e])) : product(dims).filter((x) => x.length)
    for (const set of sets) {
      // Setting two things one by one may be allowed when setting both is not.
      let can: Reach = 'yes'
      for (const rel of new Set(set.map((e) => e.rel))) {
        const mine = set.filter((e) => e.rel === rel)
        if (mine.length < 2) continue
        const one = await this.canReach(this.samples.order.find((r) => r.rel === rel && r.user?.key === 'b')!, Object.assign({}, ...mine.map((e) => e.change)))
        if (one !== 'yes') can = one
      }
      if (can === 'yes') w.stepSets.push(set)
      if (can === 'unclear') w.result.notTested.push(`the tool could not tell whether a user can get there alone: ${set.map((e) => e.label).join(' and ')}`)
    }
  }

  /** Keeps the steps that the other user can really take. Returns whether there were any. */
  private async addDimension(w: Work, dims: Step[][], row: SampleRow, steps: Step[]): Promise<boolean> {
    const open: Step[] = []
    for (const e of steps) {
      const can = await this.canReach(row, e.change)
      if (can === 'yes') open.push(e)
      if (can === 'unclear') w.result.notTested.push(`the tool could not tell whether a user can get there alone: ${e.label}`)
    }
    if (open.length) dims.push(open)
    return open.length > 0
  }

  private readonly reach = new Map<string, Reach>()

  private async canReach(row: SampleRow, change: Row): Promise<Reach> {
    const key = `${row.rel.id}|${JSON.stringify(change)}`
    const known = this.reach.get(key)
    if (known) return known
    let can: Reach = 'no'
    if (Object.keys(change).length) can = await this.probe.selfSet(this.other, row, change)
    if (can !== 'yes' && this.allows(row.rel, 'a')) {
      const add = await this.samples.couldInsert(row, { ...row.json, ...change }, Object.keys(change), this.b)
      can = add === 'yes' ? 'yes' : can === 'unclear' ? can : add
    }
    this.reach.set(key, can)
    return can
  }

  private allows(rel: Relation, command: 'a' | 'w'): boolean {
    const granted = rel.columns.some((c) => (command === 'a' ? c.insert : c.update).authenticated)
    return rel.exposed && granted && (!rel.rls || rel.policies.some((p) => p.permissive && (p.command === command || p.command === '*') && p.roles.some((r) => r === 'public' || r === 'authenticated')))
  }

  /** Can users write to this table through the API at all? */
  private selfService = (rel: Relation) => this.allows(rel, 'a') || this.allows(rel, 'w')

  /** Runs without the rows that the tool, not the app, gave to the other user. */
  private async apart(w: Work, f: () => Promise<void>) {
    const gone: SampleRow[] = []
    try {
      for (const row of w.aside) {
        await this.samples.remove(row.rel, this.samples.match(row))
        gone.push(row)
        this.now.set(row.rel.id, null)
      }
      await f()
    } finally {
      for (const row of gone.reverse()) {
        await this.samples.insert(row.rel, row.json, row.user)
        this.now.set(row.rel.id, row.json)
      }
    }
  }

  private async withStep(e: Step, f: () => Promise<void>) {
    const sample = this.samples.order.find((r) => r.rel === e.rel && r.user?.key === 'b')!
    const { user } = sample
    const before = this.now.get(e.rel.id)
    const json = { ...(before ?? sample.json), ...e.change }
    const match = this.samples.match({ rel: e.rel, user, json })
    // A state with another key, such as a second role, is an extra row.
    const present = await this.samples.look(e.rel, match)
    if (present) await this.samples.set(e.rel, match, json, user)
    else await this.samples.insert(e.rel, json, user)
    this.now.set(e.rel.id, json)
    try {
      await f()
    } finally {
      if (present) await this.samples.set(e.rel, match, present.json, user)
      else await this.samples.remove(e.rel, match)
      this.now.set(e.rel.id, before ?? null)
    }
  }

  private async testView(rel: Relation, result: TableResult) {
    // Look at the view as the owner would, to find a sample row in it.
    const known = new Set<string>([this.a.id, this.a.email])
    for (const r of this.samples.order) if (r.user?.key === 'a') for (const v of Object.values(r.json)) if (typeof v === 'string' && v.length >= 12) known.add(v)
    for (const r of this.samples.order) if (r.user?.key !== 'a') for (const v of Object.values(r.json)) known.delete(v)
    for (const v of [...known]) if (/^\d{4}-\d\d-\d\d/.test(v)) known.delete(v)
    const [found] = await this.db.query(
      `with who as materialized (select set_config('request.jwt.claims', $1, true) as a, set_config('request.jwt.claim.sub', $2, true) as b)
       select to_jsonb(x) as j from who, ${qrel(rel)} x where exists (select 1 from jsonb_each_text(to_jsonb(x)) e where e.value = any($3::text[])) limit 1`,
      [JSON.stringify({ sub: this.a.id, email: this.a.email, role: 'authenticated' }), this.a.id, [...known]],
    )
    const key = found && Object.entries(found.j as Row).find(([, v]) => typeof v === 'string' && known.has(v))
    if (!key) {
      result.notTested.push('none of the sample rows could be recognised in this view')
      if (!rel.securityInvoker) result.notes.push('This view ignores the row level security of the tables behind it.')
      return
    }
    result.owner = `rows identified by ${key[0]}`
    const match = { [key[0]]: key[1] }
    for (const [who, actor] of this.actors) this.record(result, who, 'read', await this.probe.read(actor, rel, match))
    const control = await this.probe.read(this.owner, rel, match)
    if (control.result !== 'allowed' && rel.columns.some((c) => c.select.authenticated)) result.notTested.push('the owner could not read their own row either, so refusing the other user proves nothing')

    if (rel.securityInvoker) result.notes.push('Writing through this view follows the rules of the tables behind it, which are tested on their own.')
    else {
      const ways = (['insert', 'update', 'delete'] as const).filter((k) => rel.updatable[k] && (rel.grants[k].anon || rel.grants[k].authenticated))
      if (ways.length) result.notTested.push(`the API can also ${ways.join(', ')} through this view, which this version does not test`)
    }
    const filter = tidy(/\bWHERE\b([\s\S]*)$/i.exec(rel.definition)?.[1] ?? '')
    if (!rel.securityInvoker && !result.leaks.length && /\bOR\b|<|>|\bNOT\b|\bCASE\b|\bIS\b|coalesce/i.test(filter)) result.notTested.push('this view has its own rules about which rows to show, which this version does not vary')
    if (result.leaks.length) result.fix = suggestViewFix(rel)
  }
}

type Reach = 'yes' | 'no' | 'unclear'
const PLAIN: State = { variants: [], steps: [] }
const NUMBER = /^(int|numeric|float)/

/** Every way to pick at most one item from each list. */
function product<T>(lists: T[][]): T[][] {
  return lists.reduce<T[][]>((all, list) => all.flatMap((x) => [x, ...list.map((y) => [...x, y])]), [[]])
}

/** Never shows what is stored in the user's tables, only where it came from. */
function labelOf(w: Work, table: string, column: string, value: unknown, plain: string): string {
  const from = w.lookups.find((l) => l.value === String(value))
  if (!from || allLiterals(plain).includes(String(value))) return label(table, column, value)
  return `${table ? `${table}.` : ''}${column} = a value from ${from.table}`
}

const ACTION_WORDS: Record<Action, string> = {
  read: 'read the row',
  change: 'change the row',
  delete: 'delete the row',
  create: 'create a row in the owner’s name',
  take: 'take over the row',
  plant: 'move a row into the owner’s account',
  attach: 'add their own row under something of the owner’s',
}

const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)
const label = (table: string, column: string, value: unknown) => `${table ? `${table}.` : ''}${column} ${value === null ? 'is empty' : `= ${typeof value === 'string' ? `'${value}'` : JSON.stringify(value)}`}`

function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string' && /^\d{4}-\d\d-\d\d/.test(a) && /^\d{4}-\d\d-\d\d/.test(b)) return a.slice(0, 10) === b.slice(0, 10)
  if (typeof a !== 'object' && typeof b !== 'object') return String(a) === String(b)
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Policy text without the calls and names that only look like columns. */
const tidy = (text: string) => text.replace(/\bauth\.\w+\(\)/g, ' ').replace(/\bAS\s+"?\w+"?/gi, ' ')

/** Values worth trying, and whether they are all the ones the rules can tell apart. */
function otherValues(c: Column, plain: string, checks: string[], lookups: Work['lookups'] = []): { values: unknown[]; sure: boolean } {
  const found = [plain, ...checks].flatMap((t) => literalsFor(t, c.name))
  let values: unknown[] = []
  let sure = !usedIndirectly(plain, c.name)
  if (c.base === 'bool') [values, sure] = [[true, false], true]
  else if (c.enumValues) [values, sure] = [c.enumValues, true]
  else if (isText(c)) {
    const all = sure ? found : [...found, ...allLiterals(plain), ...lookups.filter((l) => l.text).map((l) => l.value)]
    values = [...all.filter((l) => !c.maxLen || l.length <= c.maxLen), 'apc-other']
    if (!all.length && !sure) values = []
  } else if (NUMBER.test(c.base)) values = (sure ? found : [...found, ...allLiterals(plain), ...lookups.filter((l) => !l.text).map((l) => l.value)]).map(Number).filter(Number.isFinite).flatMap((n) => [n, n + 1, n - 1])
  else if (/^(timestamp|date)/.test(c.base)) values = ['2001-01-01T00:00:00+00:00', '2099-01-01T00:00:00+00:00']
  if (sure && !values.length) values = candidates(c, checks, 'other').slice(0, 2)
  if (!c.notNull) values = [...values, null]
  return { values: values.filter((v, i) => values.findIndex((x) => same(x, v)) === i), sure }
}

function describe(own: Ownership): string {
  if (own.how === 'direct') return `column ${own.column.name}`
  if (own.how === 'parent') return `through ${own.parent.id} (${own.fk.columns.join(', ')})`
  return `through membership in ${own.via.id}`
}

