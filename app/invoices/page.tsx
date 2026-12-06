'use client'
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { dateLabel } from '@/lib/dates'

// Front desk invoices: find any QuickBooks invoice (old or new) from the app's
// own copy, open it, print it. The "To confirm" tab is the short list of
// invoice-to-booking matches the app was not sure about.

const C = {
  dark:       '#1A0A04',
  darkBrown:  '#351E0E',
  medBrown:   '#75471B',
  lightBrown: '#A6785A',
  tan:        '#C9A882',
  cream:      '#F2E8D9',
  green:      '#4CAF50',
  orange:     '#E8883A',
  red:        '#E53E3E',
}

interface Row {
  qbo_id: string
  doc_number: string | null
  txn_date: string | null
  customer_name: string | null
  total: number
  balance: number
  status: 'open' | 'paid' | 'voided' | 'deleted'
  booking_nos: string[]
  bookings: number
}

interface Suggestion {
  id: string
  reason: string
  score: number
  invoice: { qbo_id: string; doc_number: string | null; txn_date: string | null; customer_name: string | null; total: number; balance: number } | null
  booking: { id: string; booking_no: string; harvest_date: string | null; species: string | null; head_count: number | null; source: string | null } | null
}

const money = (n: number) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const day = (iso: string | null) => iso ? dateLabel(iso, { month: 'short', day: 'numeric', year: 'numeric' }) : ''

function StatusTag({ r }: { r: Pick<Row, 'status' | 'balance' | 'total'> }) {
  const spec = r.status === 'open'
    ? { label: r.balance < r.total ? `Owes ${money(r.balance)}` : 'Unpaid', color: C.orange }
    : r.status === 'paid' ? { label: 'Paid', color: C.green }
    : { label: r.status === 'voided' ? 'Voided' : 'Deleted', color: C.lightBrown }
  return (
    <span style={{
      display: 'inline-block', background: `${spec.color}22`, border: `1px solid ${spec.color}66`, color: spec.color,
      borderRadius: 3, padding: '1px 7px', fontSize: '0.72rem', fontWeight: 700, whiteSpace: 'nowrap',
    }}>{spec.label}</span>
  )
}

