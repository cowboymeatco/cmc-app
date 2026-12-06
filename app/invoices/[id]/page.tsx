'use client'
import { use, useEffect, useState } from 'react'
import Link from 'next/link'
import { dateLabel } from '@/lib/dates'
import Barcode from '@/components/Barcode'

// One invoice, laid out the app's own way, ready to print. Read from the
// app's copy of QuickBooks, so it opens even when QuickBooks is down.

interface Line { position: number; kind: 'item' | 'text' | 'subtotal' | 'discount' | 'other'; description: string | null; item_name: string | null; qty: number | null; rate: number | null; amount: number | null; service_date: string | null }
interface Payment { qbo_payment_id: string; txn_date: string | null; amount: number; method: string | null; reference: string | null }
interface Addr { Line1?: string; Line2?: string; Line3?: string; Line4?: string; City?: string; CountrySubDivisionCode?: string; PostalCode?: string }
interface Invoice {
  qbo_id: string; doc_number: string | null; txn_date: string | null; due_date: string | null
  customer_name: string | null; total: number; balance: number; status: string
  customer_memo: string | null; booking_nos: string[]; synced_at: string
  bill_addr: Addr | null; ship_addr: Addr | null
}
interface Booking { id: string; booking_no: string; harvest_date: string | null; species: string | null; head_count: number | null; source: string | null; method: string }

const money = (n: number | null) => n == null ? '' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const day = (iso: string | null) => iso ? dateLabel(iso, { month: 'short', day: 'numeric', year: 'numeric' }) : ''
const qtyText = (n: number | null) => n == null ? '' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 })
const METHOD: Record<string, string> = { booking_no: 'booking number', tag_customer: 'tag and customer', confirmed: 'confirmed', manual: 'picked by hand' }

