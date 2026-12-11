const { execSync } = require('child_process')
const { version } = require('./package.json')

/** Short git SHA — same identifier in local dev, staging, and production builds. */
function resolveBuildId() {
  const fromEnv =
    process.env.NEXT_PUBLIC_BUILD_ID || process.env.BUILD_ID || process.env.GITHUB_SHA
  if (fromEnv) return fromEnv.slice(0, 7)
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'dev'
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone', // Required for Azure App Service
  env: {
    NEXT_PUBLIC_APP_VERSION: version,
    NEXT_PUBLIC_BUILD_ID: resolveBuildId(),
  },
  experimental: {
    serverComponentsExternalPackages: ['ffmpeg-static', 'ffprobe-static', 'dejavu-fonts-ttf'],
    outputFileTracingIncludes: {
      '/api/download/[mediaId]': [
        './node_modules/ffmpeg-static/**',
        './node_modules/ffprobe-static/**',
        './node_modules/dejavu-fonts-ttf/ttf/**',
        './public/fonts/**',
      ],
    },
    staleTimes: {
      dynamic: 300,
    },
  },
  images: {
    remotePatterns: [
      {
        protocol: 'http',
        hostname: 'localhost',
      },
      {
        protocol: 'https',
        hostname: '*.blob.core.windows.net',
      },
    ],
    unoptimized: true,
  },
  // Security and performance headers
  async headers() {
    const isProd = process.env.NODE_ENV === 'production'
    const cspDirectives = [
      "default-src 'self'",
      // Allows Next.js hydration scripts, Google AdSense, Kakao SDK, and Stripe.js while blocking arbitrary script hosts.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.googlesyndication.com https://partner.googleadservices.com https://*.adtrafficquality.google https://www.googletagmanager.com https://www.googletagservices.com https://adservice.google.com https://fundingchoicesmessages.google.com https://t1.kakaocdn.net https://js.stripe.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' data: blob: https:",
      "connect-src 'self' data: blob: https: wss:",
      "worker-src 'self' blob:",
      "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://googleads.g.doubleclick.net https://*.googlesyndication.com https://*.adtrafficquality.google https://www.google.com https://accounts.google.com https://appleid.apple.com",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self' https://checkout.stripe.com https://accounts.google.com https://appleid.apple.com https://kauth.kakao.com https://www.facebook.com https://login.microsoftonline.com https://login.live.com https://*.ciamlogin.com https://*.b2clogin.com",
      ...(isProd ? ['upgrade-insecure-requests'] : []),
    ].join('; ')

    const securityHeaders = [
      {
        key: 'X-Content-Type-Options',
        value: 'nosniff',
      },
      {
        key: 'X-Frame-Options',
        value: 'DENY',
      },
      {
        key: 'Referrer-Policy',
        value: 'strict-origin-when-cross-origin',
      },
      {
        key: 'Permissions-Policy',
        // camera/microphone=(self) allow getUserMedia on this origin (avatar photo, TalkChat voice calls).
        value: 'camera=(self), microphone=(self), geolocation=()',
      },
      {
        key: 'Cross-Origin-Opener-Policy',
        value: 'same-origin-allow-popups',
      },
      {
        key: 'Content-Security-Policy',
        value: cspDirectives,
      },
    ]
    // HSTS: enforce HTTPS for 1 year (production only; Azure serves HTTPS)
    if (isProd) {
      securityHeaders.push({
        key: 'Strict-Transport-Security',
        value: 'max-age=31536000; includeSubDomains; preload',
      })
    }
    return [
      {
        // OG card-image — security only; Cache-Control is set by the route handler.
        source: '/media/:mediaId/card-image',
        headers: [...securityHeaders],
      },
      {
        // API responses must not be cached by shared proxies/CDNs (route handlers may still override where public).
        source: '/api/((?!og-preview/|media/[^/]+/card-image$).*)',
        headers: [
          ...securityHeaders,
          {
            key: 'Cache-Control',
            value: 'no-store, no-cache, must-revalidate',
          },
        ],
      },
      {
        // Exclude card-image and /api — those rules set their own Cache-Control above.
        source: '/((?!api/|media/[^/]+/card-image$).*)',
        headers: [
          ...securityHeaders,
          {
            key: 'Cache-Control',
            value: 'public, max-age=0, must-revalidate',
          },
        ],
      },
      {
        // Cache static assets longer
        source: '/_next/static/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        // Cache images
        source: '/:path*.(jpg|jpeg|png|gif|webp|svg|ico)',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=86400, stale-while-revalidate=604800',
          },
        ],
      },
    ]
  },
  // Remove x-powered-by header
  poweredByHeader: false,
}

module.exports = nextConfig
