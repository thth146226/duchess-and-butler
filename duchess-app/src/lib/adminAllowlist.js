import sha256 from 'js-sha256'

// Administrative identity allowlist.
// Email must come from a verified Supabase Auth user (auth.users / getUser).
// Do not read public.users.email — that column is not part of the contract.

// Fail closed when the five approved identities are not configured.
// The browser setting is public. Server and SQL checks remain mandatory.
const fixtures = process.env.NODE_ENV === 'test' && !process.env.REACT_APP_DUCHESS_ADMIN_BINDINGS
const configured = fixtures
  ? ["office1@example.invalid", "office2@example.invalid", "office3@example.invalid", "office4@example.invalid", "office5@example.invalid"]
  : (process.env.REACT_APP_DUCHESS_ADMIN_BINDINGS || '').split(',').map(normalizeAdministrativeIdentity)
export const APPROVED_ADMINISTRATIVE_IDENTITIES = Object.freeze(
  configured.length === 5 && new Set(configured).size === 5 &&
  (fixtures || configured.every(value => /^[a-f0-9]{64}$/.test(value))) ? configured : []
)

const APPROVED_IDENTITY_SET = new Set(APPROVED_ADMINISTRATIVE_IDENTITIES)

export const ADMINISTRATIVE_ROLES = Object.freeze(['admin', 'operations'])

export function normalizeAdministrativeIdentity(email) {
  if (typeof email !== 'string') return ''
  return email.trim().toLowerCase()
}

export function identityEmailFromVerifiedAuthUser(authUser) {
  if (!authUser || typeof authUser !== 'object') return ''
  return normalizeAdministrativeIdentity(authUser.email)
}

export function isApprovedAdministrativeIdentity(email, userId) {
  const normalized = normalizeAdministrativeIdentity(email)
  if (fixtures) return APPROVED_IDENTITY_SET.has(normalized)
  if (!normalized || typeof userId !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(userId)) return false
  return APPROVED_IDENTITY_SET.has(sha256(userId + ':' + normalized))
}

export function normalizeAdministrativeRole(role) {
  if (typeof role !== 'string') return ''
  return role.trim().toLowerCase()
}

export function isAdministrativeRole(role) {
  return ADMINISTRATIVE_ROLES.includes(normalizeAdministrativeRole(role))
}

export function isDelegatedPortalBoundary({ pathname = '', search = '' } = {}) {
  const path = String(pathname || '')
  let token = ''
  try {
    token = new URLSearchParams(String(search || '')).get('token') || ''
  } catch (_error) {
    token = ''
  }

  if (token) return 'driver_portal'
  if (path.startsWith('/portal/invite')) return 'portal_invite'
  if (path.startsWith('/portal/')) return 'client_portal'
  if (path.startsWith('/rewards/')) return 'rewards_portal'
  return null
}

export function evaluateAdministrativeAccess({
  email,
  userId,
  profile,
  allowedRoles,
  roleDeniedMessage = 'Forbidden',
} = {}) {
  const normalizedEmail = normalizeAdministrativeIdentity(email)
  const permittedRoles = Array.isArray(allowedRoles) && allowedRoles.length > 0
    ? allowedRoles.map(normalizeAdministrativeRole).filter(Boolean)
    : [...ADMINISTRATIVE_ROLES]

  if (!normalizedEmail) {
    return {
      ok: false,
      statusCode: 401,
      code: 'missing_identity',
      message: 'Unauthorised',
    }
  }

  if (!profile || typeof profile !== 'object') {
    return {
      ok: false,
      statusCode: 403,
      code: 'missing_profile',
      message: 'Forbidden',
    }
  }

  if (profile.active !== true) {
    return {
      ok: false,
      statusCode: 403,
      code: 'inactive',
      message: 'Your account is inactive.',
    }
  }

  const role = normalizeAdministrativeRole(profile.role)

  if (role === 'driver') {
    return {
      ok: false,
      statusCode: 403,
      code: 'driver_boundary',
      message: roleDeniedMessage,
    }
  }

  if (role === 'client') {
    return {
      ok: false,
      statusCode: 403,
      code: 'client_boundary',
      message: roleDeniedMessage,
    }
  }

  if (!permittedRoles.includes(role)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'role_not_permitted',
      message: roleDeniedMessage,
    }
  }

  if (!isApprovedAdministrativeIdentity(normalizedEmail, userId)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'unapproved_identity',
      message: 'Forbidden',
    }
  }

  return {
    ok: true,
    statusCode: 200,
    code: 'approved',
    message: 'OK',
    email: normalizedEmail,
    role,
  }
}

export function resolveAccessSurface({
  pathname = '',
  search = '',
  authUser = null,
  profile = null,
} = {}) {
  const boundary = isDelegatedPortalBoundary({ pathname, search })
  if (boundary) {
    return {
      surface: boundary,
      administrativeAllowlistApplied: false,
      decision: null,
    }
  }

  // Every non-delegated route is the administrative office. Never fall
  // through merely because the profile is missing or has a different role.
  const decision = evaluateAdministrativeAccess({
    email: identityEmailFromVerifiedAuthUser(authUser),
    userId: authUser?.id,
    profile,
  })

  // Profile state can lag an authentication transition. A positive
  // decision must belong to the current user, not a previous session.
  const bound = typeof authUser?.id === 'string' && authUser.id.trim() !== '' &&
    typeof profile?.id === 'string' && profile.id === authUser.id

  return {
    surface: 'administrative_office',
    administrativeAllowlistApplied: true,
    decision: decision.ok && !bound ? {
      ok: false,
      statusCode: 403,
      code: 'profile_identity_mismatch',
      message: 'Forbidden',
    } : decision,
  }
}
