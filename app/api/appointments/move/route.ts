export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { addDaysISO, daysBetweenISO } from '@/lib/dates'
import { moveCarcasses } from '@/lib/appointmentMoves'
import { canMove } from '@/lib/harvestCalendar'

export const dynamic = 'force-dynamic'

// POST /api/appointments/move
//   { id, from_date: YYYY-MM-DD, to_date: YYYY-MM-DD, move_up?: boolean }
//
// The Harvest Calendar's drag and drop, and its Undo (Charlie, 2026-12-26: "I
// would like a drag and drop function on that Harvest Calendar"). Writes the
// kill day and the drop-off day and nothing else, so the booking keeps its
// created_at — its place in line — and nobody else's edits are overwritten.
// Nothing here texts or emails a customer.
//
// - from_date is the day the screen showed. If somebody has moved the booking
//   since, nothing is written and the desk is told to refresh.
// - The drop-off day keeps its distance from the kill day (normally the day
//   before).
// - A booking whose animals are already checked in is refused. Its carcass
//   numbers are spent on the old day, and that move belongs in the booking
//   form, which records the roll.
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const bad = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status })

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const id       = String(body.id ?? '').trim()
  const fromDate = String(body.from_date ?? '')
  const toDate   = String(body.to_date ?? '')
  if (!id) return bad('id required')
  if (!ISO_DAY.test(fromDate) || !ISO_DAY.test(toDate)) return bad('from_date and to_date must be YYYY-MM-DD')
  if (fromDate === toDate) return bad('That is the day it is already on.')

  const { data: appt, error: aErr } = await supabaseAdmin
    .from('harvest_appointments')
    .select('id, harvest_date, receive_date, status')
    .eq('id', id)
    .maybeSingle()
  if (aErr) return bad(aErr.message, 500)
  if (!appt) return bad('This booking is no longer on the calendar. Refresh the page.', 404)
  if (appt.harvest_date !== fromDate) return bad('Somebody already moved this booking. Refresh the page to see where it is now.', 409)
  if (!canMove(appt)) return bad('These animals are already checked in. Open the booking to change its day.', 409)

  const [animals, killed] = await Promise.all([
    supabaseAdmin.from('animal_receiving_log').select('status').eq('appointment_id', id),
    supabaseAdmin.from('harvest_log').select('id').eq('appointment_id', id).not('hot_carcass_weight_lbs', 'is', null).limit(1),
  ])
  if (animals.error || killed.error) return bad('Could not check whether the animals are in yet. Nothing was moved; try again.', 500)
  if ((animals.data ?? []).some(a => a.status !== 'no_show' && a.status !== 'removed') || (killed.data ?? []).length > 0) {
    return bad('These animals are already checked in. Open the booking to change its day.', 409)
  }

  const lead = appt.receive_date ? daysBetweenISO(appt.receive_date as string, fromDate) : 1
  const updates: Record<string, unknown> = { harvest_date: toDate, receive_date: addDaysISO(toDate, -lead) }
  if (typeof body.move_up === 'boolean') updates.move_up = body.move_up

  const { data, error } = await supabaseAdmin
    .from('harvest_appointments')
    .update(updates)
    .eq('id', id)
    .eq('harvest_date', fromDate)   // still where the screen had it
    .select()
    .maybeSingle()
  if (error) return bad(error.message, 500)
  if (!data) return bad('Somebody already moved this booking. Refresh the page to see where it is now.', 409)

  await moveCarcasses(id, toDate)
  return NextResponse.json(data)
}
