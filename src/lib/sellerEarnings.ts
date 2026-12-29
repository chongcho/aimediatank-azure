import { prisma } from '@/lib/prisma'
import { parseMediaUnlockProductId } from '@/lib/appleIapCatalog'

export const SELLER_OWNER_RATE = 0.51
export const SELLER_PAYOUT_MINIMUM_USD = 100

export function roundUsd(amount: number): number {
  return Math.round((Number(amount) || 0) * 100) / 100
}

export function appleIapCommissionRate(): number {
  const raw = Number(process.env.APPLE_IAP_COMMISSION_RATE)
  if (Number.isFinite(raw) && raw >= 0 && raw < 1) return raw
  return 0.3
}

export function splitOwnerShare(netProceeds: number): { ownerAmount: number; platformAmount: number } {
  const cents = Math.round(roundUsd(netProceeds) * 100)
  const ownerCents = Math.round(cents * SELLER_OWNER_RATE)
  return {
    ownerAmount: ownerCents / 100,
    platformAmount: (cents - ownerCents) / 100,
  }
}

export function appleChargedAmount(appleProductId: string | null | undefined, fallback: number): number {
  const tier = appleProductId ? parseMediaUnlockProductId(appleProductId) : null
  return tier?.usd ?? fallback
}

export async function creditSellerForPurchase(purchaseId: string): Promise<void> {
  const purchase = await prisma.purchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true,
      amount: true,
      status: true,
      sellerId: true,
      appleTransactionId: true,
      appleProductId: true,
      sellerEarning: { select: { id: true } },
    },
  })
  if (!purchase || purchase.status !== 'completed' || purchase.sellerEarning) return

  const source = purchase.appleTransactionId ? 'apple' : 'stripe'
  const saleAmount = roundUsd(purchase.amount)
  const chargedAmount =
    source === 'apple' ? roundUsd(appleChargedAmount(purchase.appleProductId, saleAmount)) : saleAmount
  const appleFee = source === 'apple' ? roundUsd(chargedAmount * appleIapCommissionRate()) : 0
  const netProceeds = roundUsd(chargedAmount - appleFee)
  const split = splitOwnerShare(netProceeds)

  try {
    await prisma.sellerEarning.create({
      data: {
        sellerId: purchase.sellerId,
        purchaseId: purchase.id,
        source,
        saleAmount,
        chargedAmount,
        appleFee,
        netProceeds,
        ownerAmount: split.ownerAmount,
        platformAmount: split.platformAmount,
        status: 'accumulated',
      },
    })
  } catch (error: any) {
    if (error?.code === 'P2002') return
    throw error
  }
}

export async function creditSellerForPurchases(purchaseIds: string[]): Promise<void> {
  for (const id of purchaseIds) {
    await creditSellerForPurchase(id)
  }
}

export async function backfillSellerEarnings(sellerId?: string): Promise<number> {
  const purchases = await prisma.purchase.findMany({
    where: {
      status: 'completed',
      sellerEarning: null,
      ...(sellerId ? { sellerId } : {}),
    },
    select: { id: true },
  })
  await creditSellerForPurchases(purchases.map((purchase) => purchase.id))
  return purchases.length
}

export async function getOrCreatePayoutProfile(userId: string) {
  return prisma.sellerPayoutProfile.upsert({
    where: { userId },
    update: {},
    create: { userId },
  })
}

export async function getSellerBalance(sellerId: string) {
  const earnings = await prisma.sellerEarning.findMany({
    where: { sellerId, status: { in: ['accumulated', 'reserved', 'paid'] } },
    select: { ownerAmount: true, status: true },
  })
  let accumulated = 0
  let reserved = 0
  let paid = 0
  for (const earning of earnings) {
    if (earning.status === 'accumulated') accumulated += earning.ownerAmount
    else if (earning.status === 'reserved') reserved += earning.ownerAmount
    else if (earning.status === 'paid') paid += earning.ownerAmount
  }
  return {
    accumulated: roundUsd(accumulated),
    reserved: roundUsd(reserved),
    paid: roundUsd(paid),
    lifetime: roundUsd(accumulated + reserved + paid),
  }
}

export async function reserveEarningsForPayout(sellerId: string, payoutId: string, amount: number) {
  const target = roundUsd(amount)
  const earnings = await prisma.sellerEarning.findMany({
    where: { sellerId, status: 'accumulated' },
    orderBy: { createdAt: 'asc' },
  })
  let reserved = 0
  const ids: string[] = []
  for (const earning of earnings) {
    if (reserved + 1e-9 >= target) break
    ids.push(earning.id)
    reserved = roundUsd(reserved + earning.ownerAmount)
  }
  if (reserved + 1e-9 < target) {
    throw new Error('Insufficient accumulated earnings')
  }
  const updated = await prisma.sellerEarning.updateMany({
    where: { id: { in: ids }, status: 'accumulated' },
    data: { status: 'reserved', payoutId },
  })
  if (updated.count !== ids.length) {
    await releaseReservedEarnings(payoutId)
    throw new Error('Could not reserve earnings for payout')
  }
  return reserved
}

export async function releaseReservedEarnings(payoutId: string) {
  await prisma.sellerEarning.updateMany({
    where: { payoutId, status: 'reserved' },
    data: { status: 'accumulated', payoutId: null },
  })
}

export async function markReservedEarningsPaid(payoutId: string) {
  await prisma.sellerEarning.updateMany({
    where: { payoutId, status: 'reserved' },
    data: { status: 'paid' },
  })
}

export class UnpaidSellerBalanceError extends Error {
  readonly code = 'UNPAID_SELLER_BALANCE'
  constructor(message: string) {
    super(message)
    this.name = 'UnpaidSellerBalanceError'
  }
}

export async function assertNoUnpaidSellerBalance(userId: string) {
  await backfillSellerEarnings(userId)
  const balance = await getSellerBalance(userId)
  const unpaid = roundUsd(balance.accumulated + balance.reserved)
  if (unpaid <= 0) return
  if (balance.reserved > 0) {
    throw new UnpaidSellerBalanceError(
      `This account cannot be deleted while a payout of $${balance.reserved.toFixed(2)} is waiting for review.`
    )
  }
  throw new UnpaidSellerBalanceError(
    `This account has $${balance.accumulated.toFixed(2)} in unpaid content earnings. Open Earnings and request a payout before deleting the account.`
  )
}
