import { getStripe, isStripeConfigured } from '@/lib/stripe'

export function isPayPalConfigured(): boolean {
  return Boolean(process.env.PAYPAL_CLIENT_ID?.trim() && process.env.PAYPAL_CLIENT_SECRET?.trim())
}

function paypalApiBase(): string {
  return process.env.PAYPAL_MODE === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com'
}

async function paypalAccessToken(): Promise<string> {
  const id = process.env.PAYPAL_CLIENT_ID?.trim()
  const secret = process.env.PAYPAL_CLIENT_SECRET?.trim()
  if (!id || !secret) throw new Error('PayPal is not configured')
  const auth = Buffer.from(`${id}:${secret}`).toString('base64')
  const res = await fetch(`${paypalApiBase()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  })
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string }
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || 'PayPal authentication failed')
  }
  return data.access_token
}

export async function sendPayPalPayout(params: {
  payoutId: string
  email: string
  amount: number
}): Promise<string> {
  const token = await paypalAccessToken()
  const res = await fetch(`${paypalApiBase()}/v1/payments/payouts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sender_batch_header: {
        sender_batch_id: params.payoutId,
        email_subject: 'You have a payout from AI Media Tank',
        email_message: 'Your AiMediaTank content sales payout has been sent.',
      },
      items: [
        {
          recipient_type: 'EMAIL',
          amount: { value: params.amount.toFixed(2), currency: 'USD' },
          receiver: params.email,
          note: 'AiMediaTank content owner payout',
          sender_item_id: params.payoutId,
        },
      ],
    }),
  })
  const data = (await res.json().catch(() => ({}))) as {
    batch_header?: { payout_batch_id?: string }
    message?: string
    details?: Array<{ issue?: string }>
  }
  if (!res.ok) {
    throw new Error(data.message || data.details?.[0]?.issue || 'PayPal payout failed')
  }
  return data.batch_header?.payout_batch_id || params.payoutId
}

export async function createStripeConnectAccount(email: string, userId: string): Promise<string> {
  if (!isStripeConfigured()) throw new Error('Stripe is not configured')
  const stripe = getStripe()
  const account = await stripe.accounts.create({
    type: 'express',
    email,
    capabilities: {
      transfers: { requested: true },
    },
    metadata: { userId },
  })
  return account.id
}

export async function createStripeConnectOnboardingLink(params: {
  accountId: string
  refreshUrl: string
  returnUrl: string
}): Promise<string> {
  const stripe = getStripe()
  const link = await stripe.accountLinks.create({
    account: params.accountId,
    refresh_url: params.refreshUrl,
    return_url: params.returnUrl,
    type: 'account_onboarding',
  })
  return link.url
}

export async function refreshStripeConnectStatus(accountId: string): Promise<boolean> {
  const stripe = getStripe()
  const account = await stripe.accounts.retrieve(accountId)
  return Boolean(account.payouts_enabled)
}

export async function sendStripeConnectTransfer(params: {
  accountId: string
  amount: number
  payoutId: string
}): Promise<string> {
  const stripe = getStripe()
  const transfer = await stripe.transfers.create(
    {
      amount: Math.round(params.amount * 100),
      currency: 'usd',
      destination: params.accountId,
      metadata: { payoutId: params.payoutId },
    },
    { idempotencyKey: `seller-payout-${params.payoutId}` }
  )
  return transfer.id
}
