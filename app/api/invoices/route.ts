export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// Front desk invoice search, from the app's copy of QuickBooks
// (lib/qboInvoiceMirror.ts). Works when QuickBooks is slow or down.
//
// GET ?q=<text>&unpaid=1&limit=50
//   q can be an invoice number (3055C), a booking number (BK1234), a phone
//   number (7+ digits, matched against the QuickBooks customer's phone) or
//   part of the customer's name. Empty q lists the newest invoices.

const COLS = 'qbo_id, doc_number, txn_date, due_date, qbo_customer_id, customer_name, total, balance, status, booking_nos'

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const q = (sp.get('q') ?? '').trim()
  const unpaid = sp.get('unpaid') === '1'
  const limit = Math.min(Math.max(Number(sp.get('limit') ?? 50) || 50, 1), 100)

  try {
    let query = supabaseAdmin.from('qbo_invoices').select(COLS)
      .neq('status', 'deleted')
      .order('txn_date', { ascending: false }).order('doc_number', { ascending: false })
      .limit(limit)
    if (unpaid) query = query.eq('status', 'open')

    const digits = q.replace(/\D/g, '')
    const booking = /^bk[\s-]?(\d{4,6})$/i.exec(q)
    if (booking) {
      query = query.contains('booking_nos', [`BK${Number(booking[1])}`])
    } else if (digits.length >= 7 && digits.length >= q.replace(/[\s()+.-]/g, '').length) {
      // A phone number: find QuickBooks customers whose phone has these digits.
      const last4 = digits.slice(-4)
      const { data: custs, error } = await supabaseAdmin.from('qbo_customers')
        .select('qbo_id, phone').ilike('phone', `%${last4.slice(0, 2)}%${last4.slice(2)}%`).limit(500)
      if (error) throw new Error(error.message)
      const want = digits.slice(-10)
      const ids = (custs ?? [])
        .filter(c => String(c.phone ?? '').replace(/\D/g, '').endsWith(want))
        .map(c => c.qbo_id as string)
      if (!ids.length) return NextResponse.json({ invoices: [] })
      query = query.in('qbo_customer_id', ids)
    } else if (q) {
      // Invoice number or name. Commas and parentheses would break the filter.
      const safe = q.replace(/[,()*%]/g, ' ').trim()
      query = query.or(`doc_number.ilike.${safe}%,customer_name.ilike.%${safe}%`)
    }

    const { data, error } = await query
    if (error) throw new Error(error.message)
    const invoices = data ?? []

    // How many bookings each invoice is tied to.
    const ids = invoices.map(i => i.qbo_id as string)
    const linkCount = new Map<string, number>()
    if (ids.length) {
      const { data: links } = await supabaseAdmin.from('appointment_invoice_links').select('qbo_invoice_id').in('qbo_invoice_id', ids)
      for (const l of links ?? []) linkCount.set(l.qbo_invoice_id as string, (linkCount.get(l.qbo_invoice_id as string) ?? 0) + 1)
    }
    return NextResponse.json({
      invoices: invoices.map(i => ({ ...i, bookings: linkCount.get(i.qbo_id as string) ?? 0 })),
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
