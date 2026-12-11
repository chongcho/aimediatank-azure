import { X509Certificate } from 'crypto'
import { compactVerify, importPKCS8, importX509, SignJWT } from 'jose'
import { APPLE_BUNDLE_ID } from '@/lib/appleIapCatalog'

/**
 * Official SHA-256 fingerprint of Apple Root CA - G3 (immutable Apple root used to sign
 * all StoreKit 2 & App Store Server Notifications V2 JWS chains in Production and Sandbox).
 */
const APPLE_ROOT_CA_G3_SHA256 =
  '63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179'

export type AppleTransactionPayload = {
  transactionId: string
  originalTransactionId: string
  productId: string
  bundleId: string
  /** ms since epoch; subscriptions only */
  expiresDate?: number
  purchaseDate?: number
  /** ms since epoch; present when Apple refunded/revoked the transaction */
  revocationDate?: number
  type?: string
  environment?: string
  appAccountToken?: string
}

export class AppleIapVerificationError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message)
    this.name = 'AppleIapVerificationError'
  }
}

function base64UrlToBuffer(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/')
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
  return Buffer.from(padded + pad, 'base64')
}

/** Decode StoreKit 2 JWS payload (unsigned decode). Always verify via verifyAppleTransactionJws. */
export function decodeAppleTransactionJws(jws: string): AppleTransactionPayload {
  const parts = jws.trim().split('.')
  if (parts.length !== 3) {
    throw new AppleIapVerificationError('Invalid Apple transaction JWS', 400)
  }
  let raw: Record<string, unknown>
  try {
    const json = base64UrlToBuffer(parts[1]).toString('utf8')
    raw = JSON.parse(json) as Record<string, unknown>
  } catch {
    throw new AppleIapVerificationError('Malformed Apple transaction JWS payload', 400)
  }
  const transactionId = String(raw.transactionId || '')
  const originalTransactionId = String(raw.originalTransactionId || transactionId)
  const productId = String(raw.productId || '')
  const bundleId = String(raw.bundleId || '')
  if (!transactionId || !productId) {
    throw new AppleIapVerificationError('Apple transaction missing transactionId or productId', 400)
  }
  return {
    transactionId,
    originalTransactionId,
    productId,
    bundleId,
    expiresDate: typeof raw.expiresDate === 'number' ? raw.expiresDate : undefined,
    purchaseDate: typeof raw.purchaseDate === 'number' ? raw.purchaseDate : undefined,
    revocationDate: typeof raw.revocationDate === 'number' ? raw.revocationDate : undefined,
    type: typeof raw.type === 'string' ? raw.type : undefined,
    environment: typeof raw.environment === 'string' ? raw.environment : undefined,
    appAccountToken: typeof raw.appAccountToken === 'string' ? raw.appAccountToken : undefined,
  }
}

function appleApiCredentials(): {
  issuerId: string
  keyId: string
  privateKey: string
  bundleId: string
} | null {
  const issuerId = process.env.APPLE_IAP_ISSUER_ID?.trim()
  const keyId = process.env.APPLE_IAP_KEY_ID?.trim()
  const privateKey = process.env.APPLE_IAP_PRIVATE_KEY?.replace(/\\n/g, '\n').trim()
  const bundleId = APPLE_BUNDLE_ID
  if (!issuerId || !keyId || !privateKey) return null
  return { issuerId, keyId, privateKey, bundleId }
}

async function createAppStoreServerToken(creds: {
  issuerId: string
  keyId: string
  privateKey: string
  bundleId: string
}): Promise<string> {
  const key = await importPKCS8(creds.privateKey, 'ES256')
  return new SignJWT({ bid: creds.bundleId })
    .setProtectedHeader({ alg: 'ES256', kid: creds.keyId, typ: 'JWT' })
    .setIssuer(creds.issuerId)
    .setIssuedAt()
    .setExpirationTime('50m')
    .setAudience('appstoreconnect-v1')
    .sign(key)
}

