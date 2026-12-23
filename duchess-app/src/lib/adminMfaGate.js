// Browser presentation gate. Only the authenticated RPC grants access;
// decoded JWT fields below are used solely to correlate session changes.
const RPC = 'duchess_admin_mfa_expires_at'
const TRUST_MS = 1296000000
const CLOCK_TOLERANCE_MS = 60000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/
const unavailable = () => ({ kind: 'unavailable' })
const checking = () => ({ kind: 'checking' })
const signedOut = () => ({ kind: 'signed_out' })

export function correlateSession(session, userId) {
  if (!UUID.test(userId || '') || session?.user?.id !== userId) return null
  const token = session.access_token
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null
  try {
    const encoded = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const claims = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')))
    if (claims.sub !== userId || typeof claims.session_id !== 'string' || !UUID.test(claims.session_id)) return null
    return { token, sessionId: claims.session_id, aal: claims.aal }
  } catch {
    return null
  }
}

export function interpretMfaExpiry(data, now) {
  if (!Number.isFinite(now)) return unavailable()
  if (data === null) return { kind: 'mfa_required' }
  if (typeof data !== 'string' || !ISO.test(data)) return unavailable()
  const expiry = Date.parse(data)
  if (!Number.isFinite(expiry) || expiry > now + TRUST_MS + CLOCK_TOLERANCE_MS) return unavailable()
  if (expiry <= now) return { kind: 'mfa_required' }
  return { kind: 'allowed', expiry }
}

export function verifiedTotpFactors(data) {
  if (!Array.isArray(data?.totp)) return null
  const seen = new Set()
  const result = []
  for (const factor of data.totp) {
    if (factor?.factor_type !== 'totp' || factor.status !== 'verified' || typeof factor.id !== 'string' || !UUID.test(factor.id)) continue
    if (seen.has(factor.id)) return null
    seen.add(factor.id)
    result.push({ id: factor.id, label: typeof factor.friendly_name === 'string' && factor.friendly_name.trim() ? factor.friendly_name : `Authenticator ${result.length + 1}` })
  }
  return result
}

function deadline(work, timeoutMs) {
  let timer
  return Promise.race([
    Promise.resolve(work),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs) }),
  ]).finally(() => clearTimeout(timer))
}

