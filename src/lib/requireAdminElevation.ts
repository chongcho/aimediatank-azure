import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import {
  getAdminReauthFromRequest,
  adminCookieAllowsPanel,
  adminCookieAllowsContentElevation,
  applySlidingAdminReauthCookie,
} from '@/lib/adminReauthCookie'

/** Authoritative DB check that a user currently holds the ADMIN role (defense-in-depth beyond JWT claims). */
export async function isDatabaseAdmin(userId: string | undefined | null): Promise<boolean> {
  if (!userId) return false
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true },
  })
  return typeof user?.role === 'string' && user.role.trim().toUpperCase() === 'ADMIN'
}

/** Valid Admin Panel elevation cookie (panel passphrase + 2FA), or legacy unsigned-scope cookie. */
export function requireAdminPanelElevation(
  request: Request,
  session: { user: { id: string } }
): NextResponse | null {
  const payload = getAdminReauthFromRequest(request)
  if (!payload || payload.userId !== session.user.id || !adminCookieAllowsPanel(payload)) {
    return NextResponse.json({ error: 'Re-authentication required' }, { status: 403 })
  }
  return null
}

/** Login Step 2 and/or Admin Panel verification cookie — required for cross-user content mutations. */
export function requireAdminContentElevation(
  request: Request,
  session: { user: { id: string } }
): NextResponse | null {
  const payload = getAdminReauthFromRequest(request)
  if (!payload || payload.userId !== session.user.id || !adminCookieAllowsContentElevation(payload)) {
    return NextResponse.json(
      { error: 'Admin verification required', code: 'ADMIN_CONTENT_ELEVATION_REQUIRED' },
      { status: 403 }
    )
  }
  return null
}

/** Renew panel/app elevation on a successful admin API response. */
export function withSlidingAdminElevation(
  response: NextResponse,
  request: Request,
  session: { user: { id: string } }
): NextResponse {
  return applySlidingAdminReauthCookie(response, request, session.user.id)
}
