import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Report } from './check.js'

/** The counting service in site/. Nothing is sent to it unless counting is turned on. */
export const COUNT_URL = 'https://rowpeek.vercel.app/api/count'

interface Settings {
  enabled?: boolean
  /** Keyed by a hash of the project folder, which stays on this computer. */
  projects: Record<string, { id: string; sent?: string }>
}

const file = () => join(homedir(), '.rowpeek', 'count', 'settings.json')

function load(): Settings {
  try {
    const s = JSON.parse(readFileSync(file(), 'utf8'))
    return { enabled: s.enabled, projects: s.projects ?? {} }
  } catch {
    return { projects: {} }
  }
}

function save(s: Settings): void {
  mkdirSync(join(file(), '..'), { recursive: true, mode: 0o700 })
  writeFileSync(file(), JSON.stringify(s), { mode: 0o600 })
}

/** True, false, or undefined when the person has not been asked. */
export const countChoice = (): boolean | undefined => load().enabled

export function setCounting(enabled: boolean): void {
  save({ ...load(), enabled })
}

export const EXPLANATION =
  'Counting is optional. It sends a random number for this project and how many tables were leaking, protected and not tested. No table names, code, keys or data.'

/**
 * Sends the totals, at most once a day for each project, only if the person turned counting on.
 * Never on CI, where every run would look like a new project. Failures are ignored.
 */
export async function sendCount(report: Report, options: { url?: string; folder?: string; env?: Record<string, string | undefined>; today?: string } = {}): Promise<boolean> {
  const url = options.url ?? COUNT_URL
  const env = options.env ?? process.env
  const settings = load()
  if (!url || settings.enabled !== true || env.CI || env.ROWPEEK_COUNT === '0') return false
  const key = createHash('sha256').update(`${options.folder ?? process.cwd()}|${report.target.id}`).digest('hex')
  const project = (settings.projects[key] ??= { id: randomBytes(16).toString('hex') })
  const today = options.today ?? new Date().toISOString().slice(0, 10)
  if (project.sent === today) return false
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: project.id, ...report.totals }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    })
    if (r.ok) project.sent = today
    save(settings)
    return r.ok
  } catch {
    save(settings)
    return false
  }
}
