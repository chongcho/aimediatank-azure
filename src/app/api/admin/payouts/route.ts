import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { requireAdminPanelElevation } from '@/lib/requireAdminElevation'
import {
  backfillSellerEarnings,
  markReservedEarningsPaid,
  releaseReservedEarnings,
} from '@/lib/sellerEarnings'
import { sendPayPalPayout, sendStripeConnectTransfer } from '@/lib/sellerPayoutProviders'

export const dynamic = 'force-dynamic'

async function requireAdmin(request: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user || session.user.role !== 'ADMIN') {
    return { error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  }
  const reauthErr = requireAdminPanelElevation(request, session)
  if (reauthErr) return { error: reauthErr }
  return { session }
}

async function logAdminAction(adminId: string, action: string, targetId: string, details?: unknown) {
  try {
    await prisma.adminAction.create({
      data: {
        adminId,
        action,
        targetType: 'SELLER_PAYOUT',
        targetId,
        details: details ? JSON.stringify(details) : null,
      },
    })
  } catch (error) {
    console.error('Failed to log admin payout action:', error)
  }
}

export async function GET(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (auth.error) return auth.error

    await backfillSellerEarnings()

    const payouts = await prisma.sellerPayout.findMany({
      include: {
        seller: {
          select: { id: true, username: true, name: true, legalName: true, email: true },
        },
      },
      orderBy: { requestedAt: 'desc' },
      take: 200,
    })
    const statusRank: Record<string, number> = {
      pending_approval: 0,
      failed: 1,
      paid: 2,
      rejected: 3,
    }
    payouts.sort((a, b) => (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9))

    const unpaid = await prisma.sellerEarning.groupBy({
      by: ['sellerId'],
      where: { status: { in: ['accumulated', 'reserved'] } },
      _sum: { ownerAmount: true },
    })
    const sellerIds = unpaid.map((row) => row.sellerId)
    const sellers = sellerIds.length
      ? await prisma.user.findMany({
          where: { id: { in: sellerIds } },
          select: { id: true, username: true, email: true, name: true },
        })
      : []
    const sellerById = new Map(sellers.map((seller) => [seller.id, seller]))

    return NextResponse.json({
      payouts,
      unpaidBalances: unpaid
        .map((row) => ({
          sellerId: row.sellerId,
          unpaid: Math.round((row._sum.ownerAmount || 0) * 100) / 100,
          seller: sellerById.get(row.sellerId) || null,
        }))
        .sort((a, b) => b.unpaid - a.unpaid),
    })
  } catch (error) {
    console.error('Admin payouts fetch error:', error)
    return NextResponse.json({ error: 'Failed to load payouts' }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (auth.error || !auth.session) return auth.error!

    const body = (await request.json().catch(() => ({}))) as {
      action?: string
      payoutId?: string
      note?: string
      reference?: string
    }
    const payoutId = String(body.payoutId || '')
    if (!payoutId) {
      return NextResponse.json({ error: 'Missing payoutId' }, { status: 400 })
    }

    const payout = await prisma.sellerPayout.findUnique({
      where: { id: payoutId },
      include: { seller: { select: { id: true, email: true, username: true } } },
    })
    if (!payout) {
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 })
    }

    if (body.action === 'reject') {
      if (!['pending_approval', 'failed'].includes(payout.status)) {
        return NextResponse.json({ error: 'Only pending or failed payouts can be rejected' }, { status: 400 })
      }
      if (payout.providerPayoutId) {
        return NextResponse.json(
          { error: 'This payout was already sent by the provider. Retry Pay to finish recording it.' },
          { status: 400 }
        )
      }
      await releaseReservedEarnings(payout.id)
      const updated = await prisma.sellerPayout.update({
        where: { id: payout.id },
        data: {
          status: 'rejected',
          adminNote: body.note || payout.adminNote,
          reviewedBy: auth.session.user.id,
          reviewedAt: new Date(),
        },
      })
      await logAdminAction(auth.session.user.id, 'REJECT_SELLER_PAYOUT', payout.id, {
        amount: payout.amount,
        method: payout.method,
      })
      await prisma.notification.create({
        data: {
          userId: payout.sellerId,
          type: 'system',
          title: 'Payout request rejected',
          message: body.note || 'Your payout request was rejected. The earnings are available again on the Earnings page.',
          link: '/earnings',
        },
      }).catch(() => {})
      return NextResponse.json({ payout: updated })
    }

    if (body.action !== 'approve') {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    if (!['pending_approval', 'failed'].includes(payout.status)) {
      return NextResponse.json({ error: 'Only pending or failed payouts can be paid' }, { status: 400 })
    }

    let providerPayoutId = payout.providerPayoutId || ''
    if (payout.method === 'eft' && !providerPayoutId) {
      const reference = String(body.reference || '').trim()
      if (!reference) {
        return NextResponse.json(
          { error: 'Enter the EFT confirmation number after sending the bank transfer' },
          { status: 400 }
        )
      }
    }
    try {
      if (!providerPayoutId) {
        if (payout.method === 'eft') {
          providerPayoutId = String(body.reference || '').trim()
        } else if (payout.method === 'paypal') {
          providerPayoutId = await sendPayPalPayout({
            payoutId: payout.id,
            email: payout.destination,
            amount: payout.amount,
          })
        } else {
          providerPayoutId = await sendStripeConnectTransfer({
            accountId: payout.destination,
            amount: payout.amount,
            payoutId: payout.id,
          })
        }
        await prisma.sellerPayout.update({
          where: { id: payout.id },
          data: { providerPayoutId },
        })
      }

      await markReservedEarningsPaid(payout.id)
      const updated = await prisma.sellerPayout.update({
        where: { id: payout.id },
        data: {
          status: 'paid',
          providerPayoutId,
          adminNote: body.note || payout.adminNote,
          reviewedBy: auth.session.user.id,
          reviewedAt: new Date(),
          paidAt: new Date(),
        },
      })
      await logAdminAction(auth.session.user.id, 'PAY_SELLER_PAYOUT', payout.id, {
        amount: payout.amount,
        method: payout.method,
        providerPayoutId,
      })
      await prisma.notification.create({
        data: {
          userId: payout.sellerId,
          type: 'system',
          title: 'Payout sent',
          message: `Your payout of $${payout.amount.toFixed(2)} was sent by ${
            payout.method === 'paypal' ? 'PayPal' : payout.method === 'eft' ? 'EFT' : 'Stripe'
          }.`,
          link: '/earnings',
        },
      }).catch(() => {})
      return NextResponse.json({ payout: updated })
    } catch (error: any) {
      const recordedId = providerPayoutId || payout.providerPayoutId || null
      const failNote = recordedId
        ? `Provider payout sent (${recordedId}), but recording failed: ${error?.message || 'database update failed'}`
        : error?.message || 'Provider payout failed'
      const failed = await prisma.sellerPayout.update({
        where: { id: payout.id },
        data: {
          status: 'failed',
          providerPayoutId: recordedId,
          adminNote: failNote,
          reviewedBy: auth.session.user.id,
          reviewedAt: new Date(),
        },
      })
      await logAdminAction(auth.session.user.id, 'FAIL_SELLER_PAYOUT', payout.id, {
        error: failNote,
        providerPayoutId: recordedId,
      })
      return NextResponse.json(
        { error: failNote, payout: failed },
        { status: 502 }
      )
    }
  } catch (error: any) {
    console.error('Admin payout action error:', error)
    return NextResponse.json({ error: error.message || 'Failed to process payout' }, { status: 500 })
  }
}
