import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { isDelegatedPortalBoundary } from '../lib/adminAllowlist'

const AuthContext = createContext({})
const view = (profileStatus, user = null, profile = null) => ({
  user, profile, profileStatus, loading: profileStatus === 'loading',
})

function failure(error, status) {
  const http = Number(status ?? error?.status)
  if (http === 401 || http === 403 || error?.code === '42501') return 'denied'
  if (http === 0 || http === 408 || http === 429 || http >= 500 ||
      error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name)) return 'unavailable'
  return 'read_error'
}

// Only the latest session observation may publish a profile. No provisioning here.
function watchProfile(client, publish, timeoutMs = 10000) {
  let generation = 0
  let disposed = false
  let signedOut = false
  let exiting = false
  let logoutFailed = false
  let current = view('loading')
  let subscription
  let cancelRequest
  let initialSeen = false
  const commit = next => { current = next; publish(next) }
  function invalidate() {
    ++generation
    cancelRequest?.()
    cancelRequest = undefined
    return generation
  }
  async function request(ticket, work) {
    const abort = new AbortController()
    let timer, cancel
    const stopped = new Promise((_, reject) => {
      cancel = () => {
        reject(Object.assign(new Error('Read cancelled'), { name: 'AbortError' }))
        abort.abort()
      }
      timer = setTimeout(cancel, timeoutMs)
    })
    cancelRequest = cancel
    try {
      return await Promise.race([stopped, Promise.resolve().then(() => {
        if (disposed || generation !== ticket) return null
        return work(abort.signal)
      })])
    } finally {
      clearTimeout(timer)
      if (cancelRequest === cancel) cancelRequest = undefined
    }
  }
  async function recover(ticket, work, user = null) {
    // Retry a transient read once. Never retry a credential or MFA operation.
    try {
      const result = await request(ticket, work)
      const status = Number(result?.status ?? result?.error?.status)
      if (result?.error?.code === '42501' || ![0, 408, 500, 502, 503, 504].includes(status)) return result
    } catch (error) {
      if (failure(error) !== 'unavailable' || Number(error?.status) === 429) throw error
    }
    if (disposed || ticket !== generation) return null
    commit(view('loading', user))
    await new Promise(resolve => setTimeout(resolve, 900))
    if (disposed || ticket !== generation) return null
    return request(ticket, work)
  }
  async function load(session, event) {
    const ticket = invalidate()
    const user = session?.user
    if (!session) { commit(view('signed_out')); return }
    if (!user || typeof user.id !== 'string' || !user.id.trim()) {
      commit(view('identity_mismatch'))
      return
    }
    // Keep the mounted workspace on ordinary refresh. The MFA gate checks the token.
    if (current.profileStatus !== 'ready' || current.user.id !== user.id ||
        !['TOKEN_REFRESHED', 'SIGNED_IN', 'MFA_CHALLENGE_VERIFIED'].includes(event)) {
      commit(view('loading', user))
    }
    try {
      const result = await recover(ticket, signal => client.from('users')
        .select('id, name, role, active').eq('id', user.id).abortSignal(signal).maybeSingle(), user)
      if (disposed || ticket !== generation) return
      const row = result?.data
      if (result?.error || !result || result.status === 0 || result.status >= 400) {
        commit(view(failure(result?.error, result?.status), user))
      } else if (row === null) {
        // Zero visible rows can also mean a policy hid the row.
        commit(view('missing', user))
      } else if (!row || row.id !== user.id) {
        commit(view('identity_mismatch', user))
      } else if (row.active !== true) {
        commit(view('inactive', user))
      } else {
        commit(view('ready', user, row))
      }
    } catch (error) {
      if (!disposed && ticket === generation) commit(view(failure(error), user))
    }
  }
  async function refresh(expectedId) {
    if (disposed || exiting || logoutFailed || signedOut) return
    const ticket = invalidate()
    commit(view('loading'))
    try {
      const result = await recover(ticket, () => client.auth.getSession())
      if (disposed || generation !== ticket) return
      if (result?.error || !result?.data) commit(view(failure(result?.error)))
      else if (expectedId && result.data.session?.user?.id !== expectedId) {
        signedOut = true
        commit(view('signed_out'))
      } else await load(result.data.session, 'RESTORE')
    } catch (error) {
      if (!disposed && generation === ticket) commit(view(failure(error)))
    }
  }
  function observe(event, session) {
    if (disposed) return
    if (event === 'INITIAL_SESSION' && initialSeen) return
    initialSeen = true
    if (event === 'SIGNED_OUT') {
      invalidate()
      signedOut = true
      logoutFailed = false
      commit(view('signed_out'))
      return
    }
    if (exiting || logoutFailed || (signedOut && event !== 'SIGNED_IN')) return
    if (signedOut) {
      // A delayed sign-in notification cannot revive a session absent from Auth.
      if (!session?.user?.id) return
      signedOut = false
      void refresh(session.user.id)
      return
    }
    // Defer all client calls until after the synchronous Auth callback.
    void load(session, event)
  }
  async function signOut() {
    if (disposed || exiting) return
    const ticket = invalidate()
    exiting = true
    logoutFailed = false
    commit(view('loading'))
    try {
      const result = await client.auth.signOut()
      if (result?.error !== null) throw new Error('Logout unavailable')
      if (!disposed && ticket === generation) {
        signedOut = true
        commit(view('signed_out'))
      }
    } catch {
      if (!disposed && ticket === generation) {
        logoutFailed = true
        commit(view('logout_failed'))
      }
    } finally { exiting = false }
  }
  function start() {
    subscription = client.auth.onAuthStateChange(observe).data.subscription
    if (!initialSeen) void refresh()
  }
  function stop() { disposed = true; invalidate(); subscription?.unsubscribe() }
  return { start, stop, refresh, signOut }
}

const messages = {
  missing: 'No staff profile is available for this account. Please contact your administrator.',
  denied: 'Access to your staff profile was denied. Please contact your administrator.',
  read_error: 'Your staff profile could not be read. Please try again.',
  unavailable: 'The sign-in service is temporarily unavailable. Please try again.',
  identity_mismatch: 'Your profile does not match this session. Please sign out and sign in again.',
  inactive: 'Your account is inactive. Please contact your administrator.',
  logout_failed: 'Sign out could not be completed. Try signing out again.',
}

export function AuthProvider({ children }) {
  const [state, setState] = useState(() => view('loading'))
  const watcher = useRef(null)
  useEffect(() => {
    const active = watchProfile(supabase, setState)
    watcher.current = active
    active.start()
    return () => { watcher.current = null; active.stop() }
  }, [])

  async function signIn(email, password) {
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    return { error }
  }

  const signOut = () => watcher.current?.signOut()
  const retryProfile = () => watcher.current?.refresh()
  const message = messages[state.profileStatus]
  const delegated = typeof window !== 'undefined' && isDelegatedPortalBoundary(window.location)
  return (
    <AuthContext.Provider value={{ ...state, signIn, signOut, retryProfile }}>
      {message && !delegated ? (
        <main style={{ maxWidth: 440, margin: '12vh auto', padding: 24, fontFamily: 'inherit' }}>
          <h1>Duchess &amp; Butler</h1>
          <p role="alert">{message}</p>
          {['read_error', 'unavailable', 'missing'].includes(state.profileStatus) && (
            <button type="button" onClick={retryProfile} style={{ marginRight: 12 }}>Try again</button>
          )}
          <button type="button" onClick={signOut}>Sign out</button>
        </main>
      ) : children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
