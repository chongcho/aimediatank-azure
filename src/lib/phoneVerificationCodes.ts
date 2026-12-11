// Phone verification codes for two-step verification (sign up, etc.)
// Normalize phone to digits only for storage and lookup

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

export function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '')
}

export function generateCode(): string {
  return randomInt(100000, 1000000).toString()
}

export async function storePhoneCode(
  phone: string,
  code: string,
  expiresInMinutes: number = 10
): Promise<void> {
  const normalized = normalizePhone(phone)
  if (!normalized || normalized.length < 10) {
    throw new Error('Invalid phone number')
  }
  failedAttempts.delete(normalized)
  const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000)
  await prisma.phoneVerificationCode.upsert({
    where: { phone: normalized },
    update: { code, expiresAt },
    create: { phone: normalized, code, expiresAt },
  })
}

export async function verifyPhoneCode(
  phone: string,
  code: string
): Promise<{ valid: boolean; error?: string }> {
  const normalized = normalizePhone(phone)
  if (!normalized) {
    return { valid: false, error: 'Invalid phone number.' }
  }
  try {
    const row = await prisma.phoneVerificationCode.findUnique({
      where: { phone: normalized },
    })
    if (!row) {
      return { valid: false, error: 'No verification code found. Please request a new code.' }
    }
    if (new Date() > row.expiresAt) {
      failedAttempts.delete(normalized)
      await prisma.phoneVerificationCode.delete({ where: { phone: normalized } }).catch(() => {})
      return { valid: false, error: 'Verification code has expired. Please request a new code.' }
    }
    if (!codesMatchConstantTime(row.code, String(code).trim())) {
      const count = (failedAttempts.get(normalized) ?? 0) + 1
      if (count >= MAX_FAILED_ATTEMPTS) {
        failedAttempts.delete(normalized)
        await prisma.phoneVerificationCode.delete({ where: { phone: normalized } }).catch(() => {})
        return {
          valid: false,
          error: 'Too many invalid attempts. Please request a new verification code.',
        }
      }
      failedAttempts.set(normalized, count)
      return { valid: false, error: 'Invalid verification code. Please try again.' }
    }
    failedAttempts.delete(normalized)
    await prisma.phoneVerificationCode.delete({ where: { phone: normalized } }).catch(() => {})
    return { valid: true }
  } catch (error) {
    console.error('Error verifying phone code:', error)
    return { valid: false, error: 'Failed to verify code. Please try again.' }
  }
}
