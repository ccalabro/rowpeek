import { CheckError, messageOf } from './errors.js'
import type { Target } from './target.js'

export interface ApiResult {
  status: number
  /** Error code from PostgREST or Postgres, when there is one. */
  code?: string
  message?: string
  hint?: string
  rows: unknown[] | null
}

export interface Actor {
  role: 'authenticated' | 'anon'
  token?: string
}

/** The project's public API, used exactly as the app's own front end would. */
export class Api {
  constructor(private readonly target: Target) {}

  private async send(path: string, init: { method: string; headers: Record<string, string>; body?: unknown }) {
    const res = await fetch(this.target.apiUrl + path, {
      method: init.method,
      headers: { 'Content-Type': 'application/json', ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      // A redirect could carry keys to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {}
    return { status: res.status, ok: res.ok, json }
  }

  /** Old-style keys are also sent as a bearer token. New-style keys must not be. */
  private keyHeaders(key: string): Record<string, string> {
    return key.startsWith('eyJ') ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key }
  }

  async createUser(email: string, password: string, runId: string): Promise<string> {
    const name = `Privacy check ${runId}`
    const r = await this.send('/auth/v1/admin/users', {
      method: 'POST',
      headers: this.keyHeaders(this.target.secretKey),
      body: {
        email,
        password,
        email_confirm: true,
        app_metadata: { rowpeek: runId },
        // Many apps copy these into a profile row when someone signs up.
        user_metadata: { name, full_name: name, display_name: name, first_name: 'Privacy', last_name: 'Check', username: email.split('@')[0], user_name: email.split('@')[0], avatar_url: 'https://example.com/a.png' },
      },
    }).catch((e) => {
      throw new CheckError(`Could not reach the project's API (${messageOf(e)}).`)
    })
    if (!r.ok || typeof r.json?.id !== 'string')
      throw new CheckError(`Could not create a temporary user (${r.status}: ${messageOf(r.json?.msg ?? r.json?.message ?? 'no details')}).`)
    return r.json.id
  }

  async deleteUser(id: string): Promise<boolean> {
    const r = await this.send(`/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: this.keyHeaders(this.target.secretKey) }).catch(() => null)
    return !!r?.ok
  }

  async signIn(email: string, password: string): Promise<string> {
    const r = await this.send('/auth/v1/token?grant_type=password', { method: 'POST', headers: this.keyHeaders(this.target.publishableKey), body: { email, password } })
    if (!r.ok || typeof r.json?.access_token !== 'string')
      throw new CheckError(`Could not sign in as a temporary user (${r.status}: ${messageOf(r.json?.msg ?? r.json?.message ?? 'no details')}). Email and password sign-in must be on in the test project.`)
    return r.json.access_token
  }

  async rest(actor: Actor, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', schema: string, table: string, query: string, body?: unknown): Promise<ApiResult> {
    const headers: Record<string, string> = this.keyHeaders(this.target.publishableKey)
    if (actor.token) headers.Authorization = `Bearer ${actor.token}`
    headers[method === 'GET' ? 'Accept-Profile' : 'Content-Profile'] = schema
    if (method !== 'GET') headers.Prefer = 'return=minimal'
    try {
      const r = await this.send(`/rest/v1/${encodeURIComponent(table)}${query ? `?${query}` : ''}`, { method, headers, body })
      return {
        status: r.status,
        code: r.json && !Array.isArray(r.json) ? r.json.code : undefined,
        message: r.json?.message,
        hint: r.json?.hint,
        rows: r.ok && Array.isArray(r.json) ? r.json : null,
      }
    } catch (e) {
      return { status: 0, code: 'network', message: messageOf(e), rows: null }
    }
  }

  /** PostgREST lists the schemas it serves when asked for one it does not. */
  async exposedSchemas(): Promise<string[]> {
    const r = await this.rest({ role: 'anon' }, 'GET', 'rowpeek_no_such_schema', 'x', '')
    const list = /exposed: (.+)$/.exec(r.hint ?? '')?.[1] ?? /one of the following: (.+)$/.exec(r.message ?? '')?.[1]
    if (r.code !== 'PGRST106' || !list)
      throw new CheckError(`Could not find out which tables the project's API serves (${r.status}${r.code ? ` ${r.code}` : ''}).`)
    return list.split(',').map((s) => s.trim())
  }
}
