export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// One invoice from the app's copy: header, lines in order, payments, and the
// bookings it is tied to. GET /api/invoices/<QuickBooks invoice id>

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  try {
    const [inv, lines, pays, links] = await Promise.all([
      supabaseAdmin.from('qbo_invoices')
        .select('qbo_id, doc_number, txn_date, due_date, qbo_customer_id, customer_name, total, balance, status, email_status, bill_email, customer_memo, booking_nos, raw, synced_at')
        .eq('qbo_id', id).maybeSingle(),
      supabaseAdmin.from('qbo_invoice_lines')
        .select('position, kind, description, item_name, qty, rate, amount, service_date')
        .eq('qbo_invoice_id', id).order('position'),
      supabaseAdmin.from('qbo_invoice_payments')
        .select('qbo_payment_id, txn_date, amount, method, reference')
        .eq('qbo_invoice_id', id).order('txn_date'),
      supabaseAdmin.from('appointment_invoice_links')
        .select('appointment_id, method').eq('qbo_invoice_id', id),
    ])
    if (inv.error) throw new Error(inv.error.message)
    if (!inv.data) return NextResponse.json({ error: 'not_found' }, { status: 404 })

    const apptIds = (links.data ?? []).map(l => l.appointment_id as string)
    const { data: appts } = apptIds.length
      ? await supabaseAdmin.from('harvest_appointments').select('id, booking_no, harvest_date, species, head_count, source').in('id', apptIds)
      : { data: [] }

    // Only the bill-to and ship-to blocks are passed on from the raw record.
    const raw = (inv.data.raw ?? {}) as { BillAddr?: Record<string, string>; ShipAddr?: Record<string, string> }
    const { raw: _raw, ...header } = inv.data
    void _raw
    return NextResponse.json({
      invoice: { ...header, bill_addr: raw.BillAddr ?? null, ship_addr: raw.ShipAddr ?? null },
      lines: lines.data ?? [],
      payments: pays.data ?? [],
      bookings: (appts ?? []).map(a => ({ ...a, method: (links.data ?? []).find(l => l.appointment_id === a.id)?.method ?? 'manual' })),
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
