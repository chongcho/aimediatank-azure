import { NextResponse } from 'next/server'
import { verifyCode } from '@/lib/verificationCodes'
import {
  checkRateLimit,
  getRequestClientIp,
  rateLimitExceededResponse,
} from '@/lib/rateLimit'

export const dynamic = 'force-dynamic'

// Verify the code
export async function POST(request: Request) {
  try {
    const ip = getRequestClientIp(request)
    const ipRl = checkRateLimit(`verify-code:ip:${ip}`, {
      limit: 10,
      windowMs: 15 * 60 * 1000,
    })
    if (!ipRl.allowed) return rateLimitExceededResponse(ipRl.retryAfterSec)

    const { email, code } = await request.json()

    if (!email || !code) {
      return NextResponse.json(
        { error: 'Email and code are required' },
        { status: 400 }
      )
    }

    const result = await verifyCode(email, code)

    if (!result.valid) {
      return NextResponse.json(
        { verified: false, error: result.error },
        { status: 400 }
      )
    }

    return NextResponse.json({
      verified: true,
      message: 'Email verified successfully',
    })
  } catch (error) {
    console.error('Error verifying code:', error)
    return NextResponse.json(
      { verified: false, error: 'Failed to verify code' },
      { status: 500 }
    )
  }
}
