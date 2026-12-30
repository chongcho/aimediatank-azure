import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { getOrCreatePayoutProfile, maskAccountNumber, parseEftDetails } from '@/lib/sellerEarnings'
import {
  createStripeConnectAccount,
  createStripeConnectOnboardingLink,
  refreshStripeConnectStatus,
} from '@/lib/sellerPayoutProviders'
import { isStripeConfigured } from '@/lib/stripe'

export const dynamic = 'force-dynamic'

function appOrigin() {
  return (process.env.NEXTAUTH_URL || 'https://aimediatank.com').replace(/\/$/, '')
}

export async function POST(request: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = (await request.json().catch(() => ({}))) as {
      action?: string
      paypalEmail?: string
      accountName?: string
      bankName?: string
      routingNumber?: string
      accountNumber?: string
      accountType?: string
    }
    const profile = await getOrCreatePayoutProfile(session.user.id)

    if (body.action === 'savePaypal') {
      const email = String(body.paypalEmail || '').trim().toLowerCase()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return NextResponse.json({ error: 'Enter a valid PayPal email' }, { status: 400 })
      }
      const updated = await prisma.sellerPayoutProfile.update({
        where: { userId: session.user.id },
        data: { paypalEmail: email },
      })
      return NextResponse.json({ paypalEmail: updated.paypalEmail })
    }

    if (body.action === 'saveEft') {
      let details
      try {
        details = parseEftDetails({
          ...body,
          accountNumber: String(body.accountNumber || '').trim() || profile.eftAccountNumber,
        })
      } catch (error: any) {
        return NextResponse.json({ error: error.message || 'Enter valid EFT bank details' }, { status: 400 })
      }
      const updated = await prisma.sellerPayoutProfile.update({
        where: { userId: session.user.id },
        data: {
          eftAccountName: details.accountName,
          eftBankName: details.bankName,
          eftRoutingNumber: details.routingNumber,
          eftAccountNumber: details.accountNumber,
          eftAccountType: details.accountType,
        },
      })
      return NextResponse.json({
        eftAccountName: updated.eftAccountName,
        eftBankName: updated.eftBankName,
        eftRoutingNumber: updated.eftRoutingNumber,
        eftAccountLast4: maskAccountNumber(updated.eftAccountNumber),
        eftAccountType: updated.eftAccountType,
      })
    }

    if (body.action === 'startStripe') {
      if (!isStripeConfigured()) {
        return NextResponse.json({ error: 'Stripe is not configured' }, { status: 500 })
      }
      let accountId = profile.stripeConnectAccountId
      if (!accountId) {
        accountId = await createStripeConnectAccount(session.user.email || '', session.user.id)
        await prisma.sellerPayoutProfile.update({
          where: { userId: session.user.id },
          data: { stripeConnectAccountId: accountId },
        })
      }
      const origin = appOrigin()
      const url = await createStripeConnectOnboardingLink({
        accountId,
        refreshUrl: `${origin}/earnings?connect=refresh`,
        returnUrl: `${origin}/earnings?connect=return`,
      })
      return NextResponse.json({ url })
    }

    if (body.action === 'refreshStripe') {
      if (!profile.stripeConnectAccountId) {
        return NextResponse.json({ stripeOnboardingComplete: false })
      }
      const complete = await refreshStripeConnectStatus(profile.stripeConnectAccountId)
      await prisma.sellerPayoutProfile.update({
        where: { userId: session.user.id },
        data: { stripeOnboardingComplete: complete },
      })
      return NextResponse.json({ stripeOnboardingComplete: complete })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (error: any) {
    console.error('Payout profile error:', error)
    return NextResponse.json({ error: error.message || 'Failed to update payout profile' }, { status: 500 })
  }
}
