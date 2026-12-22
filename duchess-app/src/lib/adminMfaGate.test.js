import assert from 'assert'
import { correlateSession, interpretMfaExpiry, verifiedTotpFactors, createAdminMfaController } from './adminMfaGate.js'

const UID = '11111111-1111-1111-1111-111111111111'
const OTHER = '22222222-2222-2222-2222-222222222222'
const SID = '33333333-3333-3333-3333-333333333333'
const SID2 = '44444444-4444-4444-4444-444444444444'
const FID = '55555555-5555-5555-5555-555555555555'
const FID2 = '66666666-6666-6666-6666-666666666666'
const NOW = Date.parse('2026-01-01T12:00:00Z')
const TRUST = 1296000000
const iso = n => new Date(n).toISOString()
const encode = data => btoa(JSON.stringify(data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
function session({ uid = UID, sid = SID, aal = 'aal2', serial = 1 } = {}) {
  return { user: { id: uid }, access_token: `e30.${encode({ sub: uid, session_id: sid, aal, serial })}.test` }
}
const factor = { id: FID, factor_type: 'totp', status: 'verified', friendly_name: 'Office' }
const ok = data => ({ data, error: null, status: 200 })
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function harness({ firstSession = session(), result = ok(iso(NOW + TRUST)), factors = [factor], timeoutMs = 200 } = {}) {
  let callback
  let currentSession = firstSession
  let rpcResult = result
  let listed = factors
  let time = NOW
  let challenge = () => ({ data: {}, error: null })
  let logout = () => ({ error: null })
  const seen = { states: [], rpc: [], verifies: [], list: 0, signOut: 0, unsubscribe: 0, reads: 0 }
  const client = {
    auth: {
      getSession: async () => { seen.reads++; return { data: { session: currentSession }, error: null } },
      onAuthStateChange: fn => { callback = fn; return { data: { subscription: { unsubscribe: () => { seen.unsubscribe++ } } } } },
      mfa: {
        listFactors: async () => { seen.list++; return { data: { totp: listed }, error: null } },
        challengeAndVerify: async args => { seen.verifies.push(args); return challenge(args) },
      },
      signOut: async () => { seen.signOut++; return logout() },
    },
    rpc: name => ({ setHeader: (header, token) => ({ abortSignal: signal => {
      seen.rpc.push({ name, header, token, signal })
      return typeof rpcResult === 'function' ? rpcResult() : rpcResult
    } }) }),
  }
  const c = createAdminMfaController({ client, userId: UID, onState: s => seen.states.push(s), now: () => time, pollMs: 1000000, timeoutMs })
  return {
    c, seen, client,
    state: () => seen.states[seen.states.length - 1],
    setRpc: r => { rpcResult = r },
    setFactors: f => { listed = f },
    setSession: s => { currentSession = s },
    emit: (event, s) => { currentSession = s; callback(event, s) },
    setChallenge: fn => { challenge = fn },
    setLogout: fn => { logout = fn },
    advance: ms => { time += ms },
  }
}
async function withHarness(options, run) {
  const h = harness(options)
  try { await run(h) } finally { h.c.stop() }
}

test('correlates user and session but does not assert cryptographic validity', () => {
  assert.strictEqual(correlateSession(session(), UID).sessionId, SID)
  assert.strictEqual(correlateSession(session({ uid: OTHER }), UID), null)
  assert.strictEqual(correlateSession(session({ sid: 'bad' }), UID), null)
  assert.strictEqual(correlateSession({ ...session(), access_token: 'not-a-jwt' }, UID), null)
  assert.strictEqual(correlateSession({ ...session({ uid: OTHER }), user: { id: UID } }, UID), null)
  assert.strictEqual(correlateSession(null, UID), null)
})
test('null requires MFA; malformed responses are unavailable', () => {
  assert.strictEqual(interpretMfaExpiry(null, NOW).kind, 'mfa_required')
  for (const bad of [undefined, true, {}, [], '', 'infinity', '2026-01-02', 'bad', iso(NOW + TRUST + 60001)]) assert.strictEqual(interpretMfaExpiry(bad, NOW).kind, 'unavailable')
})
test('expiry comparison has a strict boundary and does not extend 15 days', () => {
  assert.strictEqual(interpretMfaExpiry(iso(NOW - 1), NOW).kind, 'mfa_required')
  assert.strictEqual(interpretMfaExpiry(iso(NOW), NOW).kind, 'mfa_required')
  assert.deepStrictEqual(interpretMfaExpiry(iso(NOW + TRUST), NOW), { kind: 'allowed', expiry: NOW + TRUST })
})
test('only verified TOTP factors are offered and duplicate IDs fail closed', () => {
  assert.deepStrictEqual(verifiedTotpFactors({ totp: [factor, { ...factor, id: FID2, status: 'unverified' }, { ...factor, id: FID2, factor_type: 'phone' }] }), [{ id: FID, label: 'Office' }])
  assert.strictEqual(verifiedTotpFactors({ totp: [factor, factor] }), null)
  assert.strictEqual(verifiedTotpFactors({}), null)
  assert.deepStrictEqual(verifiedTotpFactors({ totp: [] }), [])
})
test('positive RPC pins the exact current user bearer and grants only after check', async () => withHarness({}, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'allowed')
  assert.strictEqual(h.state().expiry, NOW + TRUST)
  assert.strictEqual(h.seen.rpc[0].name, 'duchess_admin_mfa_expires_at')
  assert.strictEqual(h.seen.rpc[0].header, 'Authorization')
  assert.strictEqual(h.seen.rpc[0].token, `Bearer ${session().access_token}`)
  assert.strictEqual(h.seen.list, 0)
  assert.strictEqual(h.seen.verifies.length, 0)
}))
test('missing session never calls the RPC', async () => withHarness({ firstSession: null }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'signed_out')
  assert.strictEqual(h.seen.rpc.length, 0)
}))
test('wrong account never calls the RPC', async () => withHarness({ firstSession: session({ uid: OTHER }) }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'signed_out')
  assert.strictEqual(h.seen.rpc.length, 0)
}))
test('null RPC with verified TOTP requests challenge, not automatic verification', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'challenge')
  assert.strictEqual(h.seen.verifies.length, 0)
}))
test('no verified factor blocks office and does not enroll or unenroll', async () => withHarness({ result: ok(null), factors: [] }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'enrollment_required')
  assert.strictEqual(h.seen.verifies.length, 0)
}))
test('RPC unavailable cannot be mistaken for an enrollment requirement', async () => withHarness({ result: { error: { code: 'PGRST202' }, data: null, status: 404 } }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
  assert.strictEqual(h.seen.list, 0)
}))
test('malformed positive response is denied', async () => withHarness({ result: ok({ expiresAt: iso(NOW + TRUST) }) }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
}))
test('non-200 RPC response cannot grant even if it contains a valid-looking timestamp', async () => withHarness({ result: { ...ok(iso(NOW + TRUST)), status: 503 } }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
}))
test('factor-list failure after null RPC is denied', async () => withHarness({ result: ok(null) }, async h => {
  h.client.auth.mfa.listFactors = async () => ({ error: { message: 'failure' }, data: null })
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
}))
test('RPC timeout fails closed and aborts the request', async () => withHarness({ result: () => new Promise(() => {}), timeoutMs: 15 }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
  assert.strictEqual(h.seen.rpc[0].signal.aborted, true)
}))
test('malformed session after a positive RPC cannot mount office', async () => withHarness({}, async h => {
  h.setRpc(() => { h.setSession(null); return ok(iso(NOW + TRUST)) })
  await h.c.start()
  assert.strictEqual(h.state().kind, 'signed_out')
  assert.ok(!h.seen.states.some(s => s.kind === 'allowed'))
}))
test('different token after a positive RPC is stale, even within the same session', async () => withHarness({}, async h => {
  h.setRpc(() => { h.setSession(session({ serial: 2 })); return ok(iso(NOW + TRUST)) })
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
  assert.ok(!h.seen.states.some(s => s.kind === 'allowed'))
}))
test('signed out event invalidates an in-flight positive result', async () => withHarness({}, async h => {
  const d = deferred(), invoked = deferred()
  h.setRpc(() => { invoked.resolve(); return d.promise })
  const pending = h.c.start()
  await invoked.promise
  h.emit('SIGNED_OUT', null)
  d.resolve(ok(iso(NOW + TRUST)))
  await pending
  assert.strictEqual(h.state().kind, 'signed_out')
  assert.ok(!h.seen.states.some(s => s.kind === 'allowed'))
}))
test('new session for the same user immediately invalidates prior UI authorization', async () => withHarness({}, async h => {
  await h.c.start()
  h.setRpc(ok(null))
  h.emit('SIGNED_IN', session({ sid: SID2, aal: 'aal1' }))
  assert.strictEqual(h.state().kind, 'checking')
  await h.c.check()
  assert.strictEqual(h.state().kind, 'challenge')
}))
test('normal token rotation keeps the original expiry and rechecks the exact new bearer', async () => withHarness({}, async h => {
  await h.c.start()
  const s = session({ serial: 2 })
  h.emit('TOKEN_REFRESHED', s)
  assert.strictEqual(h.state().kind, 'allowed')
  await h.c.check()
  assert.strictEqual(h.state().expiry, NOW + TRUST)
  assert.strictEqual(h.seen.rpc[h.seen.rpc.length - 1].token, `Bearer ${s.access_token}`)
}))
test('AAL downgrade invalidates the visible gate before recheck', async () => withHarness({}, async h => {
  await h.c.start()
  h.setRpc(ok(null))
  h.emit('TOKEN_REFRESHED', session({ aal: 'aal1', serial: 2 }))
  assert.strictEqual(h.state().kind, 'checking')
  await h.c.check()
  assert.strictEqual(h.state().kind, 'challenge')
}))
test('a later revocation removes previously authorized content', async () => withHarness({}, async h => {
  await h.c.start()
  h.setRpc(ok(null)); h.setFactors([])
  await h.c.check()
  assert.strictEqual(h.state().kind, 'enrollment_required')
}))
test('expired UI decision is denied on recheck even if stale server response repeats', async () => withHarness({}, async h => {
  await h.c.start()
  h.advance(TRUST)
  await h.c.check()
  assert.strictEqual(h.state().kind, 'challenge')
}))
test('wrong factor and malformed code do not call native verification', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  assert.strictEqual(await h.c.verify(FID2, '123456'), false)
  assert.strictEqual(await h.c.verify(FID, '12345'), false)
  assert.strictEqual(await h.c.verify(FID, 'abcdef'), false)
  assert.strictEqual(h.seen.verifies.length, 0)
}))
test('native MFA success without positive RPC does not grant access', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  assert.strictEqual(await h.c.verify(FID, '123456'), false)
  assert.strictEqual(h.state().kind, 'challenge')
  assert.deepStrictEqual(h.seen.verifies, [{ factorId: FID, code: '123456' }])
}))
test('native MFA success followed by positive RPC grants access', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  h.setChallenge(() => { h.setRpc(ok(iso(NOW + TRUST))); return { data: {}, error: null } })
  assert.strictEqual(await h.c.verify(FID, '123456'), true)
  assert.strictEqual(h.state().kind, 'allowed')
}))
test('failed native challenge cannot grant access', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  h.setChallenge(() => ({ data: null, error: { message: 'invalid code' } }))
  assert.strictEqual(await h.c.verify(FID, '123456'), false)
  assert.strictEqual(h.state().kind, 'challenge')
}))
test('challenge in flight rejects duplicate submit', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  const d = deferred(), invoked = deferred()
  h.setChallenge(() => { invoked.resolve(); return d.promise })
  const pending = h.c.verify(FID, '123456')
  await invoked.promise
  assert.strictEqual(await h.c.verify(FID, '123456'), false)
  d.resolve({ data: null, error: { message: 'invalid' } })
  await pending
  assert.strictEqual(h.seen.verifies.length, 1)
}))
test('session switched before challenge prevents verification with stale factor choice', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  h.setSession(session({ sid: SID2 }))
  assert.strictEqual(await h.c.verify(FID, '123456'), false)
  assert.strictEqual(h.seen.verifies.length, 0)
}))
test('manual logout fails closed immediately and rejects late RPC', async () => withHarness({}, async h => {
  await h.c.start()
  const d = deferred(), invoked = deferred()
  h.setRpc(() => { invoked.resolve(); return d.promise })
  const pending = h.c.check()
  await invoked.promise
  assert.strictEqual(await h.c.signOut(), true)
  d.resolve(ok(iso(NOW + TRUST)))
  await pending
  assert.strictEqual(h.state().kind, 'signed_out')
  const count = h.seen.rpc.length
  await h.c.check()
  assert.strictEqual(h.seen.rpc.length, count)
}))
test('failed logout remains blocked and does not auto-reauthorize', async () => withHarness({}, async h => {
  await h.c.start()
  h.setLogout(() => ({ error: { message: 'offline' } }))
  assert.strictEqual(await h.c.signOut(), false)
  assert.strictEqual(h.state().kind, 'logout_failed')
  await h.c.check()
  assert.strictEqual(h.state().kind, 'logout_failed')
}))
test('unmount discards in-flight results and removes subscription', async () => withHarness({}, async h => {
  const d = deferred(), invoked = deferred()
  h.setRpc(() => { invoked.resolve(); return d.promise })
  const pending = h.c.start()
  await invoked.promise
  h.c.stop()
  const count = h.seen.states.length
  d.resolve(ok(iso(NOW + TRUST)))
  await pending
  assert.strictEqual(h.seen.states.length, count)
  assert.strictEqual(h.seen.unsubscribe, 1)
}))
test('contradictory positive RPC with a locally observed aal1 token is denied', async () => withHarness({ firstSession: session({ aal: 'aal1' }) }, async h => {
  await h.c.start()
  assert.strictEqual(h.state().kind, 'unavailable')
}))
test('signed-out event suppresses subsequent reads of stale browser session', async () => withHarness({}, async h => {
  await h.c.start()
  h.emit('SIGNED_OUT', null)
  h.setSession(session())
  const count = h.seen.rpc.length
  await h.c.check()
  assert.strictEqual(h.state().kind, 'signed_out')
  assert.strictEqual(h.seen.rpc.length, count)
  h.emit('SIGNED_IN', session({ sid: SID2 }))
  await h.c.check()
  assert.strictEqual(h.state().kind, 'allowed')
}))

