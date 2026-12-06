export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// Billed or not, per booking, from the app's copy of QuickBooks.
// GET ?ids=<appointment id>,<appointment id>,...   (up to 300)
// → { billing: { [appointment id]: { state, total, balance, paid_on, invoices, reason } } }
//   state: 'not_billed' | 'unpaid' | 'paid' | 'no_invoice'
//   'no_invoice' is a booking the office marked as not needing one (no_invoice_reason).

type State = 'not_billed' | 'unpaid' | 'paid' | 'no_invoice'

export async function GET(req: NextRequest) {
  const ids = (req.nextUrl.searchParams.get('ids') ?? '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 300)
  if (!ids.length) return NextResponse.json({ billing: {} })
  try {
    const [links, appts] = await Promise.all([
      supabaseAdmin.from('appointment_invoice_links').select('appointment_id, qbo_invoice_id').in('appointment_id', ids),
      supabaseAdmin.from('harvest_appointments').select('id, no_invoice_reason').in('id', ids),
    ])
    if (links.error) throw new Error(links.error.message)
    const invIds = [...new Set((links.data ?? []).map(l => l.qbo_invoice_id as string))]
    const { data: invs, error } = invIds.length
      ? await supabaseAdmin.from('qbo_invoices').select('qbo_id, doc_number, total, balance, status').in('qbo_id', invIds)
      : { data: [] as { qbo_id: string; doc_number: string | null; total: number; balance: number; status: string }[], error: null }
    if (error) throw new Error(error.message)
    const { data: pays } = invIds.length
      ? await supabaseAdmin.from('qbo_invoice_payments').select('qbo_invoice_id, txn_date').in('qbo_invoice_id', invIds)
      : { data: [] as { qbo_invoice_id: string; txn_date: string | null }[] }

    const invBy = new Map((invs ?? []).map(i => [i.qbo_id as string, i]))
    const lastPaid = new Map<string, string>()
    for (const p of pays ?? []) {
      const d = p.txn_date as string | null
      if (d && d > (lastPaid.get(p.qbo_invoice_id as string) ?? '')) lastPaid.set(p.qbo_invoice_id as string, d)
    }

    const billing: Record<string, { state: State; total: number; balance: number; paid_on: string | null; invoices: string[]; reason: string | null }> = {}
    for (const a of appts.data ?? []) {
      const mine = (links.data ?? []).filter(l => l.appointment_id === a.id)
        .map(l => invBy.get(l.qbo_invoice_id as string))
        .filter((i): i is NonNullable<typeof i> => !!i && i.status !== 'voided' && i.status !== 'deleted')
      const total = Math.round(mine.reduce((s, i) => s + Number(i.total), 0) * 100) / 100
      const balance = Math.round(mine.reduce((s, i) => s + Number(i.balance), 0) * 100) / 100
      const paidOn = mine.map(i => lastPaid.get(i.qbo_id as string) ?? '').sort().pop() || null
      const reason = (a.no_invoice_reason as string | null) ?? null
      const state: State = mine.length ? (balance > 0.004 ? 'unpaid' : 'paid') : reason ? 'no_invoice' : 'not_billed'
      billing[a.id as string] = { state, total, balance, paid_on: state === 'paid' ? paidOn : null, invoices: mine.map(i => (i.doc_number as string) ?? i.qbo_id as string), reason }
    }
    return NextResponse.json({ billing })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
