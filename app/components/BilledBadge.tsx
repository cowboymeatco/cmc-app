'use client'
import { useEffect, useState } from 'react'

// "Billed or not" for bookings, from the app's copy of QuickBooks
// (/api/invoices/billing). Shows nothing until the invoice copy is switched on,
// or when the read fails, so it never gets in the way of the schedule.

export interface Billing {
  state: 'not_billed' | 'unpaid' | 'paid' | 'no_invoice'
  total: number
  balance: number
  paid_on: string | null
  invoices: string[]
  reason: string | null
}

/** One request for every booking on screen. */
export function useBilling(ids: string[]): Record<string, Billing> {
  const key = [...ids].sort().join(',')
  const [billing, setBilling] = useState<Record<string, Billing>>({})
  useEffect(() => {
    if (!key) { setBilling({}); return }
    let live = true
    fetch(`/api/invoices/billing?ids=${encodeURIComponent(key)}`)
      .then(r => (r.ok ? r.json() : { billing: {} }))
      .then(j => { if (live) setBilling(j.billing ?? {}) })
      .catch(() => { if (live) setBilling({}) })
    return () => { live = false }
  }, [key])
  return billing
}

/** Today on the shop clock, YYYY-MM-DD. Bookings after today can't be billed yet. */
export function shopToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
}

const money = (n: number) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const shortDay = (iso: string) => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

export default function BilledBadge({ b, showNotBilled = true }: { b?: Billing; showNotBilled?: boolean }) {
  if (!b) return null
  const spec =
    b.state === 'paid' ? { label: `Paid${b.paid_on ? ` ${shortDay(b.paid_on)}` : ''}`, color: '#4CAF50' }
    : b.state === 'unpaid' ? { label: `Billed ${money(b.total)}, ${b.balance < b.total ? `owes ${money(b.balance)}` : 'unpaid'}`, color: '#E8883A' }
    : b.state === 'no_invoice' ? { label: 'No invoice', color: '#A6785A' }
    : showNotBilled ? { label: 'Not billed', color: '#E53E3E' } : null
  if (!spec) return null
  const title = b.invoices.length ? `Invoice ${b.invoices.join(', ')}` : b.reason ?? 'No QuickBooks invoice linked yet'
  return (
    <span title={title} style={{
      display: 'inline-block', marginLeft: '0.35rem', background: `${spec.color}22`, border: `1px solid ${spec.color}66`,
      color: spec.color, borderRadius: 3, padding: '0.08rem 0.4rem', fontSize: '0.66rem', fontWeight: 700, whiteSpace: 'nowrap',
    }}>{spec.label}</span>
  )
}
