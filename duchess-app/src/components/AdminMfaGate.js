import MfaMigration from './MfaMigration'
import { createContext, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { createAdminMfaController } from '../lib/adminMfaGate'

export const AdminSignOutContext = createContext(null)

export default function AdminMfaGate({ userId, children }) {
  const [state, setState] = useState({ kind: 'checking', userId })
  const [code, setCode] = useState('')
  const [factorId, setFactorId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const controller = useRef(null)
  const activeAction = useRef(false)

  useEffect(() => {
    const c = createAdminMfaController({ client: supabase, userId, onState: setState })
    controller.current = c
    activeAction.current = false
    setCode('')
    setFactorId('')
    setBusy(false)
    setError('')
    void c.start()
    const focus = () => c.recheck()
    const visibility = () => { if (document.visibilityState === 'visible') c.recheck() }
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      controller.current = null
      c.stop()
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [userId])

  const visibleState = state.userId === userId ? state : { kind: 'checking' }
  const factors = visibleState.kind === 'challenge' ? visibleState.factors : []
  const selected = factors.some(f => f.id === factorId) ? factorId : factors[0]?.id || ''

  async function verify(event) {
    event.preventDefault()
    const c = controller.current
    if (!c || activeAction.current || !selected || !/^\d{6}$/.test(code)) return
    activeAction.current = true
    setBusy(true)
    setError('')
    const value = code
    setCode('')
    try {
      const ok = await c.verify(selected, value)
      if (controller.current === c && !ok) setError('Verification was not accepted. Check the code or try again.')
    } finally {
      if (controller.current === c) {
        setBusy(false)
        activeAction.current = false
      }
    }
  }
  async function signOut() {
    const c = controller.current
    if (!c) return
    setError('')
    await c.signOut()
  }
  function retry() {
    setError('')
    setCode('')
    controller.current?.recheck()
  }

  if (visibleState.kind === 'allowed' && visibleState.expiry > Date.now()) {
    return <AdminSignOutContext.Provider value={signOut}>{children}</AdminSignOutContext.Provider>
  }

  const message = {
    checking: 'Checking administrative authentication…',
    challenge: visibleState.accessPending
      ? 'Your code was verified, but administrative access is still pending. If your authenticator was recently approved, sign out and sign in again. Otherwise, use your approved authenticator or contact your administrator.'
      : 'Enter the six-digit code from your authenticator app.',
    enrollment_required: 'Set up your authenticator for administrative access. Existing authenticators must be kept.',
    unavailable: 'Administrative authentication could not be verified. Please try again.',
    signed_out: 'Your administrative session is not available. Sign out and sign in again.',
    logout_failed: 'Sign out could not be completed. Try signing out again.',
  }[visibleState.kind] || 'Administrative authentication is required.'

  return (
    <div style={S.wrapper}>
      <div style={S.card}>
        <h1 style={S.logo}>Duchess &amp; Butler</h1>
        <div style={S.subtitle}>TWO-FACTOR AUTHENTICATION</div>
        <p role="status" style={S.message}>{message}</p>
        {(visibleState.kind === 'enrollment_required' || (visibleState.kind === 'challenge' && factors.length === 1)) && (
          <MfaMigration key={userId} userId={userId} enrollment={visibleState.kind === 'enrollment_required'}
            verifiedId={factors.length === 1 ? selected : ''} styles={S} recheck={retry} />
        )}
        {visibleState.kind === 'challenge' && (
          <form onSubmit={verify}>
            {factors.length > 1 && (
              <label style={S.label}>Authenticator
                <select style={S.input} value={selected} onChange={e => setFactorId(e.target.value)} disabled={busy}>
                  {factors.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
                </select>
              </label>
            )}
            <label style={S.label}>Verification code
              <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} style={S.input} disabled={busy} />
            </label>
            {error && !visibleState.accessPending && <p role="alert" style={S.error}>{error}</p>}
            <button type="submit" style={S.button} disabled={busy || code.length !== 6 || !selected}>{busy ? 'Verifying…' : 'Verify'}</button>
          </form>
        )}
        {(visibleState.kind === 'unavailable' || visibleState.kind === 'enrollment_required') && <button type="button" style={S.button} onClick={retry} disabled={busy}>Retry verification</button>}
        <button type="button" style={S.secondary} onClick={signOut}>Sign out</button>
      </div>
    </div>
  )
}

const S = {
  wrapper: { minHeight: '100vh', background: '#F7F3EE', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', fontFamily: "'DM Sans', sans-serif" },
  card: { background: '#fff', border: '1px solid #DDD8CF', borderRadius: '8px', padding: '40px 32px', width: '100%', maxWidth: '420px', textAlign: 'center' },
  logo: { fontFamily: "'Cormorant Garamond', serif", fontSize: '28px', fontWeight: '600', margin: '0 0 8px' },
  subtitle: { color: '#6B6860', fontSize: '12px', letterSpacing: '0.12em', fontWeight: '600' },
  message: { color: '#47443F', fontSize: '14px', lineHeight: 1.6, margin: '24px 0' },
  label: { display: 'block', textAlign: 'left', fontSize: '13px', fontWeight: '600', marginBottom: '14px' },
  input: { display: 'block', width: '100%', boxSizing: 'border-box', padding: '12px', fontSize: '16px', border: '1px solid #8D8982', borderRadius: '4px', marginTop: '6px' },
  error: { fontSize: '13px', color: '#991B1B' },
  button: { background: '#1C1C1E', color: '#fff', border: 'none', borderRadius: '4px', fontSize: '14px', fontWeight: '600', padding: '12px', width: '100%', cursor: 'pointer' },
  secondary: { background: 'transparent', color: '#47443F', border: '1px solid #DDD8CF', borderRadius: '4px', fontSize: '14px', padding: '10px', marginTop: '12px', width: '100%', cursor: 'pointer' },
}
