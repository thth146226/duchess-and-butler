import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { migration } from '../lib/mfaMigration'

export default function MfaMigration({ userId, enrollment, verifiedId, styles, recheck }) {
  const [setup, setSetup] = useState(null)
  const [proof, setProof] = useState(null)
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const ref = useRef(null)
  useEffect(() => {
    let live = true
    const flow = migration(supabase.auth, userId, () => live)
    ref.current = flow
    return () => { live = false; ref.current = null }
  }, [userId])
  async function act(op) {
    const f = ref.current
    if (!f || pending) return
    setPending(true)
    setError('')
    setCode('')
    try {
      const result = await (op === 'begin' ? f.begin() : op === 'verify' ? f.verify(setup.id, code) : f.receipt(verifiedId))
      if (ref.current !== f) return
      if (op === 'begin') setSetup(result)
      else {
        setSetup(null)
        setProof(result)
        if (op === 'verify') recheck()
      }
    } catch {
      if (ref.current === f) {
        setError(op === 'verify' ? 'Verification failed. Check your code or contact the operator.' : 'Unable to continue. Use your existing authenticator or contact the operator.')
        if (op === 'verify') recheck()
      }
    } finally { if (ref.current === f) setPending(false) }
  }
  if (proof && (enrollment || proof.id === verifiedId)) return (
    <section style={{ ...styles.message, overflowWrap: 'anywhere', textAlign: 'left' }} aria-live="polite">
      <strong>Operator review required</strong>
      <p style={{ margin: '12px 0' }}>Keep this session open. Give only the two references below to the authorised operator within 20 minutes. Never share your QR or login code.</p>
      Factor ID<br /><code>{proof.id}</code><br />Receipt<br /><code>{proof.proof}</code>
      <p style={{ marginTop: 12 }}>Once approved, sign out and sign in again with your authenticator.</p>
    </section>
  )
  return (
    <section style={{ marginBottom: 14 }}>
      {enrollment && !setup && <button type="button" style={styles.button} disabled={pending} onClick={() => act('begin')}>Set up authenticator</button>}
      {enrollment && setup && <form onSubmit={e => { e.preventDefault(); act('verify') }}>
        {setup.qr ? <><p style={styles.message}>Scan privately in your authenticator app. Never share this QR code.</p>
          <img src={setup.qr} alt="Private authenticator setup QR" width="220" height="220" style={{ maxWidth: '100%', background: 'white' }} /></>
          : <p style={styles.message}>Setup already started. Use the app that scanned the original QR. If unavailable, contact the operator.</p>}
        <label style={{ ...styles.label, marginTop: 16 }}>VERIFICATION CODE
          <input placeholder="000000" style={{ ...styles.input, marginTop: 8, textAlign: 'center', fontSize: '28px', letterSpacing: '0.4em', fontFamily: 'monospace' }} value={code} disabled={pending} inputMode="numeric" autoComplete="one-time-code" maxLength={6} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
        </label>
        <button style={{ ...styles.button, opacity: pending || code.length !== 6 ? 0.5 : 1 }} disabled={pending || code.length !== 6}>Verify authenticator</button>
      </form>}
      {!enrollment && verifiedId && <button type="button" style={styles.secondary} disabled={pending} onClick={() => act('receipt')}>Show approval receipt after verification</button>}
      {pending && <p role="status">Checking authenticator…</p>}
      {error && <p role="alert" style={styles.error}>{error}</p>}
    </section>
  )
}
