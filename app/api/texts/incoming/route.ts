import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isStaff } from '@/lib/sms/staff'
import { normPhone } from '@/lib/sms/phone'
import { isoDate } from '@/lib/dates'
import { looksLikeDateAsk } from '@/lib/cameInBy'

// Incoming texts to the shop number and the 30 day count of who asks for a
// kill date by text. The texts arrive through /api/sms/zapier. Reading and
// tapping only: replies still go out from MessageDesk.

const DAYS = 30

export async function GET(req: NextRequest) {
  if (!(await isStaff(req))) return NextResponse.json({ error: 'staff_sign_in_required' }, { status: 401 })
  const since = new Date(Date.now() - DAYS * 86_400_000).toISOString()
  const [textRes, apptRes, custRes] = await Promise.all([
    supabaseAdmin.from('sms_log').select('id, created_at, phone, body, asked_for_date')
      .eq('direction', 'inbound').gte('created_at', since).order('created_at', { ascending: false }).limit(500),
    supabaseAdmin.from('harvest_appointments').select('created_at, harvest_date, came_in_by').gte('created_at', since).limit(1000),
    supabaseAdmin.from('customers').select('name, phone').not('phone', 'is', null).neq('phone', '').limit(1000),
  ])
  const failed = textRes.error ?? apptRes.error ?? custRes.error
  if (failed) return NextResponse.json({ error: failed.message }, { status: 500 })

  // A name only when one customer has that number. A shared ranch phone shows
  // the number alone rather than a guess.
  const names = new Map<string, Set<string>>()
  for (const c of custRes.data ?? []) {
    const p = normPhone(c.phone)
    const n = String(c.name ?? '').trim()
    if (p && n) names.set(p, (names.get(p) ?? new Set()).add(n))
  }

  const rows = textRes.data ?? []
  const texts = rows.map(t => {
    const who = names.get(t.phone)
    return { ...t, name: who?.size === 1 ? [...who][0] : null, guess: looksLikeDateAsk(t.body ?? '') }
  })

  // Kill dates booked ahead. A sheet typed in after the kill is not a booking.
  const booked = (apptRes.data ?? []).filter(a => a.harvest_date > isoDate(new Date(a.created_at)))
  const by: Record<string, number> = {}
  for (const a of booked) by[a.came_in_by ?? 'unknown'] = (by[a.came_in_by ?? 'unknown'] ?? 0) + 1

  return NextResponse.json({
    texts,
    count: {
      days: DAYS,
      // People, not texts: one rancher sending four texts is one ask.
      asked: new Set(rows.filter(t => t.asked_for_date === true).map(t => t.phone)).size,
      untapped: rows.filter(t => t.asked_for_date === null).length,
      booked: booked.length - (by.own ?? 0),
      by,
    },
  })
}

/** { id, asked_for_date: true | false | null } */
export async function PATCH(req: NextRequest) {
  if (!(await isStaff(req))) return NextResponse.json({ error: 'staff_sign_in_required' }, { status: 401 })
  const b = await req.json().catch(() => ({})) as { id?: string; asked_for_date?: boolean | null }
  if (!b.id || !(b.asked_for_date === null || typeof b.asked_for_date === 'boolean')) {
    return NextResponse.json({ error: 'id and asked_for_date required' }, { status: 400 })
  }
  const { data, error } = await supabaseAdmin.from('sms_log').update({ asked_for_date: b.asked_for_date })
    .eq('id', b.id).eq('direction', 'inbound').select('id')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data?.length) return NextResponse.json({ error: 'Text not found.' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
