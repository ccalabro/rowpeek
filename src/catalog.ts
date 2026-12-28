import type { Db } from './db.js'

export type RoleName = 'anon' | 'authenticated'
export type Privs = Record<RoleName, boolean>

export interface Column {
  name: string
  /** Full type, such as character varying(20). */
  type: string
  /** Underlying type name, with domains resolved, such as varchar or _text. */
  base: string
  notNull: boolean
  hasDefault: boolean
  identity: '' | 'a' | 'd'
  generated: boolean
  maxLen: number | null
  enumValues: string[] | null
  select: Privs
  insert: Privs
  update: Privs
}

export interface ForeignKey {
  columns: string[]
  ref: string
  refColumns: string[]
}

export interface Policy {
  name: string
  permissive: boolean
  command: 'r' | 'a' | 'w' | 'd' | '*'
  roles: string[]
  using: string | null
  check: string | null
}

export interface Relation {
  /** schema.name, used as the key everywhere. */
  id: string
  schema: string
  name: string
  kind: 'table' | 'view' | 'materialized view' | 'foreign table'
  exposed: boolean
  fromExtension: boolean
  isPartition: boolean
  /** A trigger here ignores updates that change nothing. */
  ignoresSameValue: boolean
  /** What a view selects. */
  definition: string
  rls: boolean
  securityInvoker: boolean
  updatable: { insert: boolean; update: boolean; delete: boolean }
  columns: Column[]
  primaryKey: string[]
  foreignKeys: ForeignKey[]
  checks: { name: string; definition: string; columns: string[] }[]
  policies: Policy[]
  /** Text of the policies plus the bodies of the functions they call. */
  policyText: string
  /** Writing here makes the database call the internet. */
  callsOut: boolean
  grants: Record<'select' | 'insert' | 'update' | 'delete', Privs>
}

export interface Catalog {
  relations: Map<string, Relation>
  signUpCallsOut: boolean
}

export const q = (name: string) => `"${name.replace(/"/g, '""')}"`
export const qrel = (r: { schema: string; name: string }) => `${q(r.schema)}.${q(r.name)}`

/** Schemas that belong to Supabase or Postgres, not to the app. */
export const SYSTEM_SCHEMAS = [
  'information_schema', 'auth', 'storage', 'realtime', '_realtime', 'supabase_functions', 'supabase_migrations', 'extensions', 'graphql',
  'graphql_public', 'vault', 'pgsodium', 'pgsodium_masks', 'pgbouncer', 'net', 'cron', 'pgmq', '_analytics', '_supavisor',
]
const NOT_SYSTEM = `n.nspname !~ '^pg_' and n.nspname <> all($1::text[])`

const COLUMNS = `
select c.oid::text as rel, a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull or t.typnotnull as not_null,
  (a.atthasdef and a.attgenerated = '') or t.typdefault is not null as has_default, a.attidentity as identity, a.attgenerated <> '' as generated,
  bt.typname as base,
  case when bt.typname in ('varchar','bpchar') then nullif(greatest(a.atttypmod, t.typtypmod), -1) - 4 end as max_len,
  (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = bt.oid) as enum_values,
  (select json_agg(json_build_object('name', dc.conname, 'definition', replace(pg_get_constraintdef(dc.oid), 'VALUE', a.attname)))
     from pg_constraint dc where dc.contypid = t.oid and dc.contype = 'c') as domain_checks,
  has_column_privilege('anon', c.oid, a.attnum, 'select') as anon_s, has_column_privilege('authenticated', c.oid, a.attnum, 'select') as auth_s,
  has_column_privilege('anon', c.oid, a.attnum, 'insert') as anon_i, has_column_privilege('authenticated', c.oid, a.attnum, 'insert') as auth_i,
  has_column_privilege('anon', c.oid, a.attnum, 'update') as anon_u, has_column_privilege('authenticated', c.oid, a.attnum, 'update') as auth_u
from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
join pg_type t on t.oid = a.atttypid join pg_type bt on bt.oid = case when t.typtype = 'd' then t.typbasetype else t.oid end
where a.attnum > 0 and not a.attisdropped and c.relkind in ('r','p','v','m','f') and ${NOT_SYSTEM}
order by a.attrelid, a.attnum`

