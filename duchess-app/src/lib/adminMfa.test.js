/** @jest-environment node */
import { verifyAdministrativeMfa } from '../../server-lib/adminMfa.js'

const NOW = Date.parse('2026-12-04T12:00:00Z')
const VALID = '2026-12-05T12:00:00.123456+00:00'
const TOKEN = 'user.access.jwt'
const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_KEY: 'sb_secret_test',
  DUCHESS_SUPABASE_PUBLIC_KEY: 'sb_publishable_test',
}
function legacy(role) {
  return `a.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.c`
}
function response(data, status = 200) {
  return { status, json: async () => data }
}
function check(data, overrides = {}) {
  const fetchImpl = jest.fn(async () => response(data))
  const run = verifyAdministrativeMfa(TOKEN, { env: ENV, now: () => NOW, fetchImpl, ...overrides })
  return { run, fetchImpl }
}

test('sends the exact caller token using a separate public key and no RPC arguments', async () => {
  const { run, fetchImpl } = check(VALID)
  await expect(run).resolves.toEqual({ ok: true, expiresAt: '2026-12-05T12:00:00.123Z' })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(fetchImpl).toHaveBeenCalledWith('https://example.supabase.co/rest/v1/rpc/duchess_admin_mfa_expires_at', expect.objectContaining({
    method: 'POST', body: '{}', redirect: 'error', cache: 'no-store',
    headers: expect.objectContaining({ apikey: ENV.DUCHESS_SUPABASE_PUBLIC_KEY, Authorization: `Bearer ${TOKEN}` }),
  }))
  expect(JSON.stringify(fetchImpl.mock.calls[0])).not.toContain(ENV.SUPABASE_SERVICE_KEY)
})

test.each([null, '2026-12-04T12:00:00Z', '2026-12-03T12:00:00Z'])('denies expired or missing MFA (%p)', async data => {
  await expect(check(data).run).resolves.toMatchObject({ ok: false, statusCode: 403 })
})
test.each([[], {}, 1, true, 'Infinity', '2026-12-05', 'invalid', '2027-01-01T00:00:00Z'])('rejects malformed or implausible RPC response (%p)', async data => {
  await expect(check(data).run).resolves.toMatchObject({ ok: false, statusCode: 503 })
})
test.each([401, 403, 404, 500, 503])('denies upstream HTTP %i without returning details', async status => {
  const fetchImpl = jest.fn(async () => response(VALID, status))
  await expect(check(VALID, { fetchImpl }).run).resolves.toMatchObject({ ok: false, statusCode: 503 })
})
test('denies network rejection and invalid JSON', async () => {
  for (const fetchImpl of [async () => { throw Error('upstream detail') }, async () => ({ status: 200, json: async () => { throw Error('bad JSON') } })]) {
    await expect(check(VALID, { fetchImpl }).run).resolves.toEqual({ ok: false, statusCode: 503, message: 'Administrative authentication verification unavailable.' })
  }
})
test.each([undefined, '', 'sb_secret_test', 'arbitrary', legacy('service_role'), legacy('authenticated')])('refuses non-public or absent key (%p)', async key => {
  const { run, fetchImpl } = check(VALID, { env: { ...ENV, DUCHESS_SUPABASE_PUBLIC_KEY: key } })
  await expect(run).resolves.toMatchObject({ ok: false, statusCode: 503 })
  expect(fetchImpl).not.toHaveBeenCalled()
})
test('supports a legacy anon API key and loopback local Supabase without using service role', async () => {
  const key = legacy('anon')
  const { run, fetchImpl } = check(VALID, { env: { ...ENV, SUPABASE_URL: 'http://127.0.0.1:54321', DUCHESS_SUPABASE_PUBLIC_KEY: key } })
  await expect(run).resolves.toMatchObject({ ok: true })
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:54321/rest/v1/rpc/duchess_admin_mfa_expires_at', expect.objectContaining({ headers: expect.objectContaining({ apikey: key }) }))
})
test('refuses even an apparently public key if configured as service key', async () => {
  const { run, fetchImpl } = check(VALID, { env: { ...ENV, SUPABASE_SERVICE_KEY: ENV.DUCHESS_SUPABASE_PUBLIC_KEY } })
  await expect(run).resolves.toMatchObject({ ok: false, statusCode: 503 })
  expect(fetchImpl).not.toHaveBeenCalled()
})
test.each(['http://example.com', 'https://example.com/extra', 'https://user:password@example.com', 'https://example.com?x=1', 'invalid'])('refuses unsafe URL (%p)', async url => {
  const { run, fetchImpl } = check(VALID, { env: { ...ENV, SUPABASE_URL: url } })
  await expect(run).resolves.toMatchObject({ ok: false, statusCode: 503 })
  expect(fetchImpl).not.toHaveBeenCalled()
})
test.each([null, '', 'invalid token', 'x\r\ny'])('refuses missing or malformed caller token (%p)', async token => {
  const fetchImpl = jest.fn()
  await expect(verifyAdministrativeMfa(token, { env: ENV, fetchImpl })).resolves.toMatchObject({ ok: false, statusCode: 403 })
  expect(fetchImpl).not.toHaveBeenCalled()
})
test('does not accept a previously successful RPC after revocation', async () => {
  const fetchImpl = jest.fn().mockResolvedValueOnce(response(VALID)).mockResolvedValueOnce(response(null))
  const options = { env: ENV, fetchImpl, now: () => NOW }
  await expect(verifyAdministrativeMfa(TOKEN, options)).resolves.toMatchObject({ ok: true })
  await expect(verifyAdministrativeMfa(TOKEN, options)).resolves.toMatchObject({ ok: false, statusCode: 403 })
  expect(fetchImpl).toHaveBeenCalledTimes(2)
})
