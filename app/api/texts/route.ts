import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isStaff } from '@/lib/sms/staff'
import { normPhone, rememberPhone, isOptedOut } from '@/lib/sms/phone'
import { sendReadiness } from '@/lib/sms/send'
import { STOP_LINE } from '@/lib/sms/templates'
import { refreshBookedDrafts } from '@/lib/sms/booked'

// The texts desk: list drafts and recent texts, edit a draft, set its number,
// skip it. Approving is /api/texts/approve.

const COLS = 'id, created_at, kind, customer_name, phone, phone_source, phone_choices, body, why, status, approved_by, approved_at, sent_to, sent_at, error, merged_into'

export async function GET(req: NextRequest) {
  if (!(await isStaff(req))) return NextResponse.json({ error: 'staff_sign_in_required' }, { status: 401 })
  const view = req.nextUrl.searchParams.get('view') ?? 'drafts'
  if (view === 'booked') await refreshBookedDrafts()
  let q = supabaseAdmin.from('sms_outbox').select(COLS)
  // Booked dates have their own list, newest first, so they don't sit at the
  // bottom of the status texts.
  if (view === 'booked') q = q.eq('status', 'draft').eq('kind', 'booked').order('created_at', { ascending: false }).limit(200)
  else if (view === 'drafts') q = q.eq('status', 'draft').neq('kind', 'booked').order('created_at', { ascending: true }).limit(200)
  else q = q.neq('status', 'draft').order('updated_at', { ascending: false }).limit(150)
  const { data, error } = await q
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const { count } = await supabaseAdmin.from('sms_outbox').select('id', { count: 'exact', head: true }).eq('status', 'draft')
  const { count: booked } = await supabaseAdmin.from('sms_outbox').select('id', { count: 'exact', head: true }).eq('status', 'draft').eq('kind', 'booked')
  const r = sendReadiness()
  return NextResponse.json({ texts: data ?? [], drafts: count ?? 0, booked: booked ?? 0, sending: { ok: r.ok, live: r.live, reason: r.reason ?? null } })
}

/** { id, body? , phone?, remember?, skip?, skipped_by? } */
export async function PATCH(req: NextRequest) {
  if (!(await isStaff(req))) return NextResponse.json({ error: 'staff_sign_in_required' }, { status: 401 })
  const b = await req.json().catch(() => ({})) as { id?: string; body?: string; phone?: string; remember?: boolean; skip?: boolean; skipped_by?: string }
  if (!b.id) return NextResponse.json({ error: 'id required' }, { status: 400 })
  const { data: row } = await supabaseAdmin.from('sms_outbox').select('id, status, customer_name, customer_id').eq('id', b.id).maybeSingle()
  if (!row) return NextResponse.json({ error: 'Text not found.' }, { status: 404 })
  if (row.status !== 'draft') return NextResponse.json({ error: `This text is already ${row.status}.` }, { status: 409 })

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (b.skip) {
    patch.status = 'skipped'
    patch.skipped_by = (b.skipped_by ?? '').slice(0, 60) || null
  }
  if (typeof b.body === 'string') {
    const body = b.body.trim()
    if (!body) return NextResponse.json({ error: 'The text is empty.' }, { status: 400 })
    if (body.length > 640) return NextResponse.json({ error: 'Keep it under 640 characters.' }, { status: 400 })
    // Every status text keeps its way out.
    patch.body = /reply stop/i.test(body) ? body : `${body} ${STOP_LINE}`
  }
  if (typeof b.phone === 'string') {
    const p = normPhone(b.phone)
    if (!p) return NextResponse.json({ error: 'That is not a 10-digit US number.' }, { status: 400 })
    if (await isOptedOut(p)) return NextResponse.json({ error: 'That number replied STOP. It can’t be texted.' }, { status: 409 })
    patch.phone = p
    patch.phone_source = 'desk'
    if (b.remember !== false && row.customer_name) await rememberPhone(row.customer_name, p, 'desk', row.customer_id)
  }
  const { data, error } = await supabaseAdmin.from('sms_outbox').update(patch).eq('id', b.id).eq('status', 'draft').select(COLS)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data?.length) return NextResponse.json({ error: 'Someone else just handled this text.' }, { status: 409 })
  return NextResponse.json({ text: data[0] })
}
