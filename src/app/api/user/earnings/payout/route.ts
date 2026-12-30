import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import {
  SELLER_PAYOUT_MINIMUM_USD,
  backfillSellerEarnings,
  getOrCreatePayoutProfile,
  getSellerBalance,
  parseEftDetails,
  profileHasEft,
  redactEftDestination,
  reserveEarningsForPayout,
  serializeEftDestination,
} from '@/lib/sellerEarnings'
import { refreshStripeConnectStatus } from '@/lib/sellerPayoutProviders'
import { isStripeConfigured } from '@/lib/stripe'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { isSuspended: true },
    })
    if (user?.isSuspended) {
      return NextResponse.json({ error: 'Payouts are unavailable while this account is suspended' }, { status: 403 })
    }

    const body = (await request.json().catch(() => ({}))) as { method?: string; remaining?: boolean }
    const method =
      body.method === 'paypal' ? 'paypal' : body.method === 'eft' ? 'eft' : body.method === 'stripe' ? 'stripe' : ''
    if (!method) {
      return NextResponse.json({ error: 'Choose Stripe, PayPal, or EFT' }, { status: 400 })
    }

    await backfillSellerEarnings(session.user.id)
    const profile = await getOrCreatePayoutProfile(session.user.id)
    if (!profile.earningsViewedAt) {
      return NextResponse.json({ error: 'Open the Earnings page before requesting a payout' }, { status: 400 })
    }

    let destination = ''
    if (method === 'paypal') destination = profile.paypalEmail || ''
    else if (method === 'stripe') destination = profile.stripeConnectAccountId || ''
    else if (profileHasEft(profile)) {
      destination = serializeEftDestination(
        parseEftDetails({
          accountName: profile.eftAccountName,
          bankName: profile.eftBankName,
          routingNumber: profile.eftRoutingNumber,
          accountNumber: profile.eftAccountNumber,
          accountType: profile.eftAccountType,
        })
      )
    }
    if (!destination) {
      return NextResponse.json(
        {
          error:
            method === 'paypal'
              ? 'Save a PayPal email first'
              : method === 'eft'
                ? 'Save EFT bank details first'
                : 'Finish Stripe payout setup first',
        },
        { status: 400 }
      )
    }
    if (method === 'stripe') {
      let stripeReady = profile.stripeOnboardingComplete
      if (profile.stripeConnectAccountId && isStripeConfigured()) {
        stripeReady = await refreshStripeConnectStatus(profile.stripeConnectAccountId)
        if (stripeReady !== profile.stripeOnboardingComplete) {
          await prisma.sellerPayoutProfile.update({
            where: { userId: session.user.id },
            data: { stripeOnboardingComplete: stripeReady },
          })
        }
      }
      if (!stripeReady) {
        return NextResponse.json({ error: 'Finish Stripe payout setup first' }, { status: 400 })
      }
    }

    const pending = await prisma.sellerPayout.findFirst({
      where: { sellerId: session.user.id, status: { in: ['pending_approval', 'failed'] } },
    })
    if (pending) {
      return NextResponse.json({ error: 'A payout request is already waiting for review' }, { status: 400 })
    }

    const balance = await getSellerBalance(session.user.id)
    const amount = balance.accumulated
    const belowMinimum = amount + 1e-9 < SELLER_PAYOUT_MINIMUM_USD
    if (belowMinimum && !(body.remaining && amount > 0)) {
      return NextResponse.json(
        { error: `Payouts require at least $${SELLER_PAYOUT_MINIMUM_USD.toFixed(2)}` },
        { status: 400 }
      )
    }
    if (amount <= 0) {
      return NextResponse.json({ error: 'There is no accumulated balance to pay out' }, { status: 400 })
    }

    const payout = await prisma.sellerPayout.create({
      data: {
        sellerId: session.user.id,
        amount,
        method,
        destination,
        status: 'pending_approval',
        adminNote: belowMinimum ? 'Remaining balance payout' : null,
      },
    })

    try {
      const reserved = await reserveEarningsForPayout(session.user.id, payout.id, amount)
      if (Math.abs(reserved - amount) > 0.009) {
        throw new Error('Reserved earnings did not match the payout amount')
      }
    } catch (error) {
      const { releaseReservedEarnings } = await import('@/lib/sellerEarnings')
      await releaseReservedEarnings(payout.id)
      await prisma.sellerPayout.delete({ where: { id: payout.id } }).catch(() => {})
      throw error
    }

    return NextResponse.json({
      payout: {
        ...payout,
        destination: payout.method === 'eft' ? redactEftDestination(payout.destination) : payout.destination,
      },
    })
  } catch (error: any) {
    console.error('Payout request error:', error)
    return NextResponse.json({ error: error.message || 'Failed to request payout' }, { status: 500 })
  }
}
