import { createClient } from '@supabase/supabase-js'
import { HttpError, requireAdminOrOperations } from '../../server-lib/adminAuth.js'
import { verifyAdministrativeMfa } from '../../server-lib/adminMfa.js'
import {
  APPROVED_ADMINISTRATIVE_IDENTITIES,
  evaluateAdministrativeAccess,
  identityEmailFromVerifiedAuthUser,
  resolveAccessSurface,
} from './adminAllowlist'

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(),
}))
jest.mock('../../server-lib/adminMfa.js', () => ({ verifyAdministrativeMfa: jest.fn() }))

const APPROVED = [
  'office1@example.invalid',
  'office2@example.invalid',
  'office3@example.invalid',
  'office4@example.invalid',
  'office5@example.invalid',
]

function activeProfile(role) {
  return { id: 'user-1', role, active: true, name: 'Operator' }
}

function installSupabase({ user = null, userError = null, profile = null, profileError = null } = {}) {
  const single = jest.fn().mockResolvedValue({
    data: profile,
    error: profileError,
  })
  const eq = jest.fn(() => ({ single }))
  const select = jest.fn(() => ({ eq }))
  const from = jest.fn(() => ({ select }))
  const getUser = jest.fn().mockResolvedValue({
    data: { user },
    error: userError,
  })
  createClient.mockReturnValue({
    auth: { getUser },
    from,
  })
  return { select, eq, from, getUser }
}

function bearer(token) {
  return { headers: { authorization: `Bearer ${token}` } }
}

