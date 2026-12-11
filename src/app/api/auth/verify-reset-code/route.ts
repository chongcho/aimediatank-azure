import { NextResponse } from 'next/server'
import { verifyCode } from '@/lib/verificationCodes'
import {
  checkRateLimit,
  getRequestClientIp,
  rateLimitExceededResponse,
} from '@/lib/rateLimit'

export const dynamic = 'force-dynamic'

// Verify the reset code (without consuming it - that happens on password reset)
export async function POST(request: Request) {
  try {
    const ip = getRequestClientIp(request)
    const ipRl = checkRateLimit(`verify-reset-code:ip:${ip}`, {
      limit: 10,
      windowMs: 15 * 60 * 1000,
    })
    if (!ipRl.allowed) return rateLimitExceededResponse(ipRl.retryAfterSec)

    const { email, code } = await request.json()

    if (!email || !code || typeof email !== 'string' || typeof code !== 'string') {
      return NextResponse.json(
        { valid: false, error: 'Email and code are required' },
        { status: 400 }
      )
    }

    const result = await verifyCode(email, code, { consume: false })
    if (!result.valid) {
      return NextResponse.json(
        { valid: false, error: result.error || 'Invalid reset code. Please try again.' },
        { status: 400 }
      )
    }

    // Code is valid - don't delete it yet, wait for password reset
    return NextResponse.json({
      valid: true,
      message: 'Code verified successfully',
    })
  } catch (error) {
    console.error('Error verifying reset code:', error)
    return NextResponse.json(
      { valid: false, error: 'Failed to verify code' },
      { status: 500 }
    )
  }
}

