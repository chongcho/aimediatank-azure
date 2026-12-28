import type Stripe from 'stripe'
import { prisma } from '@/lib/prisma'
import {
  DEFAULT_MEMBERSHIP_PLANS,
  ensureMembershipPlans,
  type MembershipPlanPublic,
} from '@/lib/membershipPlans'
import { getStripe, isStripeConfigured } from '@/lib/stripe'
import { parseMembershipProductId } from '@/lib/appleIapCatalog'

export type MembershipSaleUser = {
  id: string
  username: string
  name: string | null
  legalName: string | null
  email: string
  phone: string | null
  location: string | null
}

export type MembershipSaleRow = {
  id: string
  soldAt: string
  membershipType: string
  billingPeriod: 'month' | 'year' | null
  amount: number
  source: 'stripe' | 'apple' | 'membership'
  user: MembershipSaleUser | null
}

const salesUserSelect = {
  id: true,
  username: true,
  name: true,
  legalName: true,
  email: true,
  phone: true,
  location: true,
} as const

function normalizePlanId(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase()
}

function toMembershipType(planId: string | null | undefined): string {
  const id = normalizePlanId(planId)
  if (id === 'basic' || id === 'advanced' || id === 'premium') return id.toUpperCase()
  const upper = (planId || '').trim().toUpperCase()
  return upper || 'VIEWER'
}

function planPrice(
  plansById: Map<string, MembershipPlanPublic>,
  planId: string,
  billingPeriod: 'month' | 'year'
): number {
  const plan = plansById.get(normalizePlanId(planId))
  if (plan) return billingPeriod === 'year' ? Number(plan.yearlyPrice) || 0 : Number(plan.monthlyPrice) || 0
  const fallback = DEFAULT_MEMBERSHIP_PLANS.find((p) => p.planId === normalizePlanId(planId))
  if (!fallback) return 0
  return billingPeriod === 'year' ? fallback.yearlyPrice : fallback.monthlyPrice
}

function inferBillingPeriodFromAmount(
  plansById: Map<string, MembershipPlanPublic>,
  planId: string,
  amount: number
): 'month' | 'year' | null {
  const monthly = planPrice(plansById, planId, 'month')
  const yearly = planPrice(plansById, planId, 'year')
  if (yearly > 0 && Math.abs(yearly - amount) < 0.02) return 'year'
  if (monthly > 0 && Math.abs(monthly - amount) < 0.02) return 'month'
  return null
}

function inferPlanFromAmount(
  plansById: Map<string, MembershipPlanPublic>,
  amount: number
): { planId: string; billingPeriod: 'month' | 'year' } | null {
  for (const plan of Array.from(plansById.values())) {
    if (plan.planId === 'viewer') continue
    if (plan.yearlyPrice > 0 && Math.abs(plan.yearlyPrice - amount) < 0.02) {
      return { planId: plan.planId, billingPeriod: 'year' }
    }
    if (plan.monthlyPrice > 0 && Math.abs(plan.monthlyPrice - amount) < 0.02) {
      return { planId: plan.planId, billingPeriod: 'month' }
    }
  }
  return null
}

function paidPlanId(value: string | null | undefined): string {
  const id = normalizePlanId(value)
  return id === 'basic' || id === 'advanced' || id === 'premium' ? id : ''
}

function parseAppleMembershipProduct(productId: string): {
  planId: string
  billingPeriod: 'month' | 'year'
  listPriceUsd: number
} | null {
  const known = parseMembershipProductId(productId)
  if (known) {
    return {
      planId: known.planId,
      billingPeriod: known.billingPeriod,
      listPriceUsd: known.listPriceUsd,
    }
  }
  const match = productId.match(/membership\.(basic|advanced|premium)\.(month|year)/i)
  if (!match) return null
  const planId = match[1].toLowerCase()
  const billingPeriod = match[2].toLowerCase() as 'month' | 'year'
  const fallback = DEFAULT_MEMBERSHIP_PLANS.find((p) => p.planId === planId)
  return {
    planId,
    billingPeriod,
    listPriceUsd: billingPeriod === 'year' ? fallback?.yearlyPrice || 0 : fallback?.monthlyPrice || 0,
  }
}

function inferPeriodFromExpiry(expiresAt: Date | null | undefined): 'month' | 'year' {
  if (!expiresAt) return 'month'
  const msLeft = expiresAt.getTime() - Date.now()
  return msLeft > 45 * 24 * 60 * 60 * 1000 ? 'year' : 'month'
}

