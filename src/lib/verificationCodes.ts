// Database-backed verification codes storage
// Persists across serverless instances

import { randomInt, timingSafeEqual } from 'crypto'
import { prisma } from './prisma'

const MAX_FAILED_ATTEMPTS = 5
const failedAttempts = new Map<string, number>()

function codesMatchConstantTime(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

// Generate a cryptographically secure 6-digit code
export function generateCode(): string {
  return randomInt(100000, 1000000).toString()
}

// Store a verification code in database
export async function storeCode(email: string, code: string, expiresInMinutes: number = 10): Promise<void> {
  const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000)
  const normalizedEmail = email.toLowerCase()
  failedAttempts.delete(normalizedEmail)

  // Upsert: create or update existing code for this email
  await prisma.verificationCode.upsert({
    where: { email: normalizedEmail },
    update: { code, expiresAt },
    create: { email: normalizedEmail, code, expiresAt },
  })
}

async function recordFailedAttemptOrInvalidate(normalizedEmail: string): Promise<string> {
  const count = (failedAttempts.get(normalizedEmail) ?? 0) + 1
  if (count >= MAX_FAILED_ATTEMPTS) {
    failedAttempts.delete(normalizedEmail)
    await prisma.verificationCode.delete({ where: { email: normalizedEmail } }).catch(() => {})
    return 'Too many invalid attempts. Please request a new verification code.'
  }
  failedAttempts.set(normalizedEmail, count)
  return 'Invalid verification code. Please try again.'
}

// Verify a code (optionally consuming it). Enforces constant-time comparison and brute-force lockout.
export async function verifyCode(
  email: string,
  code: string,
  opts?: { consume?: boolean }
): Promise<{ valid: boolean; error?: string }> {
  const normalizedEmail = email.toLowerCase()
  const consume = opts?.consume !== false

  try {
    const storedData = await prisma.verificationCode.findUnique({
      where: { email: normalizedEmail },
    })

    if (!storedData) {
      return { valid: false, error: 'No verification code found. Please request a new code.' }
    }

    // Check if code expired
    if (new Date() > storedData.expiresAt) {
      failedAttempts.delete(normalizedEmail)
      await prisma.verificationCode.delete({
        where: { email: normalizedEmail },
      }).catch(() => {})
      return { valid: false, error: 'Verification code has expired. Please request a new code.' }
    }

    // Check if code matches (constant-time)
    if (!codesMatchConstantTime(storedData.code, String(code).trim())) {
      const error = await recordFailedAttemptOrInvalidate(normalizedEmail)
      return { valid: false, error }
    }

    failedAttempts.delete(normalizedEmail)
    if (consume) {
      await prisma.verificationCode.delete({
        where: { email: normalizedEmail },
      }).catch(() => {})
    }

    return { valid: true }
  } catch (error) {
    console.error('Error verifying code:', error)
    return { valid: false, error: 'Failed to verify code. Please try again.' }
  }
}

// Clean up expired codes (can be called periodically)
export async function cleanupExpiredCodes(): Promise<void> {
  await prisma.verificationCode.deleteMany({
    where: {
      expiresAt: { lt: new Date() },
    },
  })
}
