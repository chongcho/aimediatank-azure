import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import bcrypt from 'bcryptjs'
import { verifyCode } from '@/lib/verificationCodes'
import {
  checkRateLimit,
  getRequestClientIp,
  rateLimitExceededResponse,
} from '@/lib/rateLimit'

export const dynamic = 'force-dynamic'

// Reset password with verified code
export async function POST(request: Request) {
  try {
    const ip = getRequestClientIp(request)
    const ipRl = checkRateLimit(`reset-password:ip:${ip}`, {
      limit: 10,
      windowMs: 15 * 60 * 1000,
    })
    if (!ipRl.allowed) return rateLimitExceededResponse(ipRl.retryAfterSec)

    const { email, code, newPassword } = await request.json()

    if (
      !email ||
      !code ||
      !newPassword ||
      typeof email !== 'string' ||
      typeof code !== 'string' ||
      typeof newPassword !== 'string'
    ) {
      return NextResponse.json(
        { error: 'Email, code, and new password are required' },
        { status: 400 }
      )
    }

    if (newPassword.length < 6) {
      return NextResponse.json(
        { error: 'Password must be at least 6 characters' },
        { status: 400 }
      )
    }

    const normalizedEmail = email.trim().toLowerCase()

    // Constant-time verification + 5-attempt lockout + atomic consumption
    const check = await verifyCode(normalizedEmail, code, { consume: true })
    if (!check.valid) {
      return NextResponse.json(
        { error: check.error || 'Invalid reset code.' },
        { status: 400 }
      )
    }

    // Find user
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    })

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      )
    }

    // Hash new password (cost 12 matches registration)
    const hashedPassword = await bcrypt.hash(newPassword, 12)

    // Update user password
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword },
    })

    return NextResponse.json({
      success: true,
      message: 'Password reset successfully',
    })
  } catch (error) {
    console.error('Error resetting password:', error)
    return NextResponse.json(
      { error: 'Failed to reset password' },
      { status: 500 }
    )
  }
}

