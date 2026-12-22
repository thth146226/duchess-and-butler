/** @jest-environment jsdom */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { AuthProvider, useAuth } from './AuthContext'
import { supabase } from '../lib/supabase'

jest.mock('../lib/supabase', () => ({ supabase: {
  from: jest.fn(),
  auth: { getSession: jest.fn(), onAuthStateChange: jest.fn(), signOut: jest.fn(),
    signInWithPassword: jest.fn(), getUser: jest.fn() },
} }))

const one = { id: 'fixture-one' }, two = { id: 'fixture-two' }
const session = user => ({ user })
const initial = user => ({ data: { session: user ? session(user) : null }, error: null })
const row = (user, active = true) => ({ data: { id: user.id, name: 'Test', role: 'admin', active }, error: null, status: 200 })
function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

let host, root, event, read, insert, unsubscribe, last, signals
const prior = globalThis.IS_REACT_ACT_ENVIRONMENT
function Probe() {
  last = useAuth()
  return <span>{last.profileStatus}:{last.profile?.id || 'none'}</span>
}
async function mount(route = '/') {
  window.history.replaceState(null, '', route)
  await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>) })
}
async function emit(name, value) {
  await act(async () => { event(name, value) })
}
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  jest.resetAllMocks()
  last = null
  signals = []
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  unsubscribe = jest.fn()
  read = jest.fn(async id => row({ id }))
  insert = jest.fn()
  supabase.auth.getSession.mockResolvedValue(initial(one))
  supabase.auth.signOut.mockResolvedValue({ error: null })
  supabase.auth.getUser.mockResolvedValue({ data: { user: one } })
  supabase.auth.onAuthStateChange.mockImplementation(cb => {
    event = cb
    return { data: { subscription: { unsubscribe } } }
  })
  supabase.from.mockImplementation(table => {
    if (table !== 'users') throw new Error('Unexpected table')
    let id
    const q = {
      insert,
      select: () => q,
      eq: (key, value) => { if (key !== 'id') throw new Error('Wrong key'); id = value; return q },
      abortSignal: signal => { signals.push(signal); return q },
      maybeSingle: () => read(id),
    }
    return q
  })
})
afterEach(async () => {
  if (root) await act(async () => { root.unmount() })
  host.remove()
  jest.useRealTimers()
  window.history.replaceState(null, '', '/')
  globalThis.IS_REACT_ACT_ENVIRONMENT = prior
  expect(insert).not.toHaveBeenCalled()
  expect(supabase.auth.getUser).not.toHaveBeenCalled()
})

