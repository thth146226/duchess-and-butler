import sha256 from 'js-sha256'
import { correlateSession } from './adminMfaGate'

// UX filter only. J and the operator transaction enforce identity independently.
const cohort = {
  "6cc741cbd211d5335ebefe35a77e0f3b5e9eee63174ae0fd823795f8c49b2528": "new",
  "e37042e8c91ed7be2b89254f1938b9058da5209f0eb8f14bb455d67a70740cfa": "new",
  "5663db8f83ae6e8ddfd9abe10172246b4605333a5413d5edd5168b0ae4b3dd6b": "new",
  "dbd05697efcb08d44b94b4a5c80e91fc39f7cb252e77b44f1b21b11639f98528": "new",
  "a71fddbe80b36ecd52e2c8a08e58c85c4ab6fd6448ce386443dfbb8f9d98e93b": "existing"
}
export function canEnroll(id, email) {
  return typeof email === 'string' && cohort[sha256(id + ':' + email.trim().toLowerCase())] === 'new'
}

function privateQr(uri) {
  // Auth may return literal SVG, including fragment characters in its colours.
  const raw = /^data:image\/svg\+xml[^,]*,\s*(<.*)$/is.exec(uri)
  return raw ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(raw[1]) : uri
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
async function digest(value) {
  const bytes = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('')
}
function guard(ok) { if (!ok) throw new Error('Migration unavailable') }
export function migration(auth, id, alive) {
  let sid, running = false
  async function current() {
    const r = await auth.getSession()
    const c = correlateSession(r.data?.session, id)
    guard(alive() && !r.error && c && (!sid || sid === c.sessionId))
    sid = c.sessionId
    return c
  }
  async function inspect() {
    const c = await current()
    const r = await auth.getUser(c.token)
    const u = r.data?.user
    guard(!r.error && u?.id === id)
    const list = await auth.mfa.listFactors()
    guard(!list.error && Array.isArray(list.data?.all))
    const mode = cohort[await digest(id + ':' + u.email.trim().toLowerCase())]
    guard(mode && (await current()).token === c.token)
    const fs = list.data.all.filter(f => f.factor_type === 'totp')
    guard(fs.length === list.data.all.length && fs.length <= 1 && (!fs.length || uuid.test(fs[0].id)))
    return { mode, factor: fs[0], aal: c.aal }
  }
  async function receipt(expected) {
    const { factor, aal } = await inspect()
    guard(aal === 'aal2' && factor?.status === 'verified' && factor.id === expected)
    const proof = await digest(sid + ':' + factor.id)
    guard((await current()).aal === 'aal2')
    return { proof, id: factor.id }
  }
  async function exclusive(fn) {
    guard(!running && alive())
    running = true
    try { return await fn() } finally { running = false }
  }
  return {
    begin: () => exclusive(async () => {
      const { mode, factor } = await inspect()
      guard(mode === 'new')
      if (factor) {
        guard(factor.status === 'unverified')
        return { id: factor.id, qr: null }
      }
      const r = await auth.mfa.enroll({ factorType: 'totp', issuer: 'Duchess & Butler', friendlyName: 'Duchess Office' })
      const qr = r.data?.totp?.qr_code
      guard(!r.error && uuid.test(r.data?.id) && typeof qr === 'string' && /^data:image\/svg\+xml[;,]/i.test(qr))
      const now = await inspect()
      guard(now.factor?.id === r.data.id && now.factor.status === 'unverified')
      return { id: r.data.id, qr: privateQr(qr) }
    }),
    verify: (factorId, code) => exclusive(async () => {
      guard(typeof code === 'string' && /^\d{6}$/.test(code))
      const { mode, factor } = await inspect()
      guard(mode === 'new' && factor?.status === 'unverified' && factor.id === factorId)
      const r = await auth.mfa.challengeAndVerify({ factorId, code })
      guard(!r.error && r.data && alive())
      return receipt(factorId)
    }),
    receipt: factorId => exclusive(() => receipt(factorId))
  }
}
