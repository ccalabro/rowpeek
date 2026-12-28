import pg from 'pg'
import { CheckError, Refused, messageOf } from './errors.js'
import type { Target } from './target.js'

export type Row = Record<string, any>

export class DbError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly constraint?: string,
    readonly column?: string,
  ) {
    super(message)
  }
}

/** Database access as the project owner. Each call is one statement in its own transaction. */
export interface Db {
  query(sql: string, params?: unknown[]): Promise<Row[]>
  close(): Promise<void>
}

function toDbError(e: any): DbError {
  const message = messageOf(e)
  return new DbError(
    message,
    e?.code ?? /\b(?:ERROR|FATAL):\s+([0-9A-Z]{5}):/.exec(message)?.[1],
    e?.constraint ?? /constraint "([^"]+)"/.exec(message)?.[1],
    e?.column ?? /column "([^"]+)"/.exec(message)?.[1],
  )
}

export async function connectLocal(target: Target): Promise<Db> {
  const { host, port, user, password, database } = target.pg!
  const client = new pg.Client({ host, port, user, password, database, ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 30000 })
  client.on('error', () => {})
  try {
    await client.connect()
  } catch (e) {
    throw new CheckError(`Could not reach the local database (${messageOf(e)}). Is Supabase running? Try: supabase start`)
  }
  return {
    async query(sql, params = []) {
      try {
        return (await client.query(sql, params)).rows
      } catch (e) {
        throw toDbError(e)
      }
    },
    close: () => client.end(),
  }
}

export const MANAGEMENT_API = 'https://api.supabase.com'

/** Hosted projects go through Supabase's own account API, so the account token is what proves access. */
export async function connectHosted(target: Target, base = MANAGEMENT_API): Promise<Db> {
  const headers = { Authorization: `Bearer ${target.accessToken}`, 'Content-Type': 'application/json' }
  const url = `${base}/v1/projects/${target.projectRef}`
  const call = async (path: string, init: RequestInit) => {
    try {
      return await fetch(url + path, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(60000) })
    } catch (e) {
      throw new CheckError(`Could not reach the Supabase account API (${messageOf(e)}).`)
    }
  }
  const res = await call('', { method: 'GET' })
  if ([401, 403, 404].includes(res.status)) throw new Refused('Your Supabase account token cannot open this project, so the tool cannot confirm it is yours.')
  if (!res.ok) throw new CheckError(`The Supabase account API answered ${res.status} when asked about this project.`)
  const project = (await res.json()) as { id?: string; ref?: string }
  if (project.ref !== target.projectRef && project.id !== target.projectRef) throw new Refused('Supabase returned a different project than the one asked for.')
  return {
    async query(sql, params = []) {
      const r = await call('/database/query', { method: 'POST', body: JSON.stringify({ query: sql, parameters: params }) })
      const body: any = await r.json().catch(() => null)
      if (!r.ok) throw toDbError({ message: String(body?.message ?? `HTTP ${r.status}`) })
      if (!Array.isArray(body)) throw new CheckError('The Supabase account API returned an unexpected answer.')
      return body
    },
    close: async () => {},
  }
}
