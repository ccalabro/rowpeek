import { mentions, type Catalog, type Column, type ForeignKey, type Relation } from './catalog.js'

export interface OwnerColumn {
  name: string
  kind: 'id' | 'email'
}

/** How the tool knows which user a row belongs to. */
export type Ownership =
  | { how: 'direct'; column: OwnerColumn; all: OwnerColumn[] }
  | { how: 'parent'; fk: ForeignKey; parent: Relation }
  | { how: 'member'; via: Relation; fk: ForeignKey }

const ID_NAMES = new Set(['userid', 'useruuid', 'useruid', 'uid', 'ownerid', 'owner', 'authorid', 'createdby', 'creatorid', 'profileid', 'authid', 'authuserid', 'supabaseuserid', 'accountownerid'])
const EMAIL_NAMES = new Set(['useremail', 'owneremail', 'accountemail', 'createdbyemail'])
/** Best first. The people a row is sent or assigned to are the last choice. */
const PREFERENCE = [/^(user|auth|profile|account)/i, /own/i, /(author|creat|sender|from)/i]
const LAST = /(recipient|receiver|assign|invite|approv|review|updated|modified|^to_)/i
const PEOPLE_TABLE = /^(users?|profiles?|user_?profiles?|accounts?|members?)$/i
const MEMBERSHIP = /(member|team|org|workspace|participant|collaborat|access|tenant|household|company_user|user_role)/i

const norm = (s: string) => s.toLowerCase().replace(/[_\s-]/g, '')
export const isText = (c: Column) => ['text', 'varchar', 'bpchar', 'citext'].includes(c.base)

/** Policies as plain text, with the many ways of writing "the current user" reduced to one word each. */
function plainPolicies(rel: Relation): string {
  return rel.policies
    .map((p) => `${p.using ?? ''} ; ${p.check ?? ''}`)
    .join(' ; ')
    .replace(/::(text|uuid|character varying)/g, '')
    .replace(/auth\.uid\(\)|\(?auth\.jwt\(\)\s*->>\s*'sub'\)?/gi, ' CURRENT_ID ')
    .replace(/auth\.email\(\)|\(?auth\.jwt\(\)\s*->>\s*'email'\)?/gi, ' CURRENT_EMAIL ')
    .replace(/\(\s*SELECT\s+\(?\s*(CURRENT_ID|CURRENT_EMAIL)\s*\)?\s+AS\s+"?[\w?]+"?\s*\)/gi, ' $1 ')
    .replace(/[()]/g, ' ')
}

function comparedWithUser(rel: Relation, col: string, kind: 'id' | 'email'): boolean {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const c = `("?${esc(rel.name)}"?\\.)?"?${esc(col)}"?`
  const who = kind === 'id' ? 'CURRENT_ID' : 'CURRENT_EMAIL'
  return new RegExp(`(^|[^\\w."])${c}\\s*=\\s*${who}|${who}\\s*=\\s*${c}(?![\\w".])`).test(plainPolicies(rel))
}

const rank = (name: string) => {
  if (LAST.test(name)) return 9
  const i = PREFERENCE.findIndex((p) => p.test(name))
  return i < 0 ? 5 : i
}

function directColumns(rel: Relation, identity: Set<string>): OwnerColumn[] {
  const found: OwnerColumn[] = []
  for (const c of rel.columns) {
    const fk = rel.foreignKeys.find((f) => f.columns.length === 1 && f.columns[0] === c.name)
    if (fk) {
      if ((fk.ref === 'auth.users' && fk.refColumns[0] === 'id') || identity.has(`${fk.ref}.${fk.refColumns[0]}`)) found.push({ name: c.name, kind: 'id' })
      continue
    }
    if (!(c.base === 'uuid' || isText(c)) || c.generated) continue
    if (comparedWithUser(rel, c.name, 'id') || ID_NAMES.has(norm(c.name))) found.push({ name: c.name, kind: 'id' })
    else if (isText(c) && (comparedWithUser(rel, c.name, 'email') || EMAIL_NAMES.has(norm(c.name)))) found.push({ name: c.name, kind: 'email' })
    else if (c.base === 'uuid' && rel.primaryKey.length === 1 && rel.primaryKey[0] === c.name && PEOPLE_TABLE.test(rel.name)) found.push({ name: c.name, kind: 'id' })
  }
  return found.sort((a, b) => (a.kind === b.kind ? rank(a.name) - rank(b.name) : a.kind === 'id' ? -1 : 1))
}

export function resolveOwnership(catalog: Catalog): Map<string, Ownership> {
  const tables = [...catalog.relations.values()].filter((r) => r.kind === 'table' && !r.fromExtension)
  const direct = new Map<string, OwnerColumn[]>()
  // Tables whose key is itself a user id, such as profiles. Links to them are links to a user.
  const identity = new Set<string>()
  for (let size = -1; size !== identity.size; ) {
    size = identity.size
    for (const t of tables) {
      const cols = directColumns(t, identity)
      direct.set(t.id, cols)
      const pk = t.primaryKey[0]
      if (t.primaryKey.length === 1 && cols.some((c) => c.kind === 'id' && c.name === pk)) identity.add(`${t.id}.${pk}`)
    }
  }

  const out = new Map<string, Ownership>()
  for (const t of tables) {
    const cols = direct.get(t.id)!
    if (cols[0]) out.set(t.id, { how: 'direct', column: cols[0], all: cols })
  }
  // Shared things such as teams: a second table says who belongs to them.
  for (const m of tables) {
    const own = out.get(m.id)
    if (own?.how !== 'direct') continue
    for (const fk of m.foreignKeys) {
      const x = catalog.relations.get(fk.ref)
      if (!x || x.kind !== 'table' || x.id === m.id || out.has(x.id)) continue
      if (own.all.some((c) => fk.columns.includes(c.name))) continue
      if (MEMBERSHIP.test(m.name) || mentions(x.policyText, m.name)) out.set(x.id, { how: 'member', via: m, fk })
    }
  }
  for (let grew = true; grew; ) {
    grew = false
    for (const t of tables) {
      if (out.has(t.id)) continue
      const links = t.foreignKeys
        .filter((f) => f.ref !== t.id && out.has(f.ref))
        .sort((a, b) => linkRank(t, a) - linkRank(t, b))
      const fk = links[0]
      if (!fk) continue
      out.set(t.id, { how: 'parent', fk, parent: catalog.relations.get(fk.ref)! })
      grew = true
    }
  }
  return out
}

function linkRank(t: Relation, fk: ForeignKey): number {
  const required = fk.columns.every((c) => t.columns.find((x) => x.name === c)?.notNull)
  return (mentions(t.policyText, fk.columns[0]!) ? 0 : 2) + (required ? 0 : 1)
}