test('F04 own active profile', async () => {
  await mount()
  expect(host.textContent).toBe('ready:fixture-one')
  expect(read).toHaveBeenCalledWith(one.id)
})
test.each([
  ['missing', { data: null, error: null, status: 200 }, 'No staff profile'],
  ['permission', { data: null, error: { code: '42501' }, status: 403 }, 'was denied'],
  ['unavailable', { data: null, error: {}, status: 503 }, 'temporarily unavailable'],
  ['query', { data: null, error: { code: 'PGRST116' }, status: 406 }, 'could not be read'],
  ['inactive', row(one, false), 'inactive'],
  ['null active', row(one, null), 'inactive'],
  ['mismatch', row(two), 'does not match'],
  ['mixed error and data', { ...row(one), error: { code: '42501' } }, 'was denied'],
])('F04 rejects %s without provisioning', async (_, result, message) => {
  jest.useFakeTimers()
  read.mockResolvedValue(result)
  await mount()
  await advanceRetry()
  expect(host.querySelector('[role=alert]').textContent).toContain(message)
  expect(host.textContent).not.toContain('ready:')
  expect(supabase.auth.signOut).not.toHaveBeenCalled()
})
test('F04 network failure can retry without signing out', async () => {
  jest.useFakeTimers()
  read.mockRejectedValueOnce(new TypeError('network')).mockRejectedValueOnce(new TypeError('network'))
  await mount()
  await advanceRetry()
  expect(host.textContent).toContain('temporarily unavailable')
  await act(async () => { host.querySelector('button').click() })
  expect(host.textContent).toBe('ready:fixture-one')
  expect(supabase.auth.signOut).not.toHaveBeenCalled()
})
test('F04 late profile from a different user is discarded', async () => {
  const old = deferred()
  read.mockReturnValueOnce(old.promise)
  await mount()
  await emit('SIGNED_IN', session(two))
  expect(signals[0].aborted).toBe(true)
  await act(async () => { old.resolve(row(one)) })
  expect(host.textContent).toBe('ready:fixture-two')
})
test('F04 late getSession cannot restore a signed-out session', async () => {
  const old = deferred()
  supabase.auth.getSession.mockReturnValueOnce(old.promise)
  await mount()
  await emit('SIGNED_OUT', null)
  await act(async () => { old.resolve(initial(one)) })
  await emit('INITIAL_SESSION', session(one))
  await emit('TOKEN_REFRESHED', session(one))
  expect(host.textContent).toBe('signed_out:none')
  expect(read).not.toHaveBeenCalled()
})
test('F04 explicit logout cancels a delayed profile and permits a fresh login', async () => {
  const old = deferred()
  read.mockReturnValueOnce(old.promise)
  await mount()
  await act(async () => { await last.signOut() })
  await act(async () => { old.resolve(row(one)) })
  expect(host.textContent).toBe('signed_out:none')
  supabase.auth.getSession.mockResolvedValue(initial(two))
  await emit('SIGNED_IN', session(two))
  expect(host.textContent).toBe('ready:fixture-two')
})
test('F04 failed logout stays blocked through refresh and supports retry', async () => {
  supabase.auth.signOut.mockResolvedValueOnce({ error: { message: 'offline' } })
  await mount()
  await act(async () => { await last.signOut() })
  await emit('TOKEN_REFRESHED', session(one))
  expect(host.textContent).toContain('Sign out could not be completed')
  await act(async () => { host.querySelector('button').click() })
  expect(host.textContent).toBe('signed_out:none')
})
test('F04 same user refresh retains workspace until a negative response', async () => {
  await mount()
  const old = deferred()
  read.mockReturnValueOnce(old.promise)
  await emit('TOKEN_REFRESHED', session(one))
  expect(host.textContent).toBe('ready:fixture-one')
  await act(async () => { old.resolve(row(one, false)) })
  expect(host.textContent).toContain('inactive')
})
test('F04 timeout aborts the read and ignores its later success', async () => {
  jest.useFakeTimers()
  const pending = deferred()
  read.mockReturnValueOnce(pending.promise)
  await mount()
  await act(async () => { jest.advanceTimersByTime(10001) })
  expect(signals[0].aborted).toBe(true)
  await act(async () => { pending.resolve(row(one)) })
  expect(host.textContent).toBe('loading:none')
  read.mockResolvedValueOnce({ status: 503, error: {} })
  await advanceRetry()
  expect(host.textContent).toContain('temporarily unavailable')
})
test('F04 session error can be retried', async () => {
  jest.useFakeTimers()
  supabase.auth.getSession.mockResolvedValue({ error: { status: 503 }, data: null })
  await mount()
  await advanceRetry()
  supabase.auth.getSession.mockResolvedValue(initial(one))
  expect(host.textContent).toContain('temporarily unavailable')
  await act(async () => { host.querySelector('button').click() })
  expect(host.textContent).toBe('ready:fixture-one')
})
test('F04 unmount cancels pending work and unsubscribes', async () => {
  const pending = deferred()
  read.mockReturnValueOnce(pending.promise)
  await mount()
  await act(async () => { root.unmount() })
  root = null
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(signals[0].aborted).toBe(true)
  pending.resolve(row(one))
})
test('F04 password login remains delegated to Auth', async () => {
  supabase.auth.getSession.mockResolvedValue(initial(null))
  supabase.auth.signInWithPassword.mockResolvedValue({ error: null })
  await mount()
  expect(await last.signIn('fixture@example.invalid', 'fixture-only')).toEqual({ error: null })
  expect(supabase.auth.signInWithPassword).toHaveBeenCalledTimes(1)
})
test.each(['/?token=fixture', '/portal/invite', '/portal/home', '/rewards/demo'])('F04 delegated route %s is not replaced by a staff error', async route => {
  jest.useFakeTimers()
  read.mockResolvedValue({ data: null, error: { status: 503 }, status: 503 })
  await mount(route)
  await advanceRetry()
  expect(host.textContent).toBe('unavailable:none')
  expect(last.profile).toBeNull()
})
test('F04 a stale sign-in event cannot restore a logged-out session', async () => {
  await mount()
  await emit('SIGNED_OUT', null)
  supabase.auth.getSession.mockResolvedValue(initial(null))
  await emit('SIGNED_IN', session(one))
  expect(host.textContent).toBe('signed_out:none')
  expect(read).toHaveBeenCalledTimes(1)
})
test('F04 Google sign-in without a visible profile cannot create a driver', async () => {
  supabase.auth.getSession.mockResolvedValue(initial(null))
  await mount()
  read.mockResolvedValue({ data: null, status: 200, error: null })
  await emit('SIGNED_IN', session({ ...one, app_metadata: { provider: 'google' } }))
  expect(host.textContent).toContain('No staff profile')
  expect(read).toHaveBeenCalledTimes(1)
})
test('F04 a provisioned driver keeps the existing role', async () => {
  read.mockResolvedValue({ data: { ...one, role: 'driver', active: true }, error: null })
  await mount()
  expect(last.profile.role).toBe('driver')
})

async function advanceRetry() {
  await act(async () => { jest.advanceTimersByTime(901) })
}
describe('15d recovery', () => {
  beforeEach(() => { jest.useFakeTimers() })
  test('restores a session after a temporary error', async () => {
    supabase.auth.getSession.mockResolvedValueOnce({ error: { status: 503 }, data: null })
    await mount()
    await advanceRetry()
    expect(host.textContent).toBe('ready:fixture-one')
    expect(supabase.auth.getSession).toHaveBeenCalledTimes(2)
  })
  test.each(['retry', 'logout', 'switch', 'persistent'])('%s during refresh', async mode => {
    await mount()
    read.mockResolvedValueOnce({ status: 503, error: {} })
    await emit('TOKEN_REFRESHED', session(one))
    expect(host.textContent).toBe('loading:none')
    if (mode === 'logout') await emit('SIGNED_OUT', null)
    if (mode === 'switch') await emit('SIGNED_IN', session(two))
    if (mode === 'persistent') read.mockResolvedValue({ status: 503, error: {} })
    await advanceRetry()
    await advanceRetry()
    expect(read).toHaveBeenCalledTimes(mode === 'logout' ? 2 : 3)
    expect(host.textContent).toContain({
      retry: 'ready:fixture-one', logout: 'signed_out:none',
      switch: 'ready:fixture-two', persistent: 'temporarily unavailable',
    }[mode])
    expect(supabase.auth.signOut).not.toHaveBeenCalled()
  })
  test.each([401, 403, 429])('does not retry HTTP %s', async status => {
    await mount()
    read.mockResolvedValueOnce({ status, error: {} })
    await emit('TOKEN_REFRESHED', session(one))
    await advanceRetry()
    expect(read).toHaveBeenCalledTimes(2)
    expect(host.textContent).not.toContain('ready:')
  })
})
