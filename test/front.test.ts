import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { connectHosted } from '../src/db.js'
import { Refused } from '../src/errors.js'
import { createServer as mcp } from '../src/mcp.js'
import { resolveTarget } from '../src/target.js'

const ref = 'abcdefghijklmnopqrst'
const env = { ROWPEEK_EXPERIMENTAL_HOSTED: '1', SUPABASE_ACCESS_TOKEN: 'sbp_token123456', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x1234567', SUPABASE_SECRET_KEY: 'sb_secret_x1234567' }

/** A stand-in for Supabase's account API that answers the project lookup. */
async function account(status: number, body: object, f: (base: string, seen: string[]) => Promise<void>) {
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await f(`http://127.0.0.1:${(server.address() as { port: number }).port}`, seen)
  } finally {
    server.close()
  }
}

describe('hosted projects', () => {
  it('are refused when the account token cannot open them', async () => {
    for (const status of [401, 403, 404])
      await account(status, {}, async (base, seen) => {
        await assert.rejects(connectHosted(resolveTarget(env, ref), base), Refused)
        assert.deepEqual(seen, [`GET /v1/projects/${ref} Bearer sbp_token123456`])
      })
  })

  it('are refused when the answer is about another project', async () => {
    await account(200, { ref: 'zzzzzzzzzzzzzzzzzzzz' }, async (base) => {
      await assert.rejects(connectHosted(resolveTarget(env, ref), base), Refused)
    })
  })
})

describe('MCP server', () => {
  const connect = async (vars: Record<string, string>) => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '0' })
    await Promise.all([mcp(vars).connect(a), client.connect(b)])
    return client
  }

  it('offers no way to pass a key or a web address', async () => {
    const { tools } = await (await connect({})).listTools()
    for (const t of tools) assert.deepEqual([t.annotations?.readOnlyHint, t.annotations?.openWorldHint], [false, false], `${t.name} writes, and only locally`)
    assert.deepEqual(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]), [['check_privacy', ['project_ref', 'public_tables']], ['clean_up', ['project_ref']]])
  })

  it('refuses a hosted project instead of checking the local one', async () => {
    const r = (await (await connect({})).callTool({ name: 'check_privacy', arguments: { project_ref: ref } })) as { isError?: boolean; content: { text: string }[] }
    assert.equal(r.isError, true)
    assert.match(r.content[0]!.text, /not supported yet/)
  })

  it('refuses a web address and does not echo keys', async () => {
    const client = await connect({ SUPABASE_URL: 'https://someone-elses-app.com', SUPABASE_SECRET_KEY: 'sb_secret_do_not_show_me' })
    const r = (await client.callTool({ name: 'check_privacy', arguments: {} })) as { isError?: boolean; content: { text: string }[] }
    assert.equal(r.isError, true)
    assert.match(r.content[0]!.text, /^Refused:/)
    assert.doesNotMatch(JSON.stringify(r), /do_not_show_me/)
  })
})