async function fetchAppleTransaction(
  transactionId: string,
  environment: 'Production' | 'Sandbox'
): Promise<AppleTransactionPayload | null> {
  const creds = appleApiCredentials()
  if (!creds) return null
  const host =
    environment === 'Sandbox'
      ? 'https://api.storekit-sandbox.itunes.apple.com'
      : 'https://api.storekit.itunes.apple.com'
  const token = await createAppStoreServerToken(creds)
  const res = await fetch(`${host}/inApps/v1/transactions/${encodeURIComponent(transactionId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    console.error('[apple-iap] getTransaction failed', environment, res.status, text.slice(0, 300))
    return null
  }
  const body = (await res.json()) as { signedTransactionInfo?: string }
  if (!body.signedTransactionInfo) return null
  return decodeAppleTransactionJws(body.signedTransactionInfo)
}

function derBase64ToPem(derBase64: string): string {
  const clean = derBase64.replace(/\s+/g, '')
  const lines = clean.match(/.{1,64}/g)?.join('\n') || clean
  return `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----`
}

function normalizeFingerprint(fp: string): string {
  return fp.replace(/:/g, '').trim().toUpperCase()
}

/**
 * Cryptographically verify a StoreKit 2 JWS offline using its x5c certificate chain:
 * 1. Header must use alg=ES256 and include an x5c chain of 2..4 X.509 certificates.
 * 2. Every certificate must be validly signed by the next certificate in the chain.
 * 3. The root certificate's SHA-256 fingerprint must match Apple Root CA - G3.
 * 4. The JWS signature must verify against the leaf certificate's public key.
 */
async function verifyAppleJwsOffline(jws: string): Promise<AppleTransactionPayload> {
  const parts = jws.trim().split('.')
  if (parts.length !== 3) {
    throw new AppleIapVerificationError('Invalid Apple transaction JWS', 400)
  }

  let header: { alg?: unknown; x5c?: unknown }
  try {
    header = JSON.parse(base64UrlToBuffer(parts[0]).toString('utf8')) as {
      alg?: unknown
      x5c?: unknown
    }
  } catch {
    throw new AppleIapVerificationError('Malformed Apple transaction JWS header', 400)
  }

  if (header.alg !== 'ES256') {
    throw new AppleIapVerificationError('Unsupported Apple JWS algorithm', 400)
  }
  if (!Array.isArray(header.x5c) || header.x5c.length < 2 || header.x5c.length > 4) {
    throw new AppleIapVerificationError('Apple transaction JWS missing x5c certificate chain', 400)
  }

  const pems: string[] = []
  const certs: X509Certificate[] = []
  for (const entry of header.x5c) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new AppleIapVerificationError('Invalid x5c certificate entry in Apple JWS', 400)
    }
    try {
      const pem = derBase64ToPem(entry)
      pems.push(pem)
      certs.push(new X509Certificate(pem))
    } catch {
      throw new AppleIapVerificationError('Unparseable X.509 certificate in Apple JWS', 400)
    }
  }

  // Verify each certificate in the chain is signed by its issuer
  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i].verify(certs[i + 1].publicKey)) {
      throw new AppleIapVerificationError('Apple JWS certificate chain signature invalid', 400)
    }
  }

  // Verify the root certificate is Apple Root CA - G3
  const rootCert = certs[certs.length - 1]
  if (normalizeFingerprint(rootCert.fingerprint256) !== APPLE_ROOT_CA_G3_SHA256) {
    throw new AppleIapVerificationError('Apple JWS root certificate is not trusted', 400)
  }

  // Verify the ES256 JWS signature using the verified leaf certificate
  try {
    const leafKey = await importX509(pems[0], 'ES256')
    await compactVerify(jws.trim(), leafKey)
  } catch {
    throw new AppleIapVerificationError('Apple transaction JWS signature verification failed', 400)
  }

  const payload = decodeAppleTransactionJws(jws)
  if (!payload.bundleId || payload.bundleId !== APPLE_BUNDLE_ID) {
    throw new AppleIapVerificationError(
      `Bundle ID mismatch: ${payload.bundleId || '(missing)'}`,
      400
    )
  }
  if (typeof payload.revocationDate === 'number') {
    throw new AppleIapVerificationError('Apple transaction has been revoked', 400)
  }
  return payload
}

/**
 * Validate a StoreKit 2 transaction JWS (fail-closed).
 * - Always verifies the Apple Root CA - G3 x5c certificate chain + ES256 JWS signature offline
 *   (requires no APPLE_IAP_* env vars, works in both Production and Sandbox).
 * - When APPLE_IAP_ISSUER_ID / KEY_ID / PRIVATE_KEY are also configured, additionally confirms
 *   the transaction with Apple's App Store Server API.
 */
export async function verifyAppleTransactionJws(jws: string): Promise<AppleTransactionPayload> {
  // Explicit dev-only bypass for local Xcode StoreKit configuration testing (self-signed certs)
  if (process.env.NODE_ENV !== 'production' && process.env.APPLE_IAP_ALLOW_UNVERIFIED === 'true') {
    const decoded = decodeAppleTransactionJws(jws)
    if (!decoded.bundleId || decoded.bundleId !== APPLE_BUNDLE_ID) {
      throw new AppleIapVerificationError(
        `Bundle ID mismatch: ${decoded.bundleId || '(missing)'}`,
        400
      )
    }
    if (typeof decoded.revocationDate === 'number') {
      throw new AppleIapVerificationError('Apple transaction has been revoked', 400)
    }
    return decoded
  }

  // 1. Cryptographically verify the StoreKit 2 JWS against Apple Root CA - G3 (works without API keys)
  const offlineVerified = await verifyAppleJwsOffline(jws)

  // 2. If App Store Server API credentials are configured, also confirm live status with Apple
  const creds = appleApiCredentials()
  if (!creds) {
    return offlineVerified
  }

  const envHint =
    offlineVerified.environment === 'Sandbox' || offlineVerified.environment === 'Xcode'
      ? 'Sandbox'
      : 'Production'
  const verified =
    (await fetchAppleTransaction(offlineVerified.transactionId, envHint)) ||
    (await fetchAppleTransaction(
      offlineVerified.transactionId,
      envHint === 'Production' ? 'Sandbox' : 'Production'
    ))

  if (!verified) {
    console.error(
      '[apple-iap] Server API verification failed for transaction',
      offlineVerified.transactionId
    )
    throw new AppleIapVerificationError(
      'Unable to verify Apple transaction with App Store Server API',
      400
    )
  }

  if (!verified.bundleId || verified.bundleId !== APPLE_BUNDLE_ID) {
    throw new AppleIapVerificationError(
      `Bundle ID mismatch after Apple verify: ${verified.bundleId || '(missing)'}`,
      400
    )
  }
  if (verified.transactionId !== offlineVerified.transactionId) {
    throw new AppleIapVerificationError('Transaction ID mismatch after Apple verify', 400)
  }
  if (verified.originalTransactionId !== offlineVerified.originalTransactionId) {
    throw new AppleIapVerificationError('Original transaction ID mismatch after Apple verify', 400)
  }
  if (verified.productId !== offlineVerified.productId) {
    throw new AppleIapVerificationError('Product ID mismatch after Apple verify', 400)
  }
  if (typeof verified.revocationDate === 'number') {
    throw new AppleIapVerificationError('Apple transaction has been revoked', 400)
  }
  return verified
}

/** App Store Server API subscription status codes. */
export type AppleSubscriptionStatusCode = 1 | 2 | 3 | 4 | 5

export type AppleSubscriptionStatusSummary = {
  status: AppleSubscriptionStatusCode | null
  autoRenewStatus: number | null
  /** Product currently entitled (active period). */
  productId: string | null
  /** Product that will renew next (may differ after a scheduled upgrade/downgrade). */
  autoRenewProductId: string | null
  expiresDateMs: number | null
  originalTransactionId: string
  environment: 'Production' | 'Sandbox'
  signedTransactionInfo: string | null
}

function decodeRenewalInfo(jws: string | undefined | null): {
  autoRenewStatus?: number
  productId?: string
  autoRenewProductId?: string
} {
  if (!jws) return {}
  try {
    const parts = jws.trim().split('.')
    if (parts.length !== 3) return {}
    const raw = JSON.parse(base64UrlToBuffer(parts[1]).toString('utf8')) as Record<string, unknown>
    return {
      autoRenewStatus: typeof raw.autoRenewStatus === 'number' ? raw.autoRenewStatus : undefined,
      productId: typeof raw.productId === 'string' ? raw.productId : undefined,
      autoRenewProductId:
        typeof raw.autoRenewProductId === 'string' ? raw.autoRenewProductId : undefined,
    }
  } catch {
    return {}
  }
}

async function fetchSubscriptionStatusesOnce(
  originalTransactionId: string,
  environment: 'Production' | 'Sandbox'
): Promise<AppleSubscriptionStatusSummary | null> {
  const creds = appleApiCredentials()
  if (!creds) return null
  const host =
    environment === 'Sandbox'
      ? 'https://api.storekit-sandbox.itunes.apple.com'
      : 'https://api.storekit.itunes.apple.com'
  const token = await createAppStoreServerToken(creds)
  const res = await fetch(
    `${host}/inApps/v1/subscriptions/${encodeURIComponent(originalTransactionId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    console.error(
      '[apple-iap] getSubscriptionStatuses failed',
      environment,
      res.status,
      text.slice(0, 300)
    )
    return null
  }
  const body = (await res.json()) as {
    data?: Array<{
      lastTransactions?: Array<{
        originalTransactionId?: string
        status?: number
        signedTransactionInfo?: string
        signedRenewalInfo?: string
      }>
    }>
  }
  const last = body.data?.[0]?.lastTransactions?.[0]
  if (!last) {
    return {
      status: null,
      autoRenewStatus: null,
      productId: null,
      autoRenewProductId: null,
      expiresDateMs: null,
      originalTransactionId,
      environment,
      signedTransactionInfo: null,
    }
  }
  const txn = last.signedTransactionInfo
    ? decodeAppleTransactionJws(last.signedTransactionInfo)
    : null
  const renewal = decodeRenewalInfo(last.signedRenewalInfo)
  const status =
    typeof last.status === 'number' && last.status >= 1 && last.status <= 5
      ? (last.status as AppleSubscriptionStatusCode)
      : null
  return {
    status,
    autoRenewStatus:
      typeof renewal.autoRenewStatus === 'number' ? renewal.autoRenewStatus : null,
    productId: txn?.productId ?? renewal.productId ?? null,
    autoRenewProductId: renewal.autoRenewProductId ?? null,
    expiresDateMs: txn?.expiresDate ?? null,
    originalTransactionId,
    environment,
    signedTransactionInfo: last.signedTransactionInfo ?? null,
  }
}

/**
 * Load subscription status for an originalTransactionId (Production then Sandbox).
 * Returns null when App Store Server API credentials are not configured.
 */
export async function fetchAppleSubscriptionStatuses(
  originalTransactionId: string
): Promise<AppleSubscriptionStatusSummary | null> {
  const creds = appleApiCredentials()
  if (!creds) return null
  return (
    (await fetchSubscriptionStatusesOnce(originalTransactionId, 'Production')) ||
    (await fetchSubscriptionStatusesOnce(originalTransactionId, 'Sandbox'))
  )
}