test('B2 unapproved verified factor is pending until a positive decision', async () => withHarness({ result: ok(null), factors: [factor, { ...factor, id: FID2 }] }, async h => {
  await h.c.start()
  assert.strictEqual(await h.c.verify(FID2, '123456'), false)
  assert.strictEqual(h.state().accessPending, true)
  await h.c.check()
  assert.strictEqual(h.state().accessPending, true)
  assert.strictEqual(h.seen.verifies.length, 1)
  assert.ok(!h.seen.states.some(s => s.kind === 'allowed'))
  h.setRpc(ok(iso(NOW + TRUST)))
  assert.strictEqual(await h.c.verify(FID, '654321'), true)
  assert.strictEqual(h.state().kind, 'allowed')
}))

test('B2 preapproval session cannot carry its message or decision into a fresh login', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  h.setChallenge(() => { h.emit('MFA_CHALLENGE_VERIFIED', session({ serial: 2 })); return { data: {}, error: null } })
  assert.strictEqual(await h.c.verify(FID, '123456'), false)
  assert.strictEqual(h.state().accessPending, true)
  h.emit('SIGNED_IN', session({ sid: SID2, aal: 'aal1' }))
  await h.c.check()
  assert.strictEqual(h.state().kind, 'challenge')
  assert.ok(!h.state().accessPending)
  assert.ok(!h.seen.states.some(s => s.kind === 'allowed'))
}))

