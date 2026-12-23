/** @jest-environment jsdom */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { useAuth } from './contexts/AuthContext'
import { supabase } from './lib/supabase'

jest.mock('./contexts/AuthContext', () => ({ AuthProvider: ({ children }) => children, useAuth: jest.fn() }))
jest.mock('./lib/supabase', () => ({ supabase: {
  auth: {
    getSession: jest.fn(), onAuthStateChange: jest.fn(), signOut: jest.fn(),
    mfa: { listFactors: jest.fn(), challengeAndVerify: jest.fn(), enroll: jest.fn(), unenroll: jest.fn() },
  },
  rpc: jest.fn(),
} }))
jest.mock('./lib/photoUploadDiagnostics', () => ({
  isPhotoUploadDiagnosticsVisible: () => false,
  syncPhotoUploadDiagnosticsSession: jest.fn(),
}))
jest.mock('./pages/Login', () => () => 'LOGIN_SENTINEL')
jest.mock('./pages/DriverAccess', () => () => 'DRIVER_SENTINEL')
jest.mock('./pages/Dashboard', () => () => 'OFFICE_SENTINEL')
jest.mock('./pages/TOTPSetup', () => () => 'SETUP_SENTINEL')
jest.mock('./pages/TOTPVerify', () => () => 'VERIFY_SENTINEL')
jest.mock('./pages/RewardsPortal', () => () => 'REWARDS_SENTINEL')
jest.mock('./pages/PortalInvite', () => () => 'INVITE_SENTINEL')
jest.mock('./pages/ClientPortal', () => () => 'CLIENT_SENTINEL')
jest.mock('./components/OfficePhotoUploadRuntime', () => () => null)
jest.mock('./components/PhotoUploadDiagnosticPanel', () => () => null)
// Exercise the actual Sidebar and its administrative sign-out context.
jest.mock('./pages/Notifications', () => () => null)
jest.mock('./pages/Orders', () => () => null)
jest.mock('./pages/Schedule', () => () => null)
jest.mock('./pages/LiveJobs', () => () => null)
jest.mock('./pages/Notes', () => () => null)
jest.mock('./pages/Evidences', () => () => null)
jest.mock('./pages/Paperwork', () => () => null)
jest.mock('./pages/DriverLinks', () => () => null)
jest.mock('./pages/Inventory', () => () => null)
jest.mock('./pages/Reports', () => () => null)
jest.mock('./pages/Fleet', () => () => null)
jest.mock('./pages/ATACarnet', () => () => null)
jest.mock('./pages/LabelGenerator', () => () => null)
jest.mock('./pages/Loyalty', () => () => null)
jest.mock('./pages/Placeholders', () => ({ Team: () => null }))

