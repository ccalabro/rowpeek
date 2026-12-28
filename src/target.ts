import { Refused, registerSecret } from './errors.js'

export interface PgAddress {
  host: string
  port: number
  user: string
  password: string
  database: string
}

export interface Target {
  kind: 'local' | 'hosted'
  /** Stable name for the project, used in reports and the journal. */
  id: string
  apiUrl: string
  publishableKey: string
  secretKey: string
  /** True only for a local stack that uses the Supabase CLI's fixed development keys. */
  devStack: boolean
  pg?: PgAddress
  projectRef?: string
  accessToken?: string
}

/**
 * The Supabase CLI gives every local stack these same fixed keys and prints them on
 * `supabase start`. They are public constants, not anyone's secret.
 */
export const LOCAL_DEV = {
  publishable: 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH',
  secret: 'sb_secret_N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz',
  /** Older CLI versions: every key is issued by this name with this exact expiry. */
  issuer: 'supabase-demo',
  expires: 1983812996,
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
export const isLoopback = (host: string) => LOOPBACK.has(host.toLowerCase())

type Env = Record<string, string | undefined>
const val = (env: Env, ...names: string[]) => {
  for (const n of names) {
    const v = env[n]?.trim()
    if (v) return v
  }
  return undefined
}

function jwtClaims(key: string): { ref?: string; iss?: string; role?: string; exp?: number } | null {
  const part = key.split('.')[1]
  if (!key.startsWith('eyJ') || !part) return null
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

function isOldDevKey(key: string): boolean {
  const c = jwtClaims(key)
  return c?.iss === LOCAL_DEV.issuer && c.exp === LOCAL_DEV.expires
}

/** Older keys name their project and role. Newer keys carry neither, so there is nothing to compare. */
function checkKeys(publishable: string, secret: string, ref: string | undefined): void {
  const pub = jwtClaims(publishable)
  const sec = jwtClaims(secret)
  if (publishable.startsWith('sb_secret_') || pub?.role === 'service_role')
    throw new Refused('SUPABASE_PUBLISHABLE_KEY holds a secret key. Put the publishable (or anon) key there.')
  if (secret.startsWith('sb_publishable_') || sec?.role === 'anon')
    throw new Refused('SUPABASE_SECRET_KEY holds a publishable key. Put the secret (or service_role) key there.')
  for (const c of [pub, sec]) {
    if (!c?.ref) continue
    if (!ref) throw new Refused('The keys in the environment belong to a hosted project, but the target is your local one. Unset them, or pass --project-ref.')
    if (c.ref !== ref) throw new Refused('A key in the environment belongs to a different project than --project-ref.')
  }
}

export function parseLocalPg(raw: string): PgAddress {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Refused('SUPABASE_DB_URL is not a valid database address.')
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Refused('SUPABASE_DB_URL must start with postgresql://.')
  // Connection strings may name a second host in their options, which would win over the first.
  if (u.search) throw new Refused('SUPABASE_DB_URL must not have options after "?".')
  if (!isLoopback(u.hostname)) throw new Refused('SUPABASE_DB_URL does not point to this computer. For a hosted project, use --project-ref.')
  const password = decodeURIComponent(u.password)
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || 5432),
    user: decodeURIComponent(u.username) || 'postgres',
    password,
    database: decodeURIComponent(u.pathname.slice(1)) || 'postgres',
  }
}

/** Off until the hosted path has been proven on a real project. */
export const hostedEnabled = (env: Env) => env.ROWPEEK_EXPERIMENTAL_HOSTED === '1'

export function resolveTarget(env: Env, projectRef?: string): Target {
  const publishable = val(env, 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_ANON_KEY')
  const secret = val(env, 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY')
  const accessToken = val(env, 'SUPABASE_ACCESS_TOKEN')
  for (const s of [publishable, secret, accessToken]) registerSecret(s)

  if (projectRef !== undefined) {
    if (!hostedEnabled(env))
      throw new Refused('Hosted projects are not supported yet: that path has not been tried on a real one. Check your local Supabase instead.')
    if (!/^[a-z]{20}$/.test(projectRef)) throw new Refused('--project-ref must be the 20-letter project reference, not a web address.')
    const missing = [
      !accessToken && 'SUPABASE_ACCESS_TOKEN',
      !publishable && 'SUPABASE_PUBLISHABLE_KEY',
      !secret && 'SUPABASE_SECRET_KEY',
    ].filter(Boolean)
    if (missing.length) throw new Refused(`A hosted project needs these environment variables: ${missing.join(', ')}.`)
    checkKeys(publishable!, secret!, projectRef)
    return {
      kind: 'hosted',
      id: projectRef,
      apiUrl: `https://${projectRef}.supabase.co`,
      publishableKey: publishable!,
      secretKey: secret!,
      devStack: false,
      projectRef,
      accessToken: accessToken!,
    }
  }

  const rawUrl = val(env, 'SUPABASE_URL') ?? 'http://127.0.0.1:54321'
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Refused('SUPABASE_URL is not a valid address.')
  }
  if (!isLoopback(url.hostname) || !/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new Refused('SUPABASE_URL does not point to this computer. This tool never checks a web address. For a hosted test project of yours, use --project-ref; otherwise unset SUPABASE_URL.')

  const pg = parseLocalPg(val(env, 'SUPABASE_DB_URL') ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres')
  if (pg.password !== 'postgres') registerSecret(pg.password)
  const publishableKey = publishable ?? LOCAL_DEV.publishable
  const secretKey = secret ?? LOCAL_DEV.secret
  checkKeys(publishableKey, secretKey, undefined)
  return {
    kind: 'local',
    id: `local:${url.port || 80}:${pg.port}/${pg.database}`,
    apiUrl: url.origin,
    publishableKey,
    secretKey,
    devStack: secretKey === LOCAL_DEV.secret || isOldDevKey(secretKey),
    pg,
  }
}