test('B2 late challenge cannot mark a different session pending', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  const started = deferred(), late = deferred()
  h.setChallenge(() => { started.resolve(); return late.promise })
  const pending = h.c.verify(FID, '123456')
  await started.promise
  h.emit('SIGNED_IN', session({ sid: SID2 }))
  await h.c.check()
  late.resolve({ data: {}, error: null })
  assert.strictEqual(await pending, false)
  assert.ok(!h.state().accessPending)
  assert.strictEqual(h.state().kind, 'challenge')
}))

test('B2 logout failure rejects late RPC and permits an explicit retry', async () => withHarness({}, async h => {
  await h.c.start()
  const started = deferred(), late = deferred()
  h.setRpc(() => { started.resolve(); return late.promise })
  const pending = h.c.check()
  await started.promise
  h.setLogout(() => { throw new Error('offline') })
  assert.strictEqual(await h.c.signOut(), false)
  h.emit('TOKEN_REFRESHED', session({ serial: 2 }))
  late.resolve(ok(iso(NOW + TRUST)))
  await pending
  assert.strictEqual(h.state().kind, 'logout_failed')
  h.setLogout(() => ({ error: null }))
  assert.strictEqual(await h.c.signOut(), true)
  assert.strictEqual(h.seen.signOut, 2)
  assert.strictEqual(h.state().kind, 'signed_out')
}))