const RELATIONS = `
select c.oid::text as oid, n.nspname as schema, c.relname as name, c.relkind as kind, c.relrowsecurity as rls, c.relispartition as is_partition,
  case when c.relkind = 'v' then pg_get_viewdef(c.oid) else '' end as definition,
  coalesce(c.reloptions::text ~* 'security_invoker=(true|on|1|yes)', false) as security_invoker,
  exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e') as from_extension,
  pg_relation_is_updatable(c.oid, true) as updatable,
  (select json_agg(a.attname order by k.ord) from pg_constraint p cross join lateral unnest(p.conkey) with ordinality k(num, ord)
     join pg_attribute a on a.attrelid = c.oid and a.attnum = k.num where p.conrelid = c.oid and p.contype = 'p') as primary_key,
  (select json_agg(json_build_object('ref', rn.nspname || '.' || rc.relname,
      'columns', (select json_agg(a.attname order by k.ord) from unnest(f.conkey) with ordinality k(num, ord) join pg_attribute a on a.attrelid = f.conrelid and a.attnum = k.num),
      'refColumns', (select json_agg(a.attname order by k.ord) from unnest(f.confkey) with ordinality k(num, ord) join pg_attribute a on a.attrelid = f.confrelid and a.attnum = k.num)) order by f.conname)
     from pg_constraint f join pg_class rc on rc.oid = f.confrelid join pg_namespace rn on rn.oid = rc.relnamespace where f.conrelid = c.oid and f.contype = 'f') as foreign_keys,
  (select json_agg(json_build_object('name', k.conname, 'definition', pg_get_constraintdef(k.oid),
      'columns', (select json_agg(a.attname) from pg_attribute a where a.attrelid = c.oid and a.attnum = any(k.conkey)))) from pg_constraint k where k.conrelid = c.oid and k.contype = 'c') as checks,
  (select json_agg(json_build_object('name', p.polname, 'permissive', p.polpermissive, 'command', p.polcmd,
      'roles', (select json_agg(case when r = 0 then 'public' else pg_get_userbyid(r) end) from unnest(p.polroles) r),
      'using', pg_get_expr(p.polqual, p.polrelid), 'check', pg_get_expr(p.polwithcheck, p.polrelid)) order by p.polname) from pg_policy p where p.polrelid = c.oid) as policies,
  has_table_privilege('anon', c.oid, 'select') as anon_s, has_table_privilege('authenticated', c.oid, 'select') as auth_s,
  has_table_privilege('anon', c.oid, 'insert') as anon_i, has_table_privilege('authenticated', c.oid, 'insert') as auth_i,
  has_table_privilege('anon', c.oid, 'update') as anon_u, has_table_privilege('authenticated', c.oid, 'update') as auth_u,
  has_table_privilege('anon', c.oid, 'delete') as anon_d, has_table_privilege('authenticated', c.oid, 'delete') as auth_d
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r','p','v','m','f') and ${NOT_SYSTEM}
order by 2, 3`

const FUNCTIONS = `
select n.nspname as schema, p.proname as name, coalesce(p.prosrc, '') || ' ' || coalesce(pg_get_function_sqlbody(p.oid), '') as source
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where ${NOT_SYSTEM} and p.prokind in ('f','p') and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')`

const TRIGGERS = `
select rn.nspname || '.' || c.relname as rel, pn.nspname as fn_schema, p.proname as fn_name, p.prosrc as source
from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace rn on rn.oid = c.relnamespace
join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
where not t.tgisinternal and t.tgenabled <> 'D'`

