export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// The front desk's "To confirm" list: invoice-to-booking matches the app was
// not sure about (lib/qboInvoiceMatch.ts). Sure matches are linked without
// asking and never show here.
//
// GET                                   → open suggestions, best first
// POST { id, decision: 'accept' | 'reject', by }
//   accept writes the link (method 'confirmed'); reject keeps the row as
//   rejected so the same pair is never suggested again.

export async function GET() {
  try {
    const { data, error } = await supabaseAdmin.from('qbo_invoice_link_suggestions')
      .select('id, qbo_invoice_id, appointment_id, reason, score, created_at')
      .eq('status', 'open').order('score', { ascending: false }).order('created_at', { ascending: false }).limit(200)
    if (error) throw new Error(error.message)
    const rows = data ?? []
    const invIds = [...new Set(rows.map(r => r.qbo_invoice_id as string))]
    const apptIds = [...new Set(rows.map(r => r.appointment_id as string))]
    const [inv, appt] = await Promise.all([
      invIds.length
        ? supabaseAdmin.from('qbo_invoices').select('qbo_id, doc_number, txn_date, customer_name, total, balance, status').in('qbo_id', invIds)
        : Promise.resolve({ data: [] as Record<string, unknown>[] }),
      apptIds.length
        ? supabaseAdmin.from('harvest_appointments').select('id, booking_no, harvest_date, species, head_count, source').in('id', apptIds)
        : Promise.resolve({ data: [] as Record<string, unknown>[] }),
    ])
    const invBy = new Map((inv.data ?? []).map(i => [i.qbo_id as string, i]))
    const apptBy = new Map((appt.data ?? []).map(a => [a.id as string, a]))
    return NextResponse.json({
      suggestions: rows.map(r => ({ ...r, invoice: invBy.get(r.qbo_invoice_id as string) ?? null, booking: apptBy.get(r.appointment_id as string) ?? null })),
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  let body: { id?: string; decision?: string; by?: string }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'bad_json' }, { status: 400 }) }
  const id = String(body.id ?? '')
  const decision = body.decision
  const by = String(body.by ?? '').trim().slice(0, 60) || 'front desk'
  if (!id || (decision !== 'accept' && decision !== 'reject')) {
    return NextResponse.json({ error: 'id and decision (accept|reject) required' }, { status: 400 })
  }
  try {
    const { data: s, error } = await supabaseAdmin.from('qbo_invoice_link_suggestions')
      .select('id, qbo_invoice_id, appointment_id, status').eq('id', id).maybeSingle()
    if (error) throw new Error(error.message)
    if (!s) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    if (s.status !== 'open') return NextResponse.json({ error: `already ${s.status}` }, { status: 409 })

    const now = new Date().toISOString()
    if (decision === 'accept') {
      const { error: linkErr } = await supabaseAdmin.from('appointment_invoice_links').upsert({
        appointment_id: s.appointment_id, qbo_invoice_id: s.qbo_invoice_id,
        method: 'confirmed', confirmed_by: by, confirmed_at: now,
      }, { onConflict: 'appointment_id,qbo_invoice_id' })
      if (linkErr) throw new Error(linkErr.message)
    }
    const { error: upErr } = await supabaseAdmin.from('qbo_invoice_link_suggestions')
      .update({ status: decision === 'accept' ? 'accepted' : 'rejected', decided_by: by, decided_at: now })
      .eq('id', id).eq('status', 'open')
    if (upErr) throw new Error(upErr.message)
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
