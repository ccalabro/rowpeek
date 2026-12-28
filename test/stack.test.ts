import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { cleanUpEarlierRuns, openTarget, runCheck, type Report } from '../src/check.js'
import { fingerprint } from '../src/cleanup.js'
import { Refused } from '../src/errors.js'
import { resolveTarget } from '../src/target.js'

// Needs a running local Supabase: supabase start
const here = fileURLToPath(new URL('.', import.meta.url))
const root = join(here, '..')
// Journals go to a throwaway home, never the developer's own.
process.env.HOME = mkdtempSync(join(tmpdir(), 'apc-home-'))

const target = resolveTarget({})
const admin = new pg.Client({ host: '127.0.0.1', port: 54322, user: 'postgres', password: 'postgres', database: 'postgres' })

async function reset(sql: string) {
  await admin.query(`drop schema public cascade; create schema public;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    delete from auth.users;`)
  await admin.query(sql)
  await admin.query(`create table public.apc_ready_${Date.now()} ()`)
  const marker = (await admin.query(`select relname from pg_class where relname like 'apc_ready_%'`)).rows[0].relname
  await admin.query(`notify pgrst, 'reload schema'`)
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${target.apiUrl}/rest/v1/${marker}`, { headers: { apikey: target.publishableKey } })
    if (r.ok) break
    await new Promise((res) => setTimeout(res, 100))
  }
  await admin.query(`drop table public.${marker}`)
  await admin.query(`notify pgrst, 'reload schema'`)
  await new Promise((res) => setTimeout(res, 500))
}

const snapshot = async () => {
  const db = await openTarget(target)
  try {
    const users = await db.query('select count(*)::int as n from auth.users')
    return { users: users[0]!.n, tables: await fingerprint(db) }
  } finally {
    await db.close()
  }
}

function expectations(sql: string) {
  return [...sql.matchAll(/^-- expect (\S+) (leaking|protected|not tested) ?(\S*)$/gm)].map((m) => ({ table: m[1]!, verdict: m[2]!, actions: m[3] ? m[3].split(',').sort() : [] }))
}

const summary = (report: Report) => JSON.stringify(report.tables.map((t) => ({ t: t.table, v: t.verdict, l: t.leaks.map((l) => `${l.who}:${l.action}`), n: t.notTested })), null, 1)

before(() => admin.connect())
after(async () => {
  await reset('select 1')
  await admin.end()
})

describe('sample apps', () => {
  for (const file of readdirSync(join(here, 'apps')).sort()) {
    it(file, async () => {
      const sql = readFileSync(join(here, 'apps', file), 'utf8')
      await reset(sql)
      const earlier = await snapshot()
      const report = await runCheck(target)
      for (const want of expectations(sql)) {
        const got = report.tables.find((t) => t.table === want.table)
        assert.ok(got, `${want.table} missing\n${summary(report)}`)
        assert.equal(got.verdict, want.verdict, `${want.table}\n${summary(report)}`)
        assert.deepEqual([...new Set(got.leaks.map((l) => l.action))].sort(), want.actions, `${want.table}\n${summary(report)}`)
      }
      assert.deepEqual(report.cleanup, { verified: true, problems: [] })
      assert.deepEqual(await snapshot(), earlier, 'the database must be exactly as before')

      // The suggested SQL must run, and must close what was found.
      const fixes = report.tables.flatMap((t) => (t.fix ? [t.fix] : []))
      if (!fixes.length) return
      await reset(`${sql}\n${fixes.join('\n')}`)
      const again = await runCheck(target)
      assert.deepEqual(again.tables.flatMap((t) => t.leaks.map((l) => `${t.table} ${l.who} ${l.action}`)), [], `leaks left after the fix\n${fixes.join('\n')}\n${summary(again)}`)
      assert.equal(again.cleanup.verified, true)
    })
  }
})

describe('safety', () => {
  const todos = readFileSync(join(here, 'apps', 'leak01-no-rls.sql'), 'utf8')

  it('refuses a project that holds a real user, and writes nothing', async () => {
    await reset(todos)
    await admin.query(`insert into auth.users (instance_id, id, aud, role, email) values ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated', 'real.person@example.com')`)
    const earlier = await snapshot()
    await assert.rejects(runCheck({ ...target, devStack: false }), Refused)
    assert.deepEqual(await snapshot(), earlier)
  })

  it('refuses a project with user rows even when it has no users', async () => {
    await reset(`create table rows_without_accounts (id serial primary key, user_id uuid not null); insert into rows_without_accounts (user_id) values (gen_random_uuid());`)
    const earlier = await snapshot()
    await assert.rejects(runCheck({ ...target, devStack: false }), Refused)
    assert.deepEqual(await snapshot(), earlier)
  })

  it('refuses a project with people in it that the tool cannot link to an account', async () => {
    await reset(`create table waitlist (id serial primary key, email text not null); insert into waitlist (email) values ('someone@example.com');`)
    await assert.rejects(runCheck({ ...target, devStack: false }), Refused)
  })

  it('leaves rows that were there before', async () => {
    await reset(todos)
    await admin.query(`insert into auth.users (instance_id, id, aud, role, email) values ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'seed@example.com');
      insert into todos (user_id, title) values ('11111111-1111-1111-1111-111111111111', 'keep me');`)
    const earlier = await snapshot()
    const report = await runCheck(target)
    assert.equal(report.cleanup.verified, true)
    assert.deepEqual(await snapshot(), earlier)
  })

  // Seed files often use fixed ids, which leaves the id counter pointing at rows that exist.
  const seeded: Record<string, string> = {
    'serial ids': `create table products (id serial primary key, name text not null); create table stock (id serial primary key, product_id int not null references products(id) on delete cascade);
      create table orders (id serial primary key, user_id uuid not null references auth.users(id), product_id int not null references products(id));
      insert into products values (1, 'A'), (2, 'B'); insert into stock values (1, 1), (2, 1);`,
    'identity ids': `create table lists (id int generated always as identity primary key, name text not null);
      create table items (id int generated always as identity primary key, user_id uuid not null references auth.users(id), list_id int not null references lists(id));
      insert into lists overriding system value values (1, 'Inbox'), (2, 'Done');`,
    'text keys': `create table countries (code text primary key check (code ~ '^[A-Z]{2}$'), name text not null);
      create table addresses (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), country text not null references countries(code));
      insert into countries values ('US', 'United States'), ('AR', 'Argentina');`,
  }
  for (const [name, sql] of Object.entries(seeded))
    it(`never touches seeded rows: ${name}`, async () => {
      await reset(sql)
      const earlier = await snapshot()
      const report = await runCheck(target)
      assert.deepEqual(report.cleanup, { verified: true, problems: [] })
      assert.deepEqual(await snapshot(), earlier)
    })

  it('cleans up after being killed in the middle', async () => {
    await reset(`${todos} create table other (id int);`)
    const earlier = await snapshot()
    const child = spawn(process.execPath, ['--import', 'tsx', join(root, 'src/cli.ts')], { cwd: root, env: process.env, stdio: ['ignore', 'ignore', 'pipe'] })
    await new Promise<void>((resolve, reject) => {
      child.stderr!.on('data', (d) => {
        if (String(d).includes('Testing')) {
          child.kill('SIGKILL')
          resolve()
        }
      })
      child.on('exit', () => reject(new Error('finished before it could be killed')))
    })
    await new Promise((res) => setTimeout(res, 300))
    assert.notDeepEqual(await snapshot(), earlier, 'the killed run should have left something')
    // The developer keeps working before the next check.
    await admin.query(`create table later (id int); insert into later values (1); create table if not exists other (id int); insert into other values (1)`)
    await admin.query('drop table later')
    const db = await openTarget(target)
    const result = await cleanUpEarlierRuns(db, target)
    await db.close()
    assert.equal(result.verified, true, result.problems.join())
    assert.equal(result.warnings?.length, 1, 'the developer’s own change is mentioned, and does not block')
    await admin.query('delete from other')
    assert.deepEqual(await snapshot(), earlier)
    assert.equal((await runCheck(target)).cleanup.verified, true, 'the next check runs')
  })
})
