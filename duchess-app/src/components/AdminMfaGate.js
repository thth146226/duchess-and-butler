import { canEnroll } from '../lib/mfaMigration'
import MfaMigration from './MfaMigration'
import { createContext, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { createAdminMfaController } from '../lib/adminMfaGate'

export const AdminSignOutContext = createContext(null)

export default function AdminMfaGate({ userId, email, children }) {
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

  const enrollment = visibleState.kind === 'enrollment_required'
  const invited = canEnroll(userId, email)
  const pending = visibleState.kind === 'challenge' && visibleState.accessPending && factors.length === 1 && invited
  const message = {
    checking: 'Checking administrative authentication…',
    challenge: visibleState.accessPending
      ? 'Your code was verified, but administrative access is still pending. If your authenticator was recently approved, sign out and sign in again. Otherwise, use your approved authenticator or contact your administrator.'
      : 'Open Google Authenticator and enter the 6-digit code for Duchess & Butler.',
    enrollment_required: invited
      ? 'Keep your current authenticator entry. Start setup when your administrator is available.'
      : 'Contact your administrator to recover your existing authenticator.',
    unavailable: 'Administrative authentication could not be verified. Please try again.',
    signed_out: 'Your administrative session is not available. Sign out and sign in again.',
    logout_failed: 'Sign out could not be completed. Try signing out again.',
  }[visibleState.kind] || 'Administrative authentication is required.'

  return (
    <div style={S.wrapper}>
      <div style={enrollment && invited ? S.setupCard : S.card}>
        <div style={S.logo}>Duchess &amp; Butler</div>
        <div style={S.subtitle}>{enrollment && invited ? 'SET UP AUTHENTICATOR' : 'TWO-FACTOR AUTHENTICATION'}</div>
        <div role="status" style={S.message}>{message}</div>
        {((enrollment && invited) || pending) && (
          <MfaMigration key={visibleState.sessionId} userId={userId} enrollment={enrollment}
            verifiedId={factors.length === 1 ? selected : ''} styles={S} recheck={retry} />
        )}
        {visibleState.kind === 'challenge' && !pending && (
          <form onSubmit={verify}>
            {factors.length > 1 && (
              <label style={S.label}>Authenticator
                <select style={S.input} value={selected} onChange={e => setFactorId(e.target.value)} disabled={busy}>
                  {factors.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
                </select>
              </label>
            )}
            <div style={{ marginBottom: '16px' }}>
              <label htmlFor="office-totp" style={S.label}>VERIFICATION CODE</label>
              <input id="office-totp" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" autoFocus style={{...S.input, textAlign:'center', fontSize:'28px', letterSpacing:'0.4em', fontFamily:'monospace'}} disabled={busy} />
            </div>
            {error && !visibleState.accessPending && <p role="alert" style={S.error}>{error}</p>}
            <button type="submit" style={{...S.button, opacity:busy || code.length !== 6 || !selected ? 0.5 : 1, marginBottom:10}} disabled={busy || code.length !== 6 || !selected}>{busy ? 'Verifying…' : 'Verify'}</button>
          </form>
        )}
        {(visibleState.kind === 'unavailable' || (enrollment && !invited)) && <button type="button" style={S.button} onClick={retry} disabled={busy}>Retry verification</button>}
        <button type="button" style={S.secondary} onClick={signOut}>Sign out</button>
      </div>
    </div>
  )
}

const S = {
  wrapper: { minHeight: '100vh', background: '#F7F3EE', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', fontFamily: "'DM Sans', sans-serif" },
  setupCard: { background: '#fff', border: '1px solid #DDD8CF', borderRadius: '8px', padding: '40px 36px', width: '100%', maxWidth: '420px', boxShadow: '0 12px 48px rgba(28,28,30,0.10)', textAlign: 'center' },
  card: { background: '#fff', border: '1px solid #DDD8CF', borderRadius: '8px', padding: '48px 40px', width: '100%', maxWidth: '380px', boxShadow: '0 12px 48px rgba(28,28,30,0.10)', textAlign: 'center' },
  logo: { fontFamily: "'Cormorant Garamond', serif", fontSize: '26px', fontWeight: '600', color: '#1C1C1E', marginBottom: '4px' },
  subtitle: { fontSize: '10px', letterSpacing: '0.18em', color: '#B8965A', fontWeight: '600', marginBottom: '24px' },
  label: { display: 'block', fontSize: '11px', fontWeight: '500', letterSpacing: '0.08em', color: '#1C1C1E', marginBottom: '8px', textAlign: 'left' },
  input: { width: '100%', padding: '14px', border: '1.5px solid #DDD8CF', borderRadius: '4px', fontSize: '14px', fontFamily: "'DM Sans', sans-serif", color: '#1C1C1E', background: '#fff', boxSizing: 'border-box', outline: 'none' },
  error: { background: '#FEF2F2', color: '#DC2626', border: '1px solid #FECACA', borderRadius: '4px', padding: '10px 14px', fontSize: '13px', marginBottom: '16px' },
  button: { width: '100%', padding: '12px', background: '#1C1C1E', color: '#fff', border: 'none', borderRadius: '4px', fontSize: '14px', fontWeight: '500', fontFamily: "'DM Sans', sans-serif", cursor: 'pointer' },
  message: { fontSize:'13px', color:'#6B6860', marginBottom:'24px', lineHeight:1.6 },
  secondary: { width:'100%', padding:'10px', background:'transparent', border:'none', color:'#9CA3AF', cursor:'pointer', fontSize:'12px', fontFamily:"'DM Sans', sans-serif" },
}
