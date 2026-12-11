/**
 * SSRF-safe validation for media and thumbnail URLs.
 * Ensures server-side fetch / HEAD requests and persisted media URLs only target
 * trusted Azure Blob Storage (or explicitly configured media CDN) origins — never
 * cloud metadata services (169.254.169.254), loopback, private networks, or javascript: URIs.
 */

function parseStorageAccountHost(): string | null {
  const conn = process.env.AZURE_STORAGE_CONNECTION_STRING
  if (!conn) return null
  for (const part of conn.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    if (key === 'AccountName') {
      const account = part.slice(idx + 1).trim().toLowerCase()
      if (account && /^[a-z0-9]{3,24}$/.test(account)) {
        return `${account}.blob.core.windows.net`
      }
    }
  }
  return null
}

function getExtraTrustedHosts(): Set<string> {
  const hosts = new Set<string>()
  const raw = [
    process.env.AZURE_STORAGE_CDN_HOST,
    process.env.NEXT_PUBLIC_MEDIA_CDN_HOST,
  ]
  for (const entry of raw) {
    if (!entry) continue
    for (const part of entry.split(',')) {
      const cleaned = part
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '')
      if (cleaned) hosts.add(cleaned)
    }
  }
  return hosts
}

function isIpOrPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h.includes(':')) return true // IPv6 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true // Any IPv4 literal (including 169.254.169.254, 127.0.0.1, 10.x, etc.)
  return false
}

/**
 * Returns true if `rawUrl` is a safe HTTPS URL pointing to our Azure Blob Storage account
 * (or an explicitly configured CDN host).
 */
export function isTrustedStorageUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed || trimmed.length > 2048) return false

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }

  // Reject embedded credentials (https://user:pass@host)
  if (parsed.username || parsed.password) return false

  // Only allow HTTPS (never http:, file:, javascript:, data:, etc.)
  if (parsed.protocol !== 'https:') return false

  // Reject non-default ports
  if (parsed.port && parsed.port !== '443') return false

  const host = parsed.hostname.toLowerCase()
  if (!host || isIpOrPrivateHost(host)) return false

  const configuredStorageHost = parseStorageAccountHost()
  if (configuredStorageHost && host === configuredStorageHost) {
    return true
  }

  // Allow explicitly configured custom CDN hostnames
  if (getExtraTrustedHosts().has(host)) {
    return true
  }

  // Fallback when AZURE_STORAGE_CONNECTION_STRING is not set in local dev/CI:
  // still restrict strictly to valid *.blob.core.windows.net hostnames.
  if (!configuredStorageHost && /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(host)) {
    return true
  }

  return false
}