function addrLines(a: Addr | null, name: string | null): string[] {
  if (!a) return name ? [name] : []
  const city = [a.City, [a.CountrySubDivisionCode, a.PostalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ')
  const lines = [a.Line1, a.Line2, a.Line3, a.Line4, city].filter((s): s is string => !!s && !!s.trim())
  // QuickBooks often repeats the customer name as Line1.
  return name && lines[0]?.trim().toLowerCase() !== name.trim().toLowerCase() ? [name, ...lines] : lines
}

export default function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const [data, setData] = useState<{ invoice: Invoice; lines: Line[]; payments: Payment[]; bookings: Booking[] } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch(`/api/invoices/${encodeURIComponent(id)}`)
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error === 'not_found' ? 'Invoice not found.' : j.error); return j })
      .then(setData).catch(e => setError(String(e.message ?? e)))
  }, [id])

  if (error) return <main style={{ padding: '2rem' }}><Link href="/invoices">← Invoices</Link><p>{error}</p></main>
  if (!data) return <main style={{ padding: '2rem' }}>Loading…</main>

  const { invoice: inv, lines, payments, bookings } = data
  const paid = Math.round(payments.reduce((s, p) => s + Number(p.amount), 0) * 100) / 100
  // The last line QuickBooks sends is its own total (a subtotal with no words); the total row below shows it.
  const shown = lines.filter(l => !(l.kind === 'subtotal' && !l.description))
  // Unpaid invoices carry a barcode of the invoice number. At the register it's
  // scanned into the Clover Orders search, which filters to the open order
  // titled "NAME — INV <number>". Paid and voided invoices have nothing to ring up.
  const scanCode = inv.status === 'open' && inv.balance > 0.004 && inv.doc_number ? inv.doc_number : null

  return (
    <main className="inv-page">
      <style>{`
        .inv-page { background: #fff; color: #1A0A04; min-height: 100vh; padding: 1.5rem; font-size: 14px; }
        .inv-sheet { max-width: 820px; margin: 0 auto; }
        .inv-bar { display: flex; gap: 12px; align-items: center; margin-bottom: 18px; }
        .inv-bar a, .inv-bar button { color: #75471B; }
        .inv-table { width: 100%; border-collapse: collapse; margin-top: 18px; }
        .inv-table th { text-align: left; border-bottom: 2px solid #351E0E; padding: 6px 4px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
        .inv-table td { padding: 5px 4px; vertical-align: top; border-bottom: 1px solid #eee; }
        .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .inv-text td { padding-top: 12px; font-weight: 700; border-bottom: 1px solid #ddd; }
        .inv-sub td { font-weight: 700; border-bottom: 1px solid #bbb; }
        .inv-void { color: #b00; font-weight: 700; font-size: 18px; }
        .inv-scan { margin-top: 8px; display: inline-block; text-align: center; line-height: 1.2; }
        .inv-scan svg { display: block; max-width: 260px; height: auto; }
        .inv-scan-text { font-family: monospace; font-size: 12px; }
        .inv-scan-hint { font-size: 10px; color: #555; }
        @media print {
          .inv-bar, .no-print { display: none !important; }
          .inv-page { padding: 0; }
          @page { margin: 0.5in; }
        }
      `}</style>
      <div className="inv-sheet">
        <div className="inv-bar">
          <Link href="/invoices">← Invoices</Link>
          <button type="button" onClick={() => window.print()} style={{ background: '#351E0E', color: '#F2E8D9', border: 0, borderRadius: 3, padding: '0.45rem 1rem', fontWeight: 700, cursor: 'pointer' }}>Print</button>
          <span style={{ color: '#888', fontSize: 12 }}>Copied from QuickBooks {new Date(inv.synced_at).toLocaleString('en-US', { timeZone: 'America/Denver', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 20 }}>
          <div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/cmc-logo.png" alt="Cowboy Meat Company" style={{ height: 72 }} />
            <div style={{ marginTop: 6, lineHeight: 1.4 }}>
              Cowboy Meat Company<br />1109 Front St<br />Forsyth, MT 59327
            </div>
          </div>
          <div style={{ textAlign: 'right', lineHeight: 1.6 }}>
            <div style={{ fontSize: 24, fontWeight: 800, letterSpacing: '.05em' }}>INVOICE</div>
            <div><strong>No.</strong> {inv.doc_number}</div>
            <div><strong>Date</strong> {day(inv.txn_date)}</div>
            {inv.due_date && <div><strong>Due</strong> {day(inv.due_date)}</div>}
            {inv.booking_nos.length > 0 && <div><strong>Booking</strong> {inv.booking_nos.join(', ')}</div>}
            {inv.status === 'voided' && <div className="inv-void">VOID</div>}
            {scanCode && (
              <div className="inv-scan">
                <Barcode value={scanCode} height={44} />
                <div className="inv-scan-text">INV {scanCode}</div>
                <div className="inv-scan-hint">Scan into Clover Orders search</div>
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 40, marginTop: 20 }}>
          <div>
            <div style={{ fontSize: 12, textTransform: 'uppercase', color: '#75471B', fontWeight: 700 }}>Bill to</div>
            {addrLines(inv.bill_addr, inv.customer_name).map((l, i) => <div key={i}>{l}</div>)}
          </div>
          {inv.ship_addr && (
            <div>
              <div style={{ fontSize: 12, textTransform: 'uppercase', color: '#75471B', fontWeight: 700 }}>Ship to</div>
              {addrLines(inv.ship_addr, null).map((l, i) => <div key={i}>{l}</div>)}
            </div>
          )}
        </div>

        <table className="inv-table">
          <thead>
            <tr><th>Description</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Amount</th></tr>
          </thead>
          <tbody>
            {shown.map(l => l.kind === 'text' ? (
              <tr key={l.position} className="inv-text"><td colSpan={4}>{l.description}</td></tr>
            ) : l.kind === 'subtotal' ? (
              <tr key={l.position} className="inv-sub"><td colSpan={3} className="num">{l.description}</td><td className="num">{money(l.amount)}</td></tr>
            ) : (
              <tr key={l.position}>
                <td>{l.description || l.item_name}</td>
                <td className="num">{qtyText(l.qty)}</td>
                <td className="num">{l.rate == null ? '' : money(l.rate)}</td>
                <td className="num">{l.kind === 'discount' ? `−${money(Math.abs(Number(l.amount)))}` : money(l.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <table style={{ marginLeft: 'auto', marginTop: 14, borderCollapse: 'collapse', minWidth: 280 }}>
          <tbody>
            <tr><td style={{ padding: '3px 10px' }}>Total</td><td className="num" style={{ fontWeight: 700 }}>{money(inv.total)}</td></tr>
            {payments.map(p => (
              <tr key={p.qbo_payment_id}>
                <td style={{ padding: '3px 10px', color: '#555' }}>Paid {day(p.txn_date)}{p.method ? ` · ${p.method}` : ''}{p.reference ? ` #${p.reference}` : ''}</td>
                <td className="num" style={{ color: '#555' }}>−{money(p.amount)}</td>
              </tr>
            ))}
            {payments.length > 0 && Math.abs(inv.total - paid - inv.balance) > 0.009 && (
              <tr><td style={{ padding: '3px 10px', color: '#555' }}>Credits and adjustments</td><td className="num" style={{ color: '#555' }}>−{money(Math.round((inv.total - paid - inv.balance) * 100) / 100)}</td></tr>
            )}
            <tr style={{ borderTop: '2px solid #351E0E' }}>
              <td style={{ padding: '6px 10px', fontWeight: 800 }}>Balance due</td>
              <td className="num" style={{ fontWeight: 800, fontSize: 16 }}>{money(inv.balance)}</td>
            </tr>
          </tbody>
        </table>

        {inv.customer_memo && <p style={{ marginTop: 24, whiteSpace: 'pre-wrap' }}>{inv.customer_memo}</p>}

        <div className="no-print" style={{ marginTop: 28, borderTop: '1px solid #ddd', paddingTop: 12, color: '#555' }}>
          <strong>Bookings on this invoice:</strong>{' '}
          {bookings.length === 0 ? 'none linked yet' : bookings.map(b => (
            <span key={b.id} style={{ marginRight: 14 }}>
              {b.booking_no} · {b.source} · {b.head_count} {b.species} · kill {day(b.harvest_date)} <em>({METHOD[b.method] ?? b.method})</em>
            </span>
          ))}
        </div>
      </div>
    </main>
  )
}
