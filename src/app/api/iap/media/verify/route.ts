import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { parseMediaUnlockProductId } from '@/lib/appleIapCatalog'
import { AppleIapVerificationError, verifyAppleTransactionJws } from '@/lib/appleIapVerify'
import { isNativeIosClientFromRequest } from '@/lib/iosAppStoreCompliance'

export const dynamic = 'force-dynamic'

/**
 * POST { signedTransaction: string, mediaId: string }
 * Completes a paid-media unlock via Apple consumable IAP (price-tier product).
 */
export async function POST(request: Request) {
  try {
    if (!isNativeIosClientFromRequest(request)) {
      return NextResponse.json({ error: 'Apple IAP is only available in the iOS app' }, { status: 403 })
    }

    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Please log in' }, { status: 401 })
    }

    const body = (await request.json()) as { signedTransaction?: unknown; mediaId?: unknown }
    const signedTransaction =
      typeof body.signedTransaction === 'string' ? body.signedTransaction.trim() : ''
    const mediaId = typeof body.mediaId === 'string' ? body.mediaId.trim() : ''
    if (!signedTransaction || !mediaId) {
      return NextResponse.json({ error: 'Missing signedTransaction or mediaId' }, { status: 400 })
    }

    const txn = await verifyAppleTransactionJws(signedTransaction)
    if (txn.appAccountToken && txn.appAccountToken.toLowerCase() !== session.user.id.toLowerCase()) {
      return NextResponse.json(
        { error: 'Apple transaction belongs to a different account' },
        { status: 403 }
      )
    }
    const tier = parseMediaUnlockProductId(txn.productId)
    if (!tier) {
      return NextResponse.json({ error: 'Unknown media unlock product' }, { status: 400 })
    }

    const media = await prisma.media.findUnique({
      where: { id: mediaId },
      select: {
        id: true,
        price: true,
        userId: true,
        title: true,
      },
    })
    if (!media) {
      return NextResponse.json({ error: 'Media not found' }, { status: 404 })
    }
    if (media.userId === session.user.id) {
      return NextResponse.json({ error: 'You already own this media' }, { status: 400 })
    }
    if (!media.price || media.price <= 0) {
      return NextResponse.json({ error: 'This media is free' }, { status: 400 })
    }
    if (tier.usd + 1e-9 < media.price) {
      return NextResponse.json(
        { error: 'Purchased unlock tier is too low for this media price' },
        { status: 400 }
      )
    }

    const alreadyOwned = await prisma.purchase.findFirst({
      where: { buyerId: session.user.id, mediaId, status: 'completed' },
    })
    if (alreadyOwned) {
      const { creditSellerForPurchase } = await import('@/lib/sellerEarnings')
      await creditSellerForPurchase(alreadyOwned.id)
      return NextResponse.json({ ok: true, duplicate: true, purchaseId: alreadyOwned.id })
    }

    const existingTxn = await prisma.appleIapTransaction.findUnique({
      where: { transactionId: txn.transactionId },
    })
    if (existingTxn) {
      if (existingTxn.userId !== session.user.id) {
        return NextResponse.json(
          { error: 'This Apple transaction is already associated with another account' },
          { status: 403 }
        )
      }
      if (existingTxn.mediaId && existingTxn.mediaId !== mediaId) {
        return NextResponse.json(
          { error: 'This Apple transaction was already used for another media item' },
          { status: 409 }
        )
      }
      const existingPurchase = await prisma.purchase.findFirst({
        where: { appleTransactionId: txn.transactionId },
        select: { id: true },
      })
      if (existingPurchase) {
        const { creditSellerForPurchase } = await import('@/lib/sellerEarnings')
        await creditSellerForPurchase(existingPurchase.id)
      }
      return NextResponse.json({ ok: true, duplicate: true })
    }

    const now = new Date()

    const purchase = await prisma.purchase.create({
      data: {
        amount: media.price,
        currency: 'usd',
        status: 'completed',
        appleTransactionId: txn.transactionId,
        appleProductId: txn.productId,
        completedAt: now,
        buyerId: session.user.id,
        mediaId,
        sellerId: media.userId,
      },
    })

    const { creditSellerForPurchase } = await import('@/lib/sellerEarnings')
    await creditSellerForPurchase(purchase.id)

    await prisma.appleIapTransaction.create({
      data: {
        transactionId: txn.transactionId,
        originalTransactionId: txn.originalTransactionId,
        productId: txn.productId,
        userId: session.user.id,
        kind: 'media',
        mediaId,
        environment: txn.environment ?? null,
      },
    })

    try {
      await prisma.notification.create({
        data: {
          userId: session.user.id,
          type: 'system',
          title: 'Purchase Confirmed! 🎉',
          message: `You unlocked "${media.title || 'media'}". The poster can remove it 10 days after the latest purchase.`,
          link: `/media/${mediaId}`,
        },
      })
    } catch {
      /* ignore */
    }

    return NextResponse.json({ ok: true, purchaseId: purchase.id })
  } catch (error) {
    console.error('[iap/media/verify]', error)
    if (error instanceof AppleIapVerificationError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode })
    }
    return NextResponse.json(
      { error: 'Failed to verify Apple purchase' },
      { status: 500 }
    )
  }
}
