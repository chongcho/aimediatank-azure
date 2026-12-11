import { NextResponse } from 'next/server'
import { verifyPhoneCode } from '@/lib/phoneVerificationCodes'
import {
  checkRateLimit,
  getRequestClientIp,
  rateLimitExceededResponse,
} from '@/lib/rateLimit'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const ip = getRequestClientIp(request)
    const ipRl = checkRateLimit(`verify-phone-code:ip:${ip}`, {
      limit: 10,
      windowMs: 15 * 60 * 1000,
    })
    if (!ipRl.allowed) return rateLimitExceededResponse(ipRl.retryAfterSec)

    const { phone, code } = await request.json()

    if (!phone || !code) {
      return NextResponse.json(
        { error: 'Phone and verification code are required' },
        { status: 400 }
      )
    }

    const result = await verifyPhoneCode(phone, code.trim())

    if (!result.valid) {
      return NextResponse.json(
        { valid: false, error: result.error },
        { status: 400 }
      )
    }

    return NextResponse.json({ valid: true })
  } catch (error) {
    console.error('Error verifying phone code:', error)
    return NextResponse.json(
      { error: 'Failed to verify code' },
      { status: 500 }
    )
  }
}
