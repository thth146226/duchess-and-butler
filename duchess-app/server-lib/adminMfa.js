// Administrative MFA RPC consumer. Server-only; never use the service key.
const RPC_PATH = '/rest/v1/rpc/duchess_admin_mfa_expires_at'
const TRUST_MS = 1296000000
const CLOCK_TOLERANCE_MS = 60000
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/
const deny = () => ({ ok: false, statusCode: 403, message: 'Multi-factor authentication required.' })
const unavailable = () => ({ ok: false, statusCode: 503, message: 'Administrative authentication verification unavailable.' })

function isPublicKey(value) {
  if (typeof value !== 'string') return false
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true
  // Only a configuration-shape check, not JWT verification. Supabase
  // validates the actual key. Never accept a legacy service-role key.
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return false
  try {
    return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8')).role === 'anon'
  } catch {
    return false
  }
}

function rpcUrl(value) {
  try {
    const url = new URL(value)
    const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost'
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
    return `${url.origin}${RPC_PATH}`
  } catch {
    return null
  }
}

// Called only after verified Auth identity and role/active checks. The RPC
// itself independently validates the signed user JWT and live session state.
// No authorization decision is cached, and no timestamp comes from the caller.
export async function verifyAdministrativeMfa(token, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  if (typeof token !== 'string' || !token || /[^\x21-\x7e]|\s/.test(token)) return deny()
  const key = env.DUCHESS_SUPABASE_PUBLIC_KEY
  const url = rpcUrl(env.SUPABASE_URL || env.REACT_APP_SUPABASE_URL)
  if (!url || !isPublicKey(key) || key === env.SUPABASE_SERVICE_KEY || key === token || token === env.SUPABASE_SERVICE_KEY || typeof fetchImpl !== 'function') return unavailable()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Profile': 'public',
        'Content-Profile': 'public',
      },
      body: '{}',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (response.status !== 200) return unavailable()
    const data = await response.json()
    if (data === null) return deny()
    if (typeof data !== 'string' || !ISO_TIMESTAMP.test(data)) return unavailable()
    const expiry = Date.parse(data)
    const checkedAt = now()
    if (!Number.isFinite(expiry) || !Number.isFinite(checkedAt) || expiry > checkedAt + TRUST_MS + CLOCK_TOLERANCE_MS) return unavailable()
    if (expiry <= checkedAt) return deny()
    return { ok: true, expiresAt: new Date(expiry).toISOString() }
  } catch {
    // Do not log tokens, keys, or upstream response bodies.
    return unavailable()
  } finally {
    clearTimeout(timeout)
  }
}