describe('administrative allowlist', () => {
  const originalUrl = process.env.SUPABASE_URL
  const originalKey = process.env.SUPABASE_SERVICE_KEY

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example.supabase.co'
    process.env.SUPABASE_SERVICE_KEY = 'service-role-test-key'
    createClient.mockReset()
    verifyAdministrativeMfa.mockReset()
    verifyAdministrativeMfa.mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = originalUrl
    if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_KEY
    else process.env.SUPABASE_SERVICE_KEY = originalKey
  })

  test('lists exactly the five approved administrative identities', () => {
    expect([...APPROVED_ADMINISTRATIVE_IDENTITIES]).toEqual(APPROVED)
  })

  test.each(APPROVED)('approves %s with an active administrative profile', async (email) => {
    installSupabase({
      user: { id: 'user-1', email },
      profile: activeProfile('admin'),
    })

    const result = await requireAdminOrOperations(bearer('valid-token'))

    expect(result.administrativeIdentity).toBe(email)
    expect(result.user.email).toBe(email)
    expect(result.profile.role).toBe('admin')
    expect(verifyAdministrativeMfa).toHaveBeenCalledWith('valid-token')
  })

  test('approves an allowlisted operations profile', () => {
    const decision = evaluateAdministrativeAccess({
      email: 'office5@example.invalid',
      profile: activeProfile('operations'),
    })

    expect(decision.ok).toBe(true)
    expect(decision.role).toBe('operations')
  })

  test('rejects an unapproved identity', async () => {
    installSupabase({
      user: { id: 'user-1', email: 'other@example.com' },
      profile: activeProfile('admin'),
    })

    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toMatchObject({
      name: 'Error',
      message: 'Forbidden',
      statusCode: 403,
    })

    const decision = evaluateAdministrativeAccess({
      email: 'other@example.com',
      profile: activeProfile('admin'),
    })
    expect(decision.ok).toBe(false)
    expect(decision.code).toBe('unapproved_identity')
    expect(verifyAdministrativeMfa).not.toHaveBeenCalled()
  })

  test('rejects an inactive identity', async () => {
    installSupabase({
      user: { id: 'user-1', email: 'office1@example.invalid' },
      profile: { id: 'user-1', role: 'admin', active: false, name: 'Operator' },
    })

    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toEqual(
      expect.any(HttpError),
    )
    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toMatchObject({
      message: 'Your account is inactive.',
      statusCode: 403,
    })

    expect(evaluateAdministrativeAccess({
      email: 'office1@example.invalid',
      profile: { role: 'admin', active: false },
    }).code).toBe('inactive')
  })

  test('rejects a missing profile', async () => {
    const supabase = installSupabase({
      user: { id: 'user-1', email: 'office1@example.invalid' },
      profile: null,
      profileError: { message: 'No rows' },
    })

    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toMatchObject({
      message: 'Forbidden',
      statusCode: 403,
    })
    expect(supabase.from).toHaveBeenCalledWith('users')

    expect(evaluateAdministrativeAccess({
      email: 'office1@example.invalid',
      profile: null,
    }).code).toBe('missing_profile')
  })

  test('rejects a missing token', async () => {
    await expect(requireAdminOrOperations({ headers: {} })).rejects.toMatchObject({
      message: 'Unauthorised',
      statusCode: 401,
    })
    await expect(requireAdminOrOperations({
      headers: { authorization: 'Bearer ' },
    })).rejects.toMatchObject({
      statusCode: 401,
    })
    expect(createClient).not.toHaveBeenCalled()
  })

  test('rejects an invalid token', async () => {
    const supabase = installSupabase({
      user: null,
      userError: { message: 'invalid JWT' },
    })

    await expect(requireAdminOrOperations(bearer('not-a-jwt'))).rejects.toMatchObject({
      message: 'Unauthorised',
      statusCode: 401,
    })
    expect(supabase.getUser).toHaveBeenCalledWith('not-a-jwt')
    expect(supabase.from).not.toHaveBeenCalled()
  })

  test('normalizes identity case and surrounding spaces', async () => {
    const supabase = installSupabase({
      user: { id: 'user-1', email: '  OFFICE1@EXAMPLE.INVALID  ' },
      profile: activeProfile('admin'),
    })

    const result = await requireAdminOrOperations(bearer('valid-token'))
    expect(result.administrativeIdentity).toBe('office1@example.invalid')
    expect(supabase.select).toHaveBeenCalledWith('id, role, active, name')
    expect(supabase.select.mock.calls[0][0]).not.toMatch(/email/i)
  })

  test('does not treat a public.users email or user_metadata email as identity', () => {
    expect(identityEmailFromVerifiedAuthUser({
      email: null,
      user_metadata: { email: 'office1@example.invalid' },
    })).toBe('')

    const fromProfileColumn = evaluateAdministrativeAccess({
      email: 'stranger@example.com',
      profile: {
        role: 'admin',
        active: true,
        email: 'office1@example.invalid',
      },
    })
    expect(fromProfileColumn.ok).toBe(false)
    expect(fromProfileColumn.code).toBe('unapproved_identity')

    const fromAuthEmail = evaluateAdministrativeAccess({
      email: identityEmailFromVerifiedAuthUser({
        email: 'OFFICE5@EXAMPLE.INVALID',
        user_metadata: { email: 'stranger@example.com' },
      }),
      profile: { role: 'admin', active: true, email: 'stranger@example.com' },
    })
    expect(fromAuthEmail.ok).toBe(true)
    expect(fromAuthEmail.email).toBe('office5@example.invalid')
  })

  test('keeps drivers and clients outside administrative authorization', () => {
    const driver = evaluateAdministrativeAccess({
      email: 'office1@example.invalid',
      profile: activeProfile('driver'),
    })
    const client = evaluateAdministrativeAccess({
      email: 'office2@example.invalid',
      profile: activeProfile('client'),
    })
    const unapprovedDriver = evaluateAdministrativeAccess({
      email: 'driver@example.com',
      profile: activeProfile('driver'),
    })

    expect(driver.ok).toBe(false)
    expect(driver.code).toBe('driver_boundary')
    expect(client.ok).toBe(false)
    expect(client.code).toBe('client_boundary')
    expect(unapprovedDriver.code).toBe('driver_boundary')
  })

  test('does not apply the administrative allowlist to driver, client, or public portals', () => {
    const authUser = { email: 'office1@example.invalid' }
    const profile = activeProfile('admin')

    expect(resolveAccessSurface({
      pathname: '/schedule',
      search: '?token=driver-link',
      authUser,
      profile,
    })).toMatchObject({
      surface: 'driver_portal',
      administrativeAllowlistApplied: false,
      decision: null,
    })

    expect(resolveAccessSurface({
      pathname: '/portal/invite',
      search: '',
      authUser: null,
      profile: null,
    })).toMatchObject({
      surface: 'portal_invite',
      administrativeAllowlistApplied: false,
    })

    expect(resolveAccessSurface({
      pathname: '/portal/home',
      search: '',
      authUser: { email: 'client@example.com' },
      profile: activeProfile('client'),
    })).toMatchObject({
      surface: 'client_portal',
      administrativeAllowlistApplied: false,
    })

    expect(resolveAccessSurface({
      pathname: '/rewards/abc',
      search: '',
    })).toMatchObject({
      surface: 'rewards_portal',
      administrativeAllowlistApplied: false,
    })

    expect(resolveAccessSurface({
      pathname: '/',
      search: '',
      authUser: { id: 'user-1', email: 'driver@example.com' },
      profile: activeProfile('driver'),
    })).toMatchObject({
      surface: 'administrative_office',
      administrativeAllowlistApplied: true,
      decision: { ok: false, code: 'driver_boundary' },
    })
  })

  test('fails closed for an administrative office session that is not allowlisted', () => {
    const denied = resolveAccessSurface({
      pathname: '/',
      search: '',
      authUser: { email: 'other@example.com' },
      profile: activeProfile('admin'),
    })
    const approved = resolveAccessSurface({
      pathname: '/',
      search: '',
      authUser: { id: 'user-1', email: 'office4@example.invalid' },
      profile: activeProfile('operations'),
    })

    expect(denied.administrativeAllowlistApplied).toBe(true)
    expect(denied.decision.ok).toBe(false)
    expect(denied.decision.code).toBe('unapproved_identity')
    expect(approved.decision.ok).toBe(true)
  })

  test('invite authorization stays admin-only even for an allowlisted operations user', () => {
    const decision = evaluateAdministrativeAccess({
      email: 'office3@example.invalid',
      profile: activeProfile('operations'),
      allowedRoles: ['admin'],
    })

    expect(decision.ok).toBe(false)
    expect(decision.code).toBe('role_not_permitted')
    expect(decision.statusCode).toBe(403)
  })

  test('fails closed when the verified auth user has no email', async () => {
    installSupabase({
      user: {
        id: 'user-1',
        email: '   ',
        user_metadata: { email: 'office1@example.invalid' },
      },
      profile: activeProfile('admin'),
    })

    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toMatchObject({
      message: 'Unauthorised',
      statusCode: 401,
    })
  })

  test.each([null, undefined, false, 0, 1, 'true'])('denies non-true active state (%p)', async (active) => {
    const user = { id: 'user-1', email: APPROVED[0] }
    const profile = { ...activeProfile('admin'), active }
    expect(evaluateAdministrativeAccess({ email: user.email, profile })).toMatchObject({
      ok: false, statusCode: 403, code: 'inactive',
    })
    installSupabase({ user, profile })
    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toMatchObject({ statusCode: 403 })
  })

  test.each([null, { role: 'driver' }, { role: 'client' }, { role: 'unknown' }, { role: null }])(
    'denies office access with invalid profile (%p)', (profileOverride) => {
      const profile = profileOverride === null ? null : { ...activeProfile('admin'), ...profileOverride }
      expect(resolveAccessSurface({
        pathname: '/', authUser: { id: 'user-1', email: APPROVED[0] }, profile,
      })).toMatchObject({ surface: 'administrative_office', administrativeAllowlistApplied: true, decision: { ok: false } })
    },
  )

  test.each([
    [undefined, 'user-1'], ['', 'user-1'], ['user-1', undefined], ['user-1', ''],
    ['user-2', 'user-1'], [' ', ' '],
  ])('denies unbound or stale profile (%p, %p)', (userId, profileId) => {
    expect(resolveAccessSurface({
      pathname: '/', authUser: { id: userId, email: APPROVED[0] },
      profile: { ...activeProfile('admin'), id: profileId },
    })).toMatchObject({ administrativeAllowlistApplied: true, decision: { ok: false, code: 'profile_identity_mismatch' } })
  })

  test.each([403, 503])('denies authorized identity when MFA gate returns %i', async statusCode => {
    installSupabase({ user: { id: 'user-1', email: APPROVED[0] }, profile: activeProfile('admin') })
    verifyAdministrativeMfa.mockResolvedValue({ ok: false, statusCode, message: 'Denied' })
    await expect(requireAdminOrOperations(bearer('valid-token'))).rejects.toMatchObject({ statusCode, message: 'Denied' })
    expect(verifyAdministrativeMfa).toHaveBeenCalledWith('valid-token')
  })

  test('allows matched active identity on the office route', () => {
    expect(resolveAccessSurface({
      pathname: '/', authUser: { id: 'user-1', email: APPROVED[0] }, profile: activeProfile('admin'),
    })).toMatchObject({ administrativeAllowlistApplied: true, decision: { ok: true } })
  })
})