test('B2 pending logout blocks duplicate submissions and late verification', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  const started = deferred(), late = deferred(), exit = deferred()
  h.setChallenge(() => { started.resolve(); return late.promise })
  const pending = h.c.verify(FID, '123456')
  await started.promise
  h.setLogout(() => exit.promise)
  const signingOut = h.c.signOut()
  assert.strictEqual(h.state().kind, 'signed_out')
  assert.strictEqual(await h.c.signOut(), false)
  late.resolve({ data: {}, error: null })
  assert.strictEqual(await pending, false)
  exit.resolve({ error: { message: 'offline' } })
  assert.strictEqual(await signingOut, false)
  assert.strictEqual(h.state().kind, 'logout_failed')
  assert.strictEqual(h.seen.signOut, 1)
}))

test('B2 transport failure after native success is unavailable, not pending', async () => withHarness({ result: ok(null) }, async h => {
  await h.c.start()
  h.setRpc({ status: 503, error: {}, data: null })
  assert.strictEqual(await h.c.verify(FID, '123456'), false)
  assert.strictEqual(h.state().kind, 'unavailable')
  assert.ok(!h.state().accessPending)
}))

test('B2 missing logout acknowledgement fails closed', async () => withHarness({}, async h => {
  await h.c.start()
  h.setLogout(() => ({}))
  assert.strictEqual(await h.c.signOut(), false)
  assert.strictEqual(h.state().kind, 'logout_failed')
}))

