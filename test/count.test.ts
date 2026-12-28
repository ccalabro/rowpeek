import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Report } from '../src/check.js'
import { sendCount, setCounting } from '../src/count.js'
// @ts-expect-error plain JavaScript, deployed as it is
import { handler } from '../site/api/count.js'

process.env.HOME = mkdtempSync(join(tmpdir(), 'apc-count-'))

const report = { target: { kind: 'local', id: 'local:1' }, tables: [{ table: 'public.secret_table' }], totals: { leaking: 1, protected: 2, notTested: 3 } } as unknown as Report

describe('usage count', () => {
  it('sends nothing until turned on, then only a random number and totals, once a day', async () => {
    const bodies: string[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (d) => (body += d)).on('end', () => {
        bodies.push(body)
        res.writeHead(204).end()
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
    const send = (today: string, env: Record<string, string> = {}) => sendCount(report, { url, env, today, folder: '/home/someone/my-app' })
    try {
      assert.equal(await send('2030-01-01'), false)
      setCounting(false)
      assert.equal(await send('2030-01-01'), false)
      setCounting(true)
      assert.equal(await send('2030-01-01', { CI: 'true' }), false)
      assert.equal(bodies.length, 0)
      assert.equal(await send('2030-01-01'), true)
      assert.equal(await send('2030-01-01'), false)
      assert.equal(await send('2030-01-02'), true)
      const [a, b] = bodies.map((x) => JSON.parse(x))
      assert.deepEqual(Object.keys(a).sort(), ['leaking', 'notTested', 'project', 'protected'])
      assert.match(a.project, /^[0-9a-f]{32}$/)
      assert.equal(a.project, b.project)
      assert.doesNotMatch(bodies.join(), /secret_table|my-app|local/)
    } finally {
      server.close()
    }
  })

  it('counts projects and return days on the server, and rejects anything else', async () => {
    const saved = new Set<string>()
    let day = '2030-01-01'
    const api = handler({ put: async (path: string) => void saved.add(path), list: async () => ({ blobs: [...saved].map((pathname) => ({ pathname })), hasMore: false }) }, () => day)
    const post = (body: unknown) => api.POST(new Request('http://x/api/count', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }))
    const run = (c: string) => ({ project: c.repeat(32), leaking: 0, protected: 1, notTested: 0 })
    for (const c of ['a', 'a', 'b']) assert.equal((await post(run(c))).status, 204)
    assert.equal((await post(run('0'))).status, 204)
    assert.equal((await post(run('f'))).status, 204)
    day = '2030-01-02'
    await post(run('a'))
    for (const bad of ['nonsense', 'null', { ...run('c'), project: '../../x' }, { ...run('c'), leaking: -1 }]) assert.equal((await post(bad)).status, 400)
    assert.equal((await post('x'.repeat(400))).status, 413)
    assert.deepEqual(await (await api.GET()).json(), { projectsChecked: 2, checkedAgainOnAnotherDay: 1 })
  })
})
