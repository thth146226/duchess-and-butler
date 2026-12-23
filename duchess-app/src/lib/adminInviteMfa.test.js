/** @jest-environment node */
import { createClient } from '@supabase/supabase-js'
import { verifyAdministrativeMfa } from '../../server-lib/adminMfa.js'
import inviteClient from '../../api/invite-client.js'

jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn() }))
jest.mock('../../server-lib/adminMfa.js', () => ({ verifyAdministrativeMfa: jest.fn() }))
const env = {
  SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'test-only',
  GOOGLE_CLIENT_ID: 'test-only', GOOGLE_CLIENT_SECRET: 'test-only',
  GMAIL_SENDER: 'test@example.com', PORTAL_URL: 'https://example.com',
}
let original
beforeEach(() => {
  original = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  createClient.mockReset()
  verifyAdministrativeMfa.mockReset()
})
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
function setup({ email = 'office1@example.invalid', profile = { role: 'admin', active: true }, mfa = { ok: true } } = {}) {
  const user = { id: 'user-1', email }
  const profileQuery = { select: () => ({ eq: () => ({ single: async () => ({ data: profile, error: null }) }) }) }
  const clientQuery = { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }) }
  const from = jest.fn(table => {
    if (table === 'users') return profileQuery
    if (table === 'loyalty_clients') return clientQuery
    throw Error('unexpected query')
  })
  const generateLink = jest.fn(() => { throw Error('unexpected side effect') })
  const getUser = jest.fn(async () => ({ data: { user }, error: null }))
  createClient.mockReturnValue({ from, auth: { getUser, admin: { generateLink } } })
  verifyAdministrativeMfa.mockResolvedValue(mfa)
  const req = { method: 'POST', headers: { authorization: 'Bearer user-token' }, body: { loyalty_client_id: 'synthetic-id' } }
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
  return { req, res, from, getUser, generateLink }
}

test.each([403, 503])('invite blocks before client lookup when MFA returns %i', async statusCode => {
  const { req, res, from, generateLink } = setup({ mfa: { ok: false, statusCode, message: 'Denied' } })
  await inviteClient(req, res)
  expect(verifyAdministrativeMfa).toHaveBeenCalledWith('user-token')
  expect(res.status).toHaveBeenCalledWith(statusCode)
  expect(from.mock.calls).toEqual([['users']])
  expect(generateLink).not.toHaveBeenCalled()
})
test.each([
  { email: 'outside@example.com' },
  { profile: { role: 'operations', active: true } },
  { profile: { role: 'admin', active: null } },
  { profile: null },
])('invite rejects unauthorized profile before MFA or side effects (%p)', async options => {
  const { req, res, from, generateLink } = setup(options)
  await inviteClient(req, res)
  expect(res.status).toHaveBeenCalledWith(403)
  expect(verifyAdministrativeMfa).not.toHaveBeenCalled()
  expect(from.mock.calls).toEqual([['users']])
  expect(generateLink).not.toHaveBeenCalled()
})
test('authorized invite crosses MFA only with the caller token; no client exists in the fixture', async () => {
  const { req, res, from, getUser, generateLink } = setup()
  await inviteClient(req, res)
  expect(getUser).toHaveBeenCalledWith('user-token')
  expect(verifyAdministrativeMfa).toHaveBeenCalledWith('user-token')
  expect(from.mock.calls).toEqual([['users'], ['loyalty_clients']])
  expect(res.status).toHaveBeenCalledWith(404)
  expect(generateLink).not.toHaveBeenCalled()
})