export default function InvoicesPage() {
  const [tab, setTab] = useState<'search' | 'confirm'>('search')
  const [q, setQ] = useState('')
  const [unpaid, setUnpaid] = useState(false)
  const [rows, setRows] = useState<Row[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null)
  const [by, setBy] = useState('')

  useEffect(() => { try { setBy(localStorage.getItem('invoiceConfirmBy') ?? '') } catch { /* private browsing */ } }, [])

  const search = useCallback(async (text: string, onlyUnpaid: boolean) => {
    setError(null)
    const sp = new URLSearchParams({ q: text, limit: '75' })
    if (onlyUnpaid) sp.set('unpaid', '1')
    const res = await fetch(`/api/invoices?${sp}`)
    const json = await res.json()
    if (!res.ok) { setError(json.error ?? 'Search failed'); setRows([]); return }
    setRows(json.invoices)
  }, [])

  const loadSuggestions = useCallback(async () => {
    const res = await fetch('/api/invoices/links')
    const json = await res.json()
    setSuggestions(res.ok ? json.suggestions : [])
  }, [])

  useEffect(() => {
    const t = setTimeout(() => { void search(q, unpaid) }, 250)
    return () => clearTimeout(t)
  }, [q, unpaid, search])
  useEffect(() => { void loadSuggestions() }, [loadSuggestions])

  async function decide(id: string, decision: 'accept' | 'reject') {
    const who = by.trim()
    if (!who) { setError('Type your name first, so the link shows who confirmed it.'); return }
    try { localStorage.setItem('invoiceConfirmBy', who) } catch { /* private browsing */ }
    setError(null)
    const res = await fetch('/api/invoices/links', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, decision, by: who }),
    })
    if (!res.ok) { const j = await res.json().catch(() => ({})); setError(j.error ?? 'Could not save'); return }
    setSuggestions(s => (s ?? []).filter(x => x.id !== id))
  }

  const tabBtn = (key: 'search' | 'confirm', label: string) => (
    <button type="button" onClick={() => setTab(key)} style={{
      background: tab === key ? C.tan : 'transparent', color: tab === key ? C.dark : C.tan,
      border: `1px solid ${C.tan}`, borderRadius: 3, padding: '0.4rem 0.9rem', fontWeight: 700, cursor: 'pointer',
    }}>{label}</button>
  )

  return (
    <main style={{ minHeight: '100vh', background: C.dark, color: C.cream, padding: '1rem', fontFamily: 'inherit' }}>
      <div style={{ maxWidth: 960, margin: '0 auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
          <Link href="/" style={{ color: C.tan, textDecoration: 'none' }}>← Home</Link>
          <h1 style={{ margin: 0, fontSize: '1.4rem' }}>Invoices</h1>
        </div>

        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          {tabBtn('search', 'Find an invoice')}
          {tabBtn('confirm', `To confirm${suggestions?.length ? ` (${suggestions.length})` : ''}`)}
        </div>

        {error && <div style={{ background: `${C.red}22`, border: `1px solid ${C.red}`, padding: '0.5rem 0.75rem', borderRadius: 3, marginBottom: 12 }}>{error}</div>}

        {tab === 'search' && (
          <>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
              <input
                autoFocus value={q} onChange={e => setQ(e.target.value)}
                placeholder="Name, invoice number, booking number (BK1234) or phone"
                style={{ flex: '1 1 320px', background: C.darkBrown, color: C.cream, border: `1px solid ${C.medBrown}`, borderRadius: 3, padding: '0.6rem 0.75rem', fontSize: '1rem' }}
              />
              <label style={{ color: C.tan, display: 'flex', alignItems: 'center', gap: 6 }}>
                <input type="checkbox" checked={unpaid} onChange={e => setUnpaid(e.target.checked)} /> Unpaid only
              </label>
            </div>

            {rows === null ? <p style={{ color: C.tan }}>Loading…</p>
              : rows.length === 0 ? <p style={{ color: C.tan }}>No invoices found.</p>
              : (
                <div style={{ display: 'grid', gap: 6 }}>
                  {rows.map(r => (
                    <Link key={r.qbo_id} href={`/invoices/${encodeURIComponent(r.qbo_id)}`} style={{
                      display: 'grid', gridTemplateColumns: '90px 1fr auto auto', gap: 12, alignItems: 'center',
                      background: C.darkBrown, border: `1px solid ${C.medBrown}55`, borderRadius: 3,
                      padding: '0.55rem 0.75rem', color: C.cream, textDecoration: 'none',
                    }}>
                      <span style={{ fontWeight: 700 }}>{r.doc_number ?? '—'}</span>
                      <span>
                        {r.customer_name}
                        <span style={{ color: C.lightBrown, fontSize: '0.8rem', marginLeft: 8 }}>
                          {day(r.txn_date)}{r.bookings ? ` · ${r.bookings} booking${r.bookings > 1 ? 's' : ''}` : ''}
                        </span>
                      </span>
                      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{money(r.total)}</span>
                      <StatusTag r={r} />
                    </Link>
                  ))}
                </div>
              )}
          </>
        )}

        {tab === 'confirm' && (
          <>
            <p style={{ color: C.tan, marginTop: 0 }}>
              Matches the app wasn&apos;t sure about. Sure matches (booking number on the invoice, or kill tag and date billed to the
              booking&apos;s QuickBooks customer) link on their own and never show here.
            </p>
            <input value={by} onChange={e => setBy(e.target.value)} placeholder="Your name"
              style={{ background: C.darkBrown, color: C.cream, border: `1px solid ${C.medBrown}`, borderRadius: 3, padding: '0.45rem 0.6rem', marginBottom: 12 }} />
            {suggestions === null ? <p style={{ color: C.tan }}>Loading…</p>
              : suggestions.length === 0 ? <p style={{ color: C.tan }}>Nothing to confirm.</p>
              : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {suggestions.map(s => (
                    <div key={s.id} style={{ background: C.darkBrown, border: `1px solid ${C.medBrown}55`, borderRadius: 3, padding: '0.7rem 0.8rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                        <div>
                          <div>
                            <strong>Invoice {s.invoice?.doc_number ?? '?'}</strong> · {s.invoice?.customer_name} · {day(s.invoice?.txn_date ?? null)} · {s.invoice ? money(s.invoice.total) : ''}
                            {s.invoice && <Link href={`/invoices/${encodeURIComponent(s.invoice.qbo_id)}`} style={{ color: C.tan, marginLeft: 8 }}>open</Link>}
                          </div>
                          <div style={{ marginTop: 2 }}>
                            <strong>Booking {s.booking?.booking_no ?? '?'}</strong> · {s.booking?.source} · {s.booking?.head_count} {s.booking?.species} · kill {day(s.booking?.harvest_date ?? null)}
                          </div>
                          <div style={{ color: C.lightBrown, fontSize: '0.82rem', marginTop: 4 }}>{s.reason}</div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                          <button type="button" onClick={() => decide(s.id, 'accept')} style={{ background: C.green, color: C.dark, border: 0, borderRadius: 3, padding: '0.4rem 0.8rem', fontWeight: 700, cursor: 'pointer' }}>Same animal</button>
                          <button type="button" onClick={() => decide(s.id, 'reject')} style={{ background: 'transparent', color: C.tan, border: `1px solid ${C.tan}`, borderRadius: 3, padding: '0.4rem 0.8rem', cursor: 'pointer' }}>Not this one</button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
          </>
        )}
      </div>
    </main>
  )
}