const CALLS_OUT = /\b(http_(get|post|put|patch|delete|head|request|collect_response)|http\s*\(|dblink\w*|aws_lambda|lambda_invoke|send_email)\b/i

export const mentions = (text: string, word: string) =>
  new RegExp(`(^|[^\\w$])"?${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?($|[^\\w$])`, 'i').test(text)

export async function loadCatalog(db: Db, exposed: string[]): Promise<Catalog> {
  const columns = await db.query(COLUMNS, [SYSTEM_SCHEMAS])
  const rels = await db.query(RELATIONS, [SYSTEM_SCHEMAS])
  const functions = await db.query(FUNCTIONS, [SYSTEM_SCHEMAS])
  const triggers = await db.query(TRIGGERS)

  /** A text plus the bodies of every app function it reaches. */
  const expand = (text: string): string => {
    const seen = new Set<unknown>()
    let out = text
    for (let grew = true; grew; ) {
      grew = false
      for (const f of functions)
        if (!seen.has(f) && mentions(out, f.name)) {
          seen.add(f)
          out += `\n${f.source}`
          grew = true
        }
    }
    return out
  }

  const byRel = new Map<string, any[]>()
  for (const c of columns) byRel.set(c.rel, [...(byRel.get(c.rel) ?? []), c])
  const relations = new Map<string, Relation>()
  for (const r of rels) {
    const id = `${r.schema}.${r.name}`
    const cols = byRel.get(r.oid) ?? []
    const policies: Policy[] = r.policies ?? []
    relations.set(id, {
      id,
      schema: r.schema,
      name: r.name,
      kind: ({ r: 'table', p: 'table', v: 'view', m: 'materialized view', f: 'foreign table' } as const)[r.kind as 'r'],
      exposed: exposed.includes(r.schema),
      fromExtension: r.from_extension,
      isPartition: r.is_partition,
      ignoresSameValue: triggers.some((t) => t.rel === id && t.fn_name === 'suppress_redundant_updates_trigger'),
      definition: r.definition,
      rls: r.rls,
      securityInvoker: r.security_invoker,
      updatable: { insert: !!(r.updatable & 8), update: !!(r.updatable & 4), delete: !!(r.updatable & 16) },
      columns: cols.map((c) => ({
        name: c.name,
        type: c.type,
        base: c.base,
        notNull: c.not_null,
        hasDefault: c.has_default,
        identity: c.identity,
        generated: c.generated,
        maxLen: c.max_len,
        enumValues: c.enum_values,
        select: { anon: c.anon_s, authenticated: c.auth_s },
        insert: { anon: c.anon_i, authenticated: c.auth_i },
        update: { anon: c.anon_u, authenticated: c.auth_u },
      })),
      primaryKey: r.primary_key ?? [],
      foreignKeys: r.foreign_keys ?? [],
      checks: [
        ...(r.checks ?? []).map((k: any) => ({ ...k, columns: k.columns ?? [] })),
        ...cols.flatMap((c) => (c.domain_checks ?? []).map((k: any) => ({ ...k, columns: [c.name] }))),
      ],
      policies,
      policyText: expand(policies.map((p) => `${p.using ?? ''} ${p.check ?? ''}`).join('\n')),
      callsOut: false,
      grants: {
        select: { anon: r.anon_s, authenticated: r.auth_s },
        insert: { anon: r.anon_i, authenticated: r.auth_i },
        update: { anon: r.anon_u, authenticated: r.auth_u },
        delete: { anon: r.anon_d, authenticated: r.auth_d },
      },
    })
  }

  // A trigger can also call out indirectly, by writing to another table whose trigger does.
  const triggerText = triggers.map((t) => ({ rel: t.rel as string, text: expand(`${t.fn_schema}.${t.fn_name} ${t.source}`) }))
  const outgoing = new Set<string>()
  for (let grew = true; grew; ) {
    grew = false
    for (const t of triggerText) {
      if (outgoing.has(t.rel)) continue
      const viaTable = [...outgoing].some((o) => mentions(t.text, o.slice(o.indexOf('.') + 1)))
      if (CALLS_OUT.test(t.text) || viaTable) {
        outgoing.add(t.rel)
        grew = true
      }
    }
  }
  for (const id of outgoing) {
    const r = relations.get(id)
    if (r) r.callsOut = true
  }
  return { relations, signUpCallsOut: outgoing.has('auth.users') }
}