export function createAdminMfaController({ client, userId, onState, now = Date.now, pollMs = 60000, timeoutMs = 8000 }) {
  let alive = false
  let logoutRequested = false
  let authSuspended = false
  let generation = 0
  let bound = null
  let state = checking()
  let subscription
  let pollTimer
  let queuedTimer
  let expiryTimer
  let verifying = false
  let signingOut = false
  // Presentation only. A successful TOTP never grants office access.
  let verifiedSession = null

  function publish(next) {
    if (!alive) return
    clearTimeout(expiryTimer)
    state = next
    onState({ ...next, userId, sessionId: bound?.sessionId })
    if (next.kind === 'allowed') {
      expiryTimer = setTimeout(() => {
        if (!alive || logoutRequested) return
        ++generation
        publish(checking())
        queueCheck()
      }, Math.max(0, next.expiry - now()))
    }
  }
  function current(ticket) { return alive && !logoutRequested && !authSuspended && ticket === generation }
  async function readSession() {
    const { data, error } = await deadline(client.auth.getSession(), timeoutMs)
    if (error) throw error
    return correlateSession(data?.session, userId)
  }
  function queueCheck() {
    if (!alive || logoutRequested || authSuspended) return
    clearTimeout(queuedTimer)
    // Never call another Auth method synchronously from the Auth callback.
    queuedTimer = setTimeout(() => { void check() }, 0)
  }
  async function check() {
    if (!alive || logoutRequested || authSuspended) return
    clearTimeout(queuedTimer)
    const ticket = ++generation
    let aborter
    try {
      const initial = await readSession()
      if (!current(ticket)) return
      if (!initial) { bound = null; publish(signedOut()); return }
      if (bound?.sessionId !== initial.sessionId || (state.kind === 'allowed' && (state.expiry <= now() || initial.aal !== 'aal2'))) publish(checking())
      if (verifiedSession !== initial.sessionId) verifiedSession = null
      bound = initial
      // Pin this read-only request to the exact captured user token.
      // PostgREST 2.99.2 supports per-request setHeader and abortSignal.
      aborter = new AbortController()
      const rpc = client.rpc(RPC).setHeader('Authorization', `Bearer ${initial.token}`).abortSignal(aborter.signal)
      const response = await deadline(rpc, timeoutMs)
      if (!current(ticket)) return
      let result = response?.status !== 200 || response.error !== null ? unavailable() : interpretMfaExpiry(response.data, now())
      if (result.kind === 'mfa_required') {
        const factorsResponse = await deadline(client.auth.mfa.listFactors(), timeoutMs)
        if (!current(ticket)) return
        const factors = factorsResponse?.error ? null : verifiedTotpFactors(factorsResponse?.data)
        result = factors === null ? unavailable() : factors.length ? { kind: 'challenge', factors } : { kind: 'enrollment_required' }
      }
      const latest = await readSession()
      if (!current(ticket)) return
      // A stale result must never authorize another token or another session.
      if (!latest || latest.token !== initial.token) {
        bound = latest
        publish(latest ? unavailable() : signedOut())
        return
      }
      bound = latest
      // Recheck the expiry after async work and avoid using a stale clock result.
      if (result.kind === 'allowed' && (result.expiry <= now() || latest.aal !== 'aal2')) result = unavailable()
      if (result.kind === 'allowed') verifiedSession = null
      if (result.kind === 'challenge' && verifiedSession === latest.sessionId && response.data === null) {
        result = { ...result, accessPending: true }
      }
      publish(result)
    } catch {
      if (current(ticket)) publish(unavailable())
    } finally {
      // Cancel a timed-out HTTP request; never log its body or JWT.
      if (aborter) aborter.abort()
    }
  }
  function observe(event, session) {
    if (!alive || logoutRequested) return
    const next = event === 'SIGNED_OUT' ? null : correlateSession(session, userId)
    if (!next) {
      verifiedSession = null
      authSuspended = true
      ++generation
      clearTimeout(queuedTimer)
      bound = null
      publish(signedOut())
      return
    }
    const sameSession = bound?.sessionId === next.sessionId
    if (!sameSession || next.aal !== 'aal2') verifiedSession = null
    // Enrollment verifies outside verify(). Preserve the receipt component
    // during the SDK event, never the office. The RPC still decides access.
    const enrolled = sameSession && next.aal === 'aal2' &&
      event === 'MFA_CHALLENGE_VERIFIED' && state.kind === 'enrollment_required'
    if (enrolled) verifiedSession = next.sessionId
    authSuspended = false
    if (bound?.token === next.token && event !== 'USER_UPDATED' && event !== 'PASSWORD_RECOVERY') return
    // Preserve the mounted page during ordinary same-session JWT rotation.
    // The old expiration never extends and a new RPC is still mandatory.
    const keep = event === 'TOKEN_REFRESHED' && next.aal === 'aal2' && bound?.sessionId === next.sessionId && state.kind === 'allowed' && state.expiry > now()
    ++generation
    bound = next
    const keepReceipt = sameSession && next.aal === 'aal2' && event === 'TOKEN_REFRESHED' &&
      state.kind === 'challenge' && state.accessPending
    if (!keep && !enrolled && !keepReceipt) publish(checking())
    queueCheck()
  }
  async function start() {
    if (alive) return
    alive = true
    publish(checking())
    try {
      subscription = client.auth.onAuthStateChange(observe)?.data?.subscription
      if (!subscription || typeof subscription.unsubscribe !== 'function') throw new Error('missing subscription')
      pollTimer = setInterval(queueCheck, pollMs)
      await check()
    } catch {
      publish(unavailable())
    }
  }
  async function verify(factorId, code) {
    if (!alive || logoutRequested || authSuspended || verifying || state.kind !== 'challenge' || !state.factors.some(f => f.id === factorId) || typeof code !== 'string' || !/^\d{6}$/.test(code)) return false
    verifying = true
    const initial = bound
    try {
      const latest = await readSession()
      if (!alive || logoutRequested || authSuspended || !initial || !latest || initial.token !== latest.token || bound?.token !== initial.token || state.kind !== 'challenge' || !state.factors.some(f => f.id === factorId)) return false
      verifiedSession = null
      if (state.accessPending) publish({ ...state, accessPending: false })
      const result = await client.auth.mfa.challengeAndVerify({ factorId, code })
      if (!alive || logoutRequested || authSuspended || bound?.sessionId !== initial.sessionId || result?.error || !result?.data) return false
      verifiedSession = initial.sessionId
      // Success of the native challenge alone never grants office access.
      await check()
      return alive && !logoutRequested && state.kind === 'allowed' && state.expiry > now()
    } catch {
      return false
    } finally {
      verifying = false
    }
  }
  async function signOut() {
    if (!alive || signingOut) return false
    signingOut = true
    verifiedSession = null
    logoutRequested = true
    ++generation
    clearTimeout(queuedTimer)
    bound = null
    publish(signedOut())
    try {
      // Preserve the application's existing default sign-out semantics.
      const result = await client.auth.signOut()
      if (result?.error !== null) throw new Error('sign out failed')
      return true
    } catch {
      if (alive) publish({ kind: 'logout_failed' })
      return false
    } finally {
      signingOut = false
    }
  }
  function stop() {
    if (!alive) return
    alive = false
    ++generation
    clearTimeout(queuedTimer)
    clearTimeout(expiryTimer)
    clearInterval(pollTimer)
    if (subscription) subscription.unsubscribe()
    subscription = null
    bound = null
  }
  return { start, stop, check, verify, signOut, recheck: queueCheck }
}