function saleDateFromExpiry(expiresAt: Date | null | undefined, billingPeriod: 'month' | 'year', fallback: Date): Date {
  if (!expiresAt) return fallback
  const start = new Date(expiresAt)
  if (billingPeriod === 'year') start.setFullYear(start.getFullYear() - 1)
  else start.setMonth(start.getMonth() - 1)
  return start
}

async function listPaidMembershipInvoices(stripe: Stripe): Promise<Stripe.Invoice[]> {
  const invoices: Stripe.Invoice[] = []
  let startingAfter: string | undefined
  for (let page = 0; page < 20; page++) {
    const result = await stripe.invoices.list({
      status: 'paid',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    for (const invoice of result.data) {
      if (invoice.subscription && (invoice.amount_paid || 0) > 0) invoices.push(invoice)
    }
    if (!result.has_more || result.data.length === 0) break
    startingAfter = result.data[result.data.length - 1]?.id
    if (!startingAfter) break
  }
  return invoices
}

async function loadStripeSubscriptions(
  stripe: Stripe,
  subscriptionIds: string[]
): Promise<Map<string, Stripe.Subscription>> {
  const map = new Map<string, Stripe.Subscription>()
  const uniqueIds = Array.from(new Set(subscriptionIds.filter(Boolean)))
  for (let i = 0; i < uniqueIds.length; i += 8) {
    const chunk = uniqueIds.slice(i, i + 8)
    const found = await Promise.all(
      chunk.map(async (id) => {
        try {
          return await stripe.subscriptions.retrieve(id)
        } catch {
          return null
        }
      })
    )
    for (const sub of found) {
      if (sub) map.set(sub.id, sub)
    }
  }
  return map
}

export async function getMembershipSalesReport(): Promise<MembershipSaleRow[]> {
  const plans = await ensureMembershipPlans()
  const plansById = new Map(plans.map((plan) => [plan.planId, plan]))

  const paidMembers = await prisma.user.findMany({
    where: { membershipType: { not: 'VIEWER' } },
    select: {
      ...salesUserSelect,
      membershipType: true,
      membershipExpiresAt: true,
      createdAt: true,
      stripeCustomerId: true,
      stripeSubscriptionId: true,
      appleProductId: true,
      appleOriginalTransactionId: true,
    },
  })
  const membersById = new Map(paidMembers.map((user) => [user.id, user]))
  const membersByStripeCustomer = new Map(
    paidMembers
      .filter((user) => user.stripeCustomerId)
      .map((user) => [user.stripeCustomerId as string, user])
  )

  const stripeCustomers = await prisma.user.findMany({
    where: { stripeCustomerId: { not: null } },
    select: { ...salesUserSelect, stripeCustomerId: true, membershipType: true },
  })
  const usersByStripeCustomer = new Map(
    stripeCustomers
      .filter((user) => user.stripeCustomerId)
      .map((user) => [user.stripeCustomerId as string, user])
  )

  const sales: MembershipSaleRow[] = []
  const usersWithRecordedSales = new Set<string>()

  const appleTxns = await prisma.appleIapTransaction.findMany({
    where: { kind: 'membership' },
    orderBy: { createdAt: 'desc' },
  })
  const appleUserIds = Array.from(new Set(appleTxns.map((txn) => txn.userId)))
  const appleUsers = appleUserIds.length
    ? await prisma.user.findMany({
        where: { id: { in: appleUserIds } },
        select: { ...salesUserSelect, membershipType: true },
      })
    : []
  const appleUsersById = new Map(appleUsers.map((user) => [user.id, user]))

  for (const txn of appleTxns) {
    const product = parseAppleMembershipProduct(txn.productId)
    const user = appleUsersById.get(txn.userId) || membersById.get(txn.userId) || null
    const planId = product?.planId || normalizePlanId(user?.membershipType)
    const billingPeriod = product?.billingPeriod || 'month'
    const amount = product
      ? planPrice(plansById, planId, billingPeriod) || product.listPriceUsd
      : planPrice(plansById, planId, billingPeriod)
    sales.push({
      id: `apple-${txn.id}`,
      soldAt: txn.createdAt.toISOString(),
      membershipType: toMembershipType(planId),
      billingPeriod,
      amount,
      source: 'apple',
      user: user
        ? {
            id: user.id,
            username: user.username,
            name: user.name,
            legalName: user.legalName,
            email: user.email,
            phone: user.phone,
            location: user.location,
          }
        : null,
    })
    if (user?.id) usersWithRecordedSales.add(user.id)
  }

  if (isStripeConfigured()) {
    try {
      const stripe = getStripe()
      const invoices = await listPaidMembershipInvoices(stripe)
      const subscriptionIds = invoices
        .map((invoice) => (typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id))
        .filter((id): id is string => Boolean(id))
      const subscriptions = await loadStripeSubscriptions(stripe, subscriptionIds)

      const missingCustomerIds = Array.from(
        new Set(
          invoices
            .map((invoice) => (typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id))
            .filter((id): id is string => typeof id === 'string' && !usersByStripeCustomer.has(id))
        )
      )
      if (missingCustomerIds.length) {
        const extraUsers = await prisma.user.findMany({
          where: { stripeCustomerId: { in: missingCustomerIds } },
          select: { ...salesUserSelect, stripeCustomerId: true, membershipType: true },
        })
        for (const user of extraUsers) {
          if (user.stripeCustomerId) usersByStripeCustomer.set(user.stripeCustomerId, user)
        }
      }

      for (const invoice of invoices) {
        const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
        if (!customerId) continue
        const user = usersByStripeCustomer.get(customerId) || membersByStripeCustomer.get(customerId) || null
        const subscriptionId =
          typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id
        const subscription = subscriptionId ? subscriptions.get(subscriptionId) : undefined
        if (subscription?.metadata?.type && subscription.metadata.type !== 'membership') continue
        const metadataPlan = subscription?.metadata?.planId || invoice.lines.data[0]?.metadata?.planId
        const amount = (invoice.amount_paid || 0) / 100
        const inferredFromAmount = inferPlanFromAmount(plansById, amount)
        const lineInterval = invoice.lines.data[0]?.price?.recurring?.interval
        const metadataPeriod = subscription?.metadata?.billingPeriod
        const planId =
          paidPlanId(metadataPlan) ||
          inferredFromAmount?.planId ||
          paidPlanId(user?.membershipType) ||
          'basic'
        const billingPeriod: 'month' | 'year' =
          metadataPeriod === 'year' || lineInterval === 'year'
            ? 'year'
            : metadataPeriod === 'month' || lineInterval === 'month'
              ? 'month'
              : inferredFromAmount?.billingPeriod ||
                inferBillingPeriodFromAmount(plansById, planId, amount) ||
                'month'
        const paidAtSec = invoice.status_transitions?.paid_at || invoice.created
        sales.push({
          id: `stripe-${invoice.id}`,
          soldAt: new Date(paidAtSec * 1000).toISOString(),
          membershipType: toMembershipType(planId),
          billingPeriod,
          amount,
          source: 'stripe',
          user: user
            ? {
                id: user.id,
                username: user.username,
                name: user.name,
                legalName: user.legalName,
                email: user.email,
                phone: user.phone,
                location: user.location,
              }
            : {
                id: customerId,
                username: invoice.customer_email || 'unknown',
                name: invoice.customer_name || null,
                legalName: invoice.customer_name || null,
                email: invoice.customer_email || '-',
                phone: invoice.customer_phone || null,
                location: invoice.customer_address?.country || null,
              },
        })
        if (user?.id) usersWithRecordedSales.add(user.id)
      }
    } catch (error) {
      console.error('Membership sales Stripe lookup failed:', error)
    }
  }

  for (const member of paidMembers) {
    if (usersWithRecordedSales.has(member.id)) continue
    const appleProduct = member.appleProductId ? parseAppleMembershipProduct(member.appleProductId) : null
    const billingPeriod = appleProduct?.billingPeriod || inferPeriodFromExpiry(member.membershipExpiresAt)
    const planId = appleProduct?.planId || normalizePlanId(member.membershipType)
    const soldAt = saleDateFromExpiry(member.membershipExpiresAt, billingPeriod, member.createdAt)
    sales.push({
      id: `member-${member.id}`,
      soldAt: soldAt.toISOString(),
      membershipType: toMembershipType(planId || member.membershipType),
      billingPeriod,
      amount: planPrice(plansById, planId || member.membershipType, billingPeriod),
      source: 'membership',
      user: {
        id: member.id,
        username: member.username,
        name: member.name,
        legalName: member.legalName,
        email: member.email,
        phone: member.phone,
        location: member.location,
      },
    })
  }

  sales.sort((a, b) => new Date(b.soldAt).getTime() - new Date(a.soldAt).getTime())
  return sales
}
