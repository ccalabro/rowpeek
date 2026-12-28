import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

export interface JournalEntry {
  schema: string
  table: string
  /** Column values that identify only rows made by this run. */
  match: Record<string, unknown>
}

export interface JournalData {
  runId: string
  target: string
  pid: number
  host: string
  startedAt: string
  users: string[]
  emails: string[]
  entries: JournalEntry[]
  /** Row count and content hash of every app table before the run. */
  baseline: Record<string, string>
}

const dir = () => join(homedir(), '.rowpeek')

/**
 * Written to disk before anything is created, so a run that dies can still be cleaned up.
 * Holds ids and table names. Never keys or passwords.
 */
export class Journal {
  private constructor(readonly data: JournalData) {}

  static start(runId: string, target: string, baseline: Record<string, string>): Journal {
    const j = new Journal({ runId, target, pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), users: [], emails: [], entries: [], baseline })
    j.save()
    return j
  }

  /** Journals left by earlier runs against this target. */
  static pending(target: string): Journal[] {
    let files: string[]
    try {
      files = readdirSync(dir()).filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
    return files
      .map((f) => new Journal(JSON.parse(readFileSync(join(dir(), f), 'utf8'))))
      .filter((j) => j.data.target === target)
  }

  get running(): boolean {
    if (this.data.host !== hostname() || this.data.pid === process.pid) return false
    try {
      process.kill(this.data.pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  /** Returns false when it was already recorded. */
  add(entry: JournalEntry): boolean {
    const key = JSON.stringify(entry)
    if (this.data.entries.some((e) => JSON.stringify(e) === key)) return false
    this.data.entries.push(entry)
    this.save()
    return true
  }

  /** Forgets a row that turned out not to be created, so cleanup can never touch a later one with its key. */
  drop(entry: JournalEntry): void {
    const key = JSON.stringify(entry)
    this.data.entries = this.data.entries.filter((e) => JSON.stringify(e) !== key)
    this.save()
  }

  addEmail(email: string): void {
    this.data.emails.push(email)
    this.save()
  }

  addUser(id: string): void {
    this.data.users.push(id)
    this.save()
  }

  private path = () => join(dir(), `${this.data.runId}.json`)

  save(): void {
    mkdirSync(dir(), { recursive: true, mode: 0o700 })
    const tmp = `${this.path()}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 })
    renameSync(tmp, this.path())
  }

  remove(): void {
    rmSync(this.path(), { force: true })
  }
}