const approvedUser = { id: '11111111-1111-1111-1111-111111111111', email: 'office1@example.invalid' }
const approvedProfile = { id: approvedUser.id, role: 'admin', active: true, totp_enabled: true }
const factor = { id: '33333333-3333-3333-3333-333333333333', factor_type: 'totp', status: 'verified', friendly_name: 'Office' }
const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
let host
let root
let authEvent
let session
let rpcResult
let setHeader
let unsubscribe
function makeSession(user = approvedUser, sid = '44444444-4444-4444-4444-444444444444', aal = 'aal2') {
  const claims = btoa(JSON.stringify({ sub: user.id, session_id: sid, aal })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return { user, access_token: `e30.${claims}.test` }
}
const rpcOK = data => ({ status: 200, data, error: null })
const future = () => new Date(Date.now() + 3600000).toISOString()

async function renderSession(user, profile, loading = false, route = '/') {
  window.history.replaceState(null, '', route)
  useAuth.mockReturnValue({ user, profile, loading })
  session = user ? makeSession(user) : null
  await act(async () => { root.render(<App />) })
  return host.textContent
}
function expectDenied(content) {
  expect(content).toMatch(/not authorised|inactive/)
  expect(content).not.toContain('OFFICE_SENTINEL')
  expect(content).not.toContain('SETUP_SENTINEL')
  expect(content).not.toContain('VERIFY_SENTINEL')
  expect(supabase.rpc).not.toHaveBeenCalled()
}
function expectNoOffice(content) {
  expect(content).not.toMatch(/OFFICE_SENTINEL|SETUP_SENTINEL|VERIFY_SENTINEL/)
}

beforeEach(() => {
  jest.clearAllMocks()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  sessionStorage.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  session = null
  rpcResult = rpcOK(null)
  unsubscribe = jest.fn()
  supabase.auth.getSession.mockImplementation(async () => ({ data: { session }, error: null }))
  supabase.auth.onAuthStateChange.mockImplementation(fn => { authEvent = fn; return { data: { subscription: { unsubscribe } } } })
  supabase.auth.signOut.mockResolvedValue({ error: null })
  supabase.auth.mfa.listFactors.mockResolvedValue({ data: { totp: [factor] }, error: null })
  supabase.auth.mfa.challengeAndVerify.mockResolvedValue({ data: {}, error: null })
  setHeader = jest.fn(() => ({ abortSignal: jest.fn(async () => rpcResult) }))
  supabase.rpc.mockImplementation(() => ({ setHeader }))
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  if (originalActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT
  else globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
})

test.each([
  ['missing profile', approvedUser, null],
  ['driver', approvedUser, { ...approvedProfile, role: 'driver' }],
  ['client', approvedUser, { ...approvedProfile, role: 'client' }],
  ['unsupported role', approvedUser, { ...approvedProfile, role: 'unknown' }],
  ['null active', approvedUser, { ...approvedProfile, active: null }],
  ['missing active', approvedUser, { ...approvedProfile, active: undefined }],
  ['inactive', approvedUser, { ...approvedProfile, active: false }],
  ['wrong identity', { ...approvedUser, id: 'account-2' }, approvedProfile],
  ['missing identity id', { email: approvedUser.email }, approvedProfile],
  ['missing profile id', approvedUser, { ...approvedProfile, id: undefined }],
  ['unapproved email', { ...approvedUser, email: 'other@example.com' }, approvedProfile],
])('office denies %s even with a legacy verified marker', async (_name, user, profile) => {
  sessionStorage.setItem('totp_verified', JSON.stringify({ verified: true, timestamp: Date.now() }))
  expectDenied(await renderSession(user, profile))
})

test('approved active user reaches native challenge, not the legacy flow', async () => {
  const content = await renderSession(approvedUser, approvedProfile)
  expect(content).toContain('Open Google Authenticator')
  expectNoOffice(content)
})
test('legacy verified marker cannot authorize the office', async () => {
  sessionStorage.setItem('totp_verified', JSON.stringify({ verified: true, timestamp: Date.now() }))
  expectNoOffice(await renderSession(approvedUser, approvedProfile))
  expect(host.textContent).toContain('Open Google Authenticator')
})
test('disabled legacy MFA is not a skip path', async () => {
  expectNoOffice(await renderSession(approvedUser, { ...approvedProfile, totp_enabled: false }))
  expect(host.textContent).toContain('Open Google Authenticator')
})
test('verified native session reaches office only after the positive RPC', async () => {
  rpcResult = rpcOK(future())
  expect(await renderSession(approvedUser, approvedProfile)).toContain('OFFICE_SENTINEL')
  expect(supabase.rpc).toHaveBeenCalledWith('duchess_admin_mfa_expires_at')
  expect(setHeader).toHaveBeenCalledWith('Authorization', `Bearer ${session.access_token}`)
})
test('no native factor blocks access without automatic enrollment or removal', async () => {
  supabase.auth.mfa.listFactors.mockResolvedValue({ data: { totp: [] }, error: null })
  expectNoOffice(await renderSession(approvedUser, approvedProfile))
  expect(host.textContent).toContain('recover your existing authenticator')
  expect(host.textContent).not.toContain('Set up authenticator')
  expect(supabase.auth.mfa.enroll).not.toHaveBeenCalled()
  expect(supabase.auth.mfa.unenroll).not.toHaveBeenCalled()
})
test('RPC unavailable blocks the office rather than falling back to legacy MFA', async () => {
  rpcResult = { status: 404, data: null, error: { code: 'PGRST202' } }
  expectNoOffice(await renderSession(approvedUser, approvedProfile))
  expect(host.textContent).toContain('could not be verified')
  expect(supabase.auth.mfa.listFactors).not.toHaveBeenCalled()
})
test('session transition with stale profile blocks the office', async () => {
  rpcResult = rpcOK(future())
  expect(await renderSession(approvedUser, approvedProfile)).toContain('OFFICE_SENTINEL')
  supabase.rpc.mockClear()
  expectDenied(await renderSession({ id: '22222222-2222-2222-2222-222222222222', email: 'office5@example.invalid' }, approvedProfile))
  expect(unsubscribe).toHaveBeenCalled()
})
test('loading profile does not mount office or MFA', async () => {
  const content = await renderSession(approvedUser, approvedProfile, true)
  expectNoOffice(content)
  expect(content).toContain('Duchess & Butler')
  expect(supabase.rpc).not.toHaveBeenCalled()
})
test('logged-out office renders login', async () => {
  expect(await renderSession(null, null)).toContain('LOGIN_SENTINEL')
  expect(supabase.rpc).not.toHaveBeenCalled()
})
test.each([
  ['/?token=driver-link', 'DRIVER_SENTINEL'],
  ['/portal/invite', 'INVITE_SENTINEL'],
  ['/portal/home', 'CLIENT_SENTINEL'],
  ['/rewards/abc', 'REWARDS_SENTINEL'],
])('delegated route %s remains independent', async (route, sentinel) => {
  expect(await renderSession(null, null, true, route)).toContain(sentinel)
  expect(supabase.rpc).not.toHaveBeenCalled()
  expect(supabase.auth.getSession).not.toHaveBeenCalled()
})
test('new session invalidates visible office before a fresh RPC decision', async () => {
  rpcResult = rpcOK(future())
  expect(await renderSession(approvedUser, approvedProfile)).toContain('OFFICE_SENTINEL')
  rpcResult = rpcOK(null)
  await act(async () => {
    session = makeSession(approvedUser, '55555555-5555-5555-5555-555555555555', 'aal1')
    authEvent('SIGNED_IN', session)
  })
  expectNoOffice(host.textContent)
})
test('sign out event removes mounted office immediately', async () => {
  rpcResult = rpcOK(future())
  expect(await renderSession(approvedUser, approvedProfile)).toContain('OFFICE_SENTINEL')
  await act(async () => { session = null; authEvent('SIGNED_OUT', null) })
  expectNoOffice(host.textContent)
})
test('explicit native verification submits the factor and code and requires positive RPC', async () => {
  expectNoOffice(await renderSession(approvedUser, approvedProfile))
  const input = host.querySelector('input')
  const form = host.querySelector('form')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(input, '123456')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(form.querySelector('button[type=submit]').disabled).toBe(false)
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  expect(supabase.auth.mfa.challengeAndVerify).toHaveBeenCalledWith({ factorId: factor.id, code: '123456' })
  expect(host.textContent).toContain('Your code was verified')
  expect(host.textContent).toContain('sign out and sign in again')
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expectNoOffice(host.textContent)
})

test('B2 real Sidebar locks the office on logout failure and supports retry', async () => {
  rpcResult = rpcOK(future())
  supabase.auth.signOut.mockResolvedValueOnce({ error: { message: 'offline' } })
  expect(await renderSession(approvedUser, approvedProfile)).toContain('OFFICE_SENTINEL')
  await act(async () => { host.querySelector('button[title="Sign out"]').click() })
  expectNoOffice(host.textContent)
  expect(host.textContent).toContain('Sign out could not be completed')
  await act(async () => { authEvent('TOKEN_REFRESHED', session) })
  expectNoOffice(host.textContent)
  await act(async () => { host.querySelector('button').click() })
  expect(supabase.auth.signOut).toHaveBeenCalledTimes(2)
  expectNoOffice(host.textContent)
})