test('receipt: native enrollment stays mounted until the pending RPC decision', async () =>
  withHarness({ firstSession: session({ aal: 'aal1' }), factors: [], result: ok(null) }, async h => {
    await h.c.start()
    const first = h.state()
    assert.strictEqual(first.kind, 'enrollment_required')
    const index = h.seen.states.length
    h.setFactors([factor])
    h.emit('MFA_CHALLENGE_VERIFIED', session({ serial: 2 }))
    await h.c.check()
    h.emit('TOKEN_REFRESHED', session({ serial: 3 }))
    await h.c.check()
    for (const state of h.seen.states.slice(index)) {
      assert.strictEqual(state.kind, 'challenge')
      assert.strictEqual(state.sessionId, SID)
      assert.strictEqual(state.accessPending, true)
    }
    assert.strictEqual(h.state().sessionId, first.sessionId)
    assert.strictEqual(h.state().accessPending, true)
    h.emit('SIGNED_IN', session({ sid: SID2 }))
    await h.c.check()
    assert.strictEqual(h.state().sessionId, SID2)
    assert.ok(!h.state().accessPending)
  }))

test('receipt: a challenge event from a different session cannot mark enrollment pending', async () =>
  withHarness({ firstSession: session({ aal: 'aal1' }), factors: [], result: ok(null) }, async h => {
    await h.c.start()
    h.setFactors([factor])
    h.emit('MFA_CHALLENGE_VERIFIED', session({ sid: SID2 }))
    await h.c.check()
    assert.strictEqual(h.state().kind, 'challenge')
    assert.ok(!h.state().accessPending)
  }))
