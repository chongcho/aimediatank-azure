import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import {
  SELLER_PAYOUT_MINIMUM_USD,
  backfillSellerEarnings,
  getOrCreatePayoutProfile,
  getSellerBalance,
  maskAccountNumber,
  profileHasEft,
  redactEftDestination,
} from '@/lib/sellerEarnings'
import { isPayPalConfigured, refreshStripeConnectStatus } from '@/lib/sellerPayoutProviders'
import { isStripeConfigured } from '@/lib/stripe'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    await backfillSellerEarnings(session.user.id)
    const profile = await getOrCreatePayoutProfile(session.user.id)
    if (!profile.earningsViewedAt) {
      await prisma.sellerPayoutProfile.update({
        where: { userId: session.user.id },
        data: { earningsViewedAt: new Date() },
      })
    }
    if (profile.stripeConnectAccountId && isStripeConfigured()) {
      try {
        const complete = await refreshStripeConnectStatus(profile.stripeConnectAccountId)
        if (complete !== profile.stripeOnboardingComplete) {
          await prisma.sellerPayoutProfile.update({
            where: { userId: session.user.id },
            data: { stripeOnboardingComplete: complete },
          })
          profile.stripeOnboardingComplete = complete
        }
      } catch (error) {
        console.error('Stripe Connect status refresh error:', error)
      }
    }

    const [balance, earnings, payouts] = await Promise.all([
      getSellerBalance(session.user.id),
      prisma.sellerEarning.findMany({
        where: { sellerId: session.user.id },
        include: {
          purchase: {
            select: {
              completedAt: true,
              createdAt: true,
              media: { select: { id: true, title: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      prisma.sellerPayout.findMany({
        where: { sellerId: session.user.id },
        orderBy: { requestedAt: 'desc' },
        take: 50,
      }),
    ])

    return NextResponse.json({
      minimumPayout: SELLER_PAYOUT_MINIMUM_USD,
      earningsViewedAt: profile.earningsViewedAt || new Date().toISOString(),
      balance,
      payoutProfile: {
        stripeConnectAccountId: profile.stripeConnectAccountId,
        stripeOnboardingComplete: profile.stripeOnboardingComplete,
        paypalEmail: profile.paypalEmail,
        eftAccountName: profile.eftAccountName,
        eftBankName: profile.eftBankName,
        eftRoutingNumber: profile.eftRoutingNumber,
        eftAccountLast4: maskAccountNumber(profile.eftAccountNumber),
        eftAccountType: profile.eftAccountType,
        eftReady: profileHasEft(profile),
      },
      providers: {
        stripe: isStripeConfigured(),
        paypal: isPayPalConfigured(),
      },
      earnings: earnings.map((earning) => ({
        id: earning.id,
        source: earning.source,
        saleAmount: earning.saleAmount,
        chargedAmount: earning.chargedAmount,
        appleFee: earning.appleFee,
        netProceeds: earning.netProceeds,
        ownerAmount: earning.ownerAmount,
        status: earning.status,
        createdAt: earning.createdAt,
        soldAt: earning.purchase.completedAt || earning.purchase.createdAt,
        mediaTitle: earning.purchase.media.title,
        mediaId: earning.purchase.media.id,
      })),
      payouts: payouts.map((payout) => ({
        ...payout,
        destination: payout.method === 'eft' ? redactEftDestination(payout.destination) : payout.destination,
      })),
    })
  } catch (error) {
    console.error('Earnings fetch error:', error)
    return NextResponse.json({ error: 'Failed to load earnings' }, { status: 500 })
  }
}
