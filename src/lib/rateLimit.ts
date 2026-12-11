import { NextResponse } from 'next/server'
import { getClientIpFromHeaders } from '@/lib/clientIpFromRequest'

type Bucket = {
  count: number
  resetAt: number
}

const MAX_BUCKETS = 10_000
const buckets = new Map<string, Bucket>()
let lastSweepAt = 0

function sweepExpired(now: number) {
  if (now - lastSweepAt < 60_000 && buckets.size < MAX_BUCKETS) return
  lastSweepAt = now
  buckets.forEach((bucket, key) => {
    if (bucket.resetAt <= now) {
      buckets.delete(key)
    }
  })
  // Hard cap to prevent memory exhaustion under distributed IP flood
  if (buckets.size > MAX_BUCKETS) {
    const excess = buckets.size - Math.floor(MAX_BUCKETS * 0.8)
    let removed = 0
    buckets.forEach((_bucket, key) => {
      if (removed < excess) {
        buckets.delete(key)
        removed++
      }
    })
  }
}

export type RateLimitResult = {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

/**
 * In-memory fixed-window rate limiter with bounded memory.
 * Key should combine route prefix + IP / userId / target identifier.
 */
export function checkRateLimit(
  key: string,
  opts: { limit: number; windowMs: number }
): RateLimitResult {
  const now = Date.now()
  sweepExpired(now)

  const existing = buckets.get(key)
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + opts.windowMs })
    return {
      allowed: true,
      remaining: Math.max(0, opts.limit - 1),
      retryAfterSec: Math.ceil(opts.windowMs / 1000),
    }
  }

  existing.count += 1
  const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
  if (existing.count > opts.limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, opts.limit - existing.count),
    retryAfterSec,
  }
}

export function getRequestClientIp(request: Request): string {
  return getClientIpFromHeaders(request.headers) || 'unknown'
}

export function rateLimitExceededResponse(
  retryAfterSec: number,
  message = 'Too many requests. Please wait and try again.'
): NextResponse {
  return NextResponse.json(
    { error: message },
    {
      status: 429,
      headers: {
        'Retry-After': String(Math.max(1, retryAfterSec)),
      },
    }
  )
}
