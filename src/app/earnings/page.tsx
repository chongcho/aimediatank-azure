'use client'

import { Suspense, useCallback, useEffect, useState } from 'react'
import { useSession } from 'next-auth/react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'

type EarningsPayload = {
  minimumPayout: number
  balance: { accumulated: number; reserved: number; paid: number; lifetime: number }
  payoutProfile: {
    stripeConnectAccountId: string | null
    stripeOnboardingComplete: boolean
    paypalEmail: string | null
    eftAccountName: string | null
    eftBankName: string | null
    eftRoutingNumber: string | null
    eftAccountLast4: string | null
    eftAccountType: string | null
    eftReady: boolean
  }
  providers: { stripe: boolean; paypal: boolean }
  earnings: Array<{
    id: string
    source: string
    saleAmount: number
    chargedAmount: number
    appleFee: number
    netProceeds: number
    ownerAmount: number
    status: string
    soldAt: string
    mediaTitle: string
    mediaId: string
  }>
  payouts: Array<{
    id: string
    amount: number
    method: string
    destination: string
    status: string
    adminNote: string | null
    requestedAt: string
    paidAt: string | null
  }>
}

function money(amount: number) {
  return `$${(Number(amount) || 0).toFixed(2)}`
}

function EarningsContent() {
  const { status } = useSession()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [data, setData] = useState<EarningsPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [paypalEmail, setPaypalEmail] = useState('')
  const [eftAccountName, setEftAccountName] = useState('')
  const [eftBankName, setEftBankName] = useState('')
  const [eftRoutingNumber, setEftRoutingNumber] = useState('')
  const [eftAccountNumber, setEftAccountNumber] = useState('')
  const [eftAccountType, setEftAccountType] = useState('checking')
  const [busy, setBusy] = useState('')

  const load = useCallback(async () => {
    const res = await fetch('/api/user/earnings', { cache: 'no-store' })
    const json = await res.json()
    if (!res.ok) throw new Error(json.error || 'Failed to load earnings')
    setData(json)
    setPaypalEmail(json.payoutProfile?.paypalEmail || '')
    setEftAccountName(json.payoutProfile?.eftAccountName || '')
    setEftBankName(json.payoutProfile?.eftBankName || '')
    setEftRoutingNumber(json.payoutProfile?.eftRoutingNumber || '')
    setEftAccountType(json.payoutProfile?.eftAccountType || 'checking')
    setEftAccountNumber('')
    return json as EarningsPayload
  }, [])

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.replace('/login')
      return
    }
    if (status !== 'authenticated') return

    const connect = searchParams.get('connect')
    const run = async () => {
      try {
        if (connect === 'return' || connect === 'refresh') {
          await fetch('/api/user/earnings/payout-profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'refreshStripe' }),
          })
        }
        await load()
        if (connect === 'return') setNotice('Stripe payout setup was updated.')
      } catch (err: any) {
        setError(err.message || 'Failed to load earnings')
      } finally {
        setLoading(false)
      }
    }
    run()
  }, [status, router, searchParams, load])

  const postProfile = async (body: Record<string, unknown>) => {
    const res = await fetch('/api/user/earnings/payout-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.error || 'Request failed')
    return json
  }

  const startStripe = async () => {
    setBusy('stripe')
    setError('')
    try {
      const json = await postProfile({ action: 'startStripe' })
      if (json.url) window.location.href = json.url
    } catch (err: any) {
      setError(err.message || 'Could not start Stripe setup')
    } finally {
      setBusy('')
    }
  }

  const savePaypal = async () => {
    setBusy('paypal')
    setError('')
    try {
      await postProfile({ action: 'savePaypal', paypalEmail })
      await load()
      setNotice('PayPal email saved.')
    } catch (err: any) {
      setError(err.message || 'Could not save PayPal email')
    } finally {
      setBusy('')
    }
  }

  const saveEft = async () => {
    setBusy('eft')
    setError('')
    try {
      await postProfile({
        action: 'saveEft',
        accountName: eftAccountName,
        bankName: eftBankName,
        routingNumber: eftRoutingNumber,
        accountNumber: eftAccountNumber,
        accountType: eftAccountType,
      })
      await load()
      setNotice('EFT bank details saved.')
    } catch (err: any) {
      setError(err.message || 'Could not save EFT bank details')
    } finally {
      setBusy('')
    }
  }

  const requestPayout = async (method: 'stripe' | 'paypal' | 'eft', remaining = false) => {
    setBusy(method)
    setError('')
    try {
      const res = await fetch('/api/user/earnings/payout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, remaining }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Could not request payout')
      await load()
      setNotice('Payout request submitted for admin review.')
    } catch (err: any) {
      setError(err.message || 'Could not request payout')
    } finally {
      setBusy('')
    }
  }

  if (status === 'loading' || status === 'unauthenticated' || loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="spinner" />
      </div>
    )
  }

  const accumulated = data?.balance.accumulated || 0
  const minimum = data?.minimumPayout || 100
  const pending = data?.payouts.some((payout) => payout.status === 'pending_approval' || payout.status === 'failed')
  const canRequest = accumulated + 1e-9 >= minimum && !pending
  const canRequestRemaining = accumulated > 0 && accumulated < minimum && !pending

  return (
    <div className="min-h-screen p-4 max-w-4xl mx-auto space-y-6">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-white">Earnings</h1>
        <Link href="/" className="text-tank-accent hover:underline text-sm">Previous to Home</Link>
      </div>

      <p className="text-gray-400 text-sm">
        Content sales credit 51% of net proceeds. Stripe sales use the sale amount. Apple in-app sales use Apple&apos;s net proceeds after Apple&apos;s commission. Funds stay accumulated until you request a payout of at least {money(minimum)}. Every payout is reviewed by an admin.
      </p>

      {error && <p className="text-red-400 text-sm">{error}</p>}
      {notice && <p className="text-tank-accent text-sm">{notice}</p>}

      <div className="grid gap-3 sm:grid-cols-4">
        {[
          ['Accumulated', data?.balance.accumulated],
          ['In review', data?.balance.reserved],
          ['Paid', data?.balance.paid],
          ['Lifetime', data?.balance.lifetime],
        ].map(([label, value]) => (
          <div key={String(label)} className="card p-4">
            <p className="text-gray-400 text-xs uppercase tracking-wide">{label}</p>
            <p className="text-2xl font-semibold text-white mt-1">{money(Number(value) || 0)}</p>
          </div>
        ))}
      </div>

      <div className="card p-4 space-y-4">
        <h2 className="text-lg font-semibold text-white">Payout accounts</h2>
        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex-1">
            <p className="text-white font-medium">Stripe</p>
            <p className="text-gray-400 text-sm">
              {data?.payoutProfile.stripeOnboardingComplete
                ? 'Stripe payout account is ready.'
                : data?.payoutProfile.stripeConnectAccountId
                  ? 'Finish Stripe onboarding to receive payouts.'
                  : 'Connect a Stripe account to receive payouts.'}
            </p>
          </div>
          <button
            type="button"
            className="px-4 py-2 rounded-xl bg-tank-accent text-tank-black font-medium disabled:opacity-50"
            onClick={startStripe}
            disabled={busy === 'stripe' || data?.providers.stripe === false}
          >
            {data?.payoutProfile.stripeOnboardingComplete ? 'Update Stripe' : 'Set up Stripe'}
          </button>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <label className="flex-1 text-sm text-gray-300">
            PayPal email
            <input
              type="email"
              value={paypalEmail}
              onChange={(event) => setPaypalEmail(event.target.value)}
              className="mt-1 w-full rounded-lg bg-tank-gray border border-tank-light px-3 py-2 text-white"
              placeholder="you@paypal.com"
            />
          </label>
          <button
            type="button"
            className="px-4 py-2 rounded-xl bg-tank-gray text-white font-medium disabled:opacity-50"
            onClick={savePaypal}
            disabled={busy === 'paypal'}
          >
            Save PayPal
          </button>
        </div>
        <div className="space-y-3 pt-2">
          <div>
            <p className="text-white font-medium">EFT bank transfer</p>
            <p className="text-gray-400 text-sm">
              {data?.payoutProfile.eftReady
                ? `EFT is ready for ${data.payoutProfile.eftBankName} ${data.payoutProfile.eftAccountType} ${data.payoutProfile.eftAccountLast4}.`
                : 'Save US bank details to receive an EFT payout.'}
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm text-gray-300">
              Account holder name
              <input
                value={eftAccountName}
                onChange={(event) => setEftAccountName(event.target.value)}
                className="mt-1 w-full rounded-lg bg-tank-gray border border-tank-light px-3 py-2 text-white"
              />
            </label>
            <label className="text-sm text-gray-300">
              Bank name
              <input
                value={eftBankName}
                onChange={(event) => setEftBankName(event.target.value)}
                className="mt-1 w-full rounded-lg bg-tank-gray border border-tank-light px-3 py-2 text-white"
              />
            </label>
            <label className="text-sm text-gray-300">
              Routing number
              <input
                value={eftRoutingNumber}
                onChange={(event) => setEftRoutingNumber(event.target.value)}
                className="mt-1 w-full rounded-lg bg-tank-gray border border-tank-light px-3 py-2 text-white"
                inputMode="numeric"
              />
            </label>
            <label className="text-sm text-gray-300">
              Account number
              <input
                value={eftAccountNumber}
                onChange={(event) => setEftAccountNumber(event.target.value)}
                className="mt-1 w-full rounded-lg bg-tank-gray border border-tank-light px-3 py-2 text-white"
                inputMode="numeric"
                placeholder={data?.payoutProfile.eftAccountLast4 ? `Saved ${data.payoutProfile.eftAccountLast4}` : ''}
              />
            </label>
            <label className="text-sm text-gray-300">
              Account type
              <select
                value={eftAccountType}
                onChange={(event) => setEftAccountType(event.target.value)}
                className="mt-1 w-full rounded-lg bg-tank-gray border border-tank-light px-3 py-2 text-white"
              >
                <option value="checking">Checking</option>
                <option value="savings">Savings</option>
              </select>
            </label>
          </div>
          <button
            type="button"
            className="px-4 py-2 rounded-xl bg-tank-gray text-white font-medium disabled:opacity-50"
            onClick={saveEft}
            disabled={busy === 'eft'}
          >
            Save EFT
          </button>
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <h2 className="text-lg font-semibold text-white">Request payout</h2>
        <p className="text-gray-400 text-sm">
          {pending
            ? 'A payout request is waiting for admin review.'
            : canRequest
              ? `You can request a payout of ${money(accumulated)}.`
              : `Payouts start at ${money(minimum)}. Current accumulated balance is ${money(accumulated)}.`}
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="px-4 py-2 rounded-xl bg-tank-accent text-tank-black font-medium disabled:opacity-50"
            disabled={!canRequest || busy !== '' || !data?.payoutProfile.stripeOnboardingComplete}
            onClick={() => requestPayout('stripe')}
          >
            Request Stripe payout
          </button>
          <button
            type="button"
            className="px-4 py-2 rounded-xl bg-tank-gray text-white font-medium disabled:opacity-50"
            disabled={!canRequest || busy !== '' || !data?.payoutProfile.paypalEmail}
            onClick={() => requestPayout('paypal')}
          >
            Request PayPal payout
          </button>
          <button
            type="button"
            className="px-4 py-2 rounded-xl bg-tank-gray text-white font-medium disabled:opacity-50"
            disabled={!canRequest || busy !== '' || !data?.payoutProfile.eftReady}
            onClick={() => requestPayout('eft')}
          >
            Request EFT payout
          </button>
        </div>
        {canRequestRemaining && (
          <div className="pt-2 space-y-2">
            <p className="text-gray-400 text-sm">
              If you are closing this account, you can request the remaining {money(accumulated)} below the usual minimum.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="px-4 py-2 rounded-xl bg-tank-gray text-white text-sm disabled:opacity-50"
                disabled={busy !== '' || !data?.payoutProfile.stripeOnboardingComplete}
                onClick={() => requestPayout('stripe', true)}
              >
                Request remaining Stripe payout
              </button>
              <button
                type="button"
                className="px-4 py-2 rounded-xl bg-tank-gray text-white text-sm disabled:opacity-50"
                disabled={busy !== '' || !data?.payoutProfile.paypalEmail}
                onClick={() => requestPayout('paypal', true)}
              >
                Request remaining PayPal payout
              </button>
              <button
                type="button"
                className="px-4 py-2 rounded-xl bg-tank-gray text-white text-sm disabled:opacity-50"
                disabled={busy !== '' || !data?.payoutProfile.eftReady}
                onClick={() => requestPayout('eft', true)}
              >
                Request remaining EFT payout
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="card overflow-x-auto">
        <div className="px-4 pt-4">
          <h2 className="text-lg font-semibold text-white">Payout history</h2>
        </div>
        <table className="w-full text-sm mt-2">
          <thead>
            <tr className="border-b border-tank-light text-gray-400">
              <th className="text-left p-3">Requested</th>
              <th className="text-left p-3">Method</th>
              <th className="text-left p-3">Amount</th>
              <th className="text-left p-3">Status</th>
            </tr>
          </thead>
          <tbody>
            {(data?.payouts || []).length === 0 ? (
              <tr><td colSpan={4} className="p-4 text-gray-500">No payout requests yet.</td></tr>
            ) : (
              data?.payouts.map((payout) => (
                <tr key={payout.id} className="border-b border-tank-light/40 text-gray-300">
                  <td className="p-3">{new Date(payout.requestedAt).toLocaleString()}</td>
                  <td className="p-3 capitalize">{payout.method}</td>
                  <td className="p-3">{money(payout.amount)}</td>
                  <td className="p-3 capitalize">{payout.status.replace('_', ' ')}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="card overflow-x-auto">
        <div className="px-4 pt-4">
          <h2 className="text-lg font-semibold text-white">Sales credits</h2>
        </div>
        <table className="w-full text-sm mt-2 min-w-[720px]">
          <thead>
            <tr className="border-b border-tank-light text-gray-400">
              <th className="text-left p-3">Date</th>
              <th className="text-left p-3">Media</th>
              <th className="text-left p-3">Source</th>
              <th className="text-left p-3">Net proceeds</th>
              <th className="text-left p-3">Your 51%</th>
              <th className="text-left p-3">Status</th>
            </tr>
          </thead>
          <tbody>
            {(data?.earnings || []).length === 0 ? (
              <tr><td colSpan={6} className="p-4 text-gray-500">No credited sales yet.</td></tr>
            ) : (
              data?.earnings.map((earning) => (
                <tr key={earning.id} className="border-b border-tank-light/40 text-gray-300">
                  <td className="p-3">{new Date(earning.soldAt).toLocaleDateString()}</td>
                  <td className="p-3">
                    <Link href={`/media/${earning.mediaId}`} className="hover:text-tank-accent">{earning.mediaTitle}</Link>
                  </td>
                  <td className="p-3 capitalize">{earning.source}</td>
                  <td className="p-3">{money(earning.netProceeds)}</td>
                  <td className="p-3">{money(earning.ownerAmount)}</td>
                  <td className="p-3 capitalize">{earning.status}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export default function EarningsPage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center"><div className="spinner" /></div>}>
      <EarningsContent />
    </Suspense>
  )
}
