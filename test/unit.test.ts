import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redact, Refused } from '../src/errors.js'
import { filterFor } from '../src/probe.js'
import { literalsFor } from '../src/sample.js'
import { LOCAL_DEV, parseLocalPg, resolveTarget } from '../src/target.js'

const jwt = (claims: object) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
const ref = 'abcdefghijklmnopqrst'
const hosted = { ROWPEEK_EXPERIMENTAL_HOSTED: '1', SUPABASE_ACCESS_TOKEN: 'sbp_token123456', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x1234567', SUPABASE_SECRET_KEY: 'sb_secret_x1234567' }

describe('what may be checked', () => {
  it('defaults to the local stack', () => {
    const t = resolveTarget({})
    assert.equal(t.kind, 'local')
    assert.equal(t.devStack, true)
  })

  it('never accepts a web address', () => {
    for (const url of ['https://myapp.com', `https://${ref}.supabase.co`, 'http://192.168.1.10:54321', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com', 'http://user:pw@localhost:54321', 'ftp://localhost'])
      assert.throws(() => resolveTarget({ SUPABASE_URL: url }), Refused, url)
    assert.throws(() => resolveTarget({}, 'https://myapp.com'), Refused)
  })

  it('never accepts a remote database', () => {
    for (const url of [`postgresql://postgres:x@db.${ref}.supabase.co:5432/postgres`, 'postgresql://postgres:x@localhost:5432/postgres?host=db.example.com', 'http://localhost'])
      assert.throws(() => parseLocalPg(url), Refused, url)
  })

  it('treats a local stack with its own keys like a live one', () => {
    assert.equal(resolveTarget({ SUPABASE_SECRET_KEY: 'sb_secret_own_key_1234' }).devStack, false)
    assert.equal(resolveTarget({ SUPABASE_SECRET_KEY: jwt({ iss: 'supabase-demo', exp: 1, role: 'service_role' }) }).devStack, false)
    assert.equal(resolveTarget({ SUPABASE_SECRET_KEY: LOCAL_DEV.secret }).devStack, true)
  })

  it('keeps hosted projects off until they are proven', () => {
    assert.throws(() => resolveTarget({ ...hosted, ROWPEEK_EXPERIMENTAL_HOSTED: undefined }, ref), /not supported yet/)
  })

  it('builds hosted addresses from the reference only', () => {
    const t = resolveTarget({ ...hosted, SUPABASE_URL: 'https://evil.com' }, ref)
    assert.equal(t.apiUrl, `https://${ref}.supabase.co`)
    assert.equal(t.devStack, false)
  })

  it('needs the account token for a hosted project', () => {
    assert.throws(() => resolveTarget({ ...hosted, SUPABASE_ACCESS_TOKEN: '' }, ref), /SUPABASE_ACCESS_TOKEN/)
  })

  it('rejects keys from another project, and swapped keys', () => {
    assert.throws(() => resolveTarget({ ...hosted, SUPABASE_SECRET_KEY: jwt({ ref: 'zzzzzzzzzzzzzzzzzzzz', role: 'service_role' }) }, ref), Refused)
    assert.throws(() => resolveTarget({ SUPABASE_SECRET_KEY: jwt({ ref, role: 'service_role' }) }), Refused)
    assert.throws(() => resolveTarget({ ...hosted, SUPABASE_PUBLISHABLE_KEY: 'sb_secret_oops1234' }, ref), Refused)
  })
})

describe('output', () => {
  it('removes keys, tokens and passwords', () => {
    const out = redact(`sb_secret_abcdefgh sbp_123456789 ${jwt({ role: 'service_role' })} postgresql://postgres:hunter22@localhost/db`)
    assert.doesNotMatch(out, /abcdefgh|123456789|eyJ|hunter22/)
  })
})

describe('helpers', () => {
  it('reads the values rules compare with', () => {
    assert.deepEqual(literalsFor("(status = 'open'::text) OR (status = ANY (ARRAY['a'::text, 'b'::text]))", 'status').sort(), ['a', 'b', 'open'])
    assert.deepEqual(literalsFor('(qty > 5)', 'qty'), ['5'])
  })
  it('limits requests to our own row', () => {
    assert.equal(filterFor({ id: 'a b&c', 'Odd Name': 1 }), 'id=eq.a%20b%26c&%22Odd%20Name%22=eq.1')
  })
})
