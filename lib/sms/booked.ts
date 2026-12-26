// The booked date text: what a caller gets after the desk books them.
//
// Charlie, 2026-12-26: booking "is all via phone call right now but I think
// that culture will change quickly", then "Yes, add it" to texting each caller
// their date with a line saying to text next time.
//
//   - Drafted the moment the desk saves a new booking that came by phone or
//     walk in and has a cell number on it. Never for old bookings, our own
//     animals, or a booking that already came by text or online.
//   - The desk presses Send on /texts, like every other customer text.
//   - The draft follows the booking. Before the list shows it and again right
//     before it goes, it is held against the booking: a new day, animal or head
//     count rewrites it and it waits for a fresh Send; a cancelled booking or a
//     kill day that has passed skips it. Once sent, nothing more is texted.

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate } from '@/lib/dates'
import { isOptedOut, normPhone } from '@/lib/sms/phone'
import { bookedDay, bookedText } from '@/lib/sms/templates'
import { draftsSince } from '@/lib/sms/config'

const CMC_NAME = /cowboy\s*meat|^cmc\b/i
const STILL_ON = new Set(['Booked', 'Confirmed', 'InstructionsReceived'])

interface Booking {
  id: string
  harvest_date: string
  species: string
  head_count: number | null
  source: string | null
  status: string | null
  producer_id?: string | null
  producer_contact?: string | null
  came_in_by?: string | null
}
interface Facts { harvest_date: string; species: string; head: number }

const factsOf = (b: Booking): Facts => ({ harvest_date: b.harvest_date, species: b.species, head: Math.max(1, Number(b.head_count) || 1) })
const same = (a: Partial<Facts> | null | undefined, b: Facts) => a?.harvest_date === b.harvest_date && a?.species === b.species && a?.head === b.head
const isOn = (b: Booking) => STILL_ON.has(b.status ?? '') && b.harvest_date >= isoDate()

/** Draft the text for a booking just made. True when one now waits on /texts.
 *  Never throws: the booking is saved whatever happens here. */
export async function draftBookedText(b: Booking): Promise<boolean> {
  try {
    if (!draftsSince()) return false   // customer texts are switched off here
    if (b.came_in_by !== 'phone' && b.came_in_by !== 'walk_in') return false
    if (CMC_NAME.test(b.source ?? '') || !isOn(b) || b.harvest_date <= isoDate()) return false
    const phone = normPhone(b.producer_contact)
    if (!phone) return false
    const optedOut = await isOptedOut(phone)
    const { data, error } = await supabaseAdmin.from('sms_outbox').upsert([{
      kind: 'booked',
      source_type: 'harvest_appointment',
      source_id: b.id,
      dedupe_key: `booked:${b.id}`,
      customer_name: (b.source ?? '').trim() || 'No name on the booking',
      customer_id: b.producer_id ?? null,
      phone,
      phone_source: 'booking',
      body: bookedText(factsOf(b)),
      why: 'Just booked by the desk',
      meta: factsOf(b),
      status: optedOut ? 'skipped' : 'draft',
      error: optedOut ? 'opted out (replied STOP)' : null,
    }], { onConflict: 'dedupe_key', ignoreDuplicates: true }).select('id')
    if (error) { console.error(`[booked text] ${error.message}`); return false }
    return !optedOut && !!data?.length
  } catch (e) {
    console.error(`[booked text] ${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

export interface BookedRow { id: string; source_id: string; meta: unknown; status: string; body?: string }

/** Hold one unsent text against its booking. 'ok' means it still says the truth. */
async function holdAgainst(row: BookedRow, b: Booking | undefined): Promise<'ok' | 'rewritten' | 'skipped'> {
  const now = new Date().toISOString()
  if (!b || !isOn(b)) {
    await supabaseAdmin.from('sms_outbox')
      .update({ status: 'skipped', error: b ? 'the booking is no longer coming up' : 'the booking was cancelled', updated_at: now })
      .eq('id', row.id).eq('status', row.status)
    return 'skipped'
  }
  const facts = factsOf(b)
  if (same(row.meta as Partial<Facts> | null, facts)) return 'ok'
  await supabaseAdmin.from('sms_outbox').update({
    status: 'draft', approved_by: null, approved_at: null,
    body: bookedText(facts), meta: facts, why: 'The booking changed, so this was rewritten', updated_at: now,
  }).eq('id', row.id).eq('status', row.status)
  return 'rewritten'
}

const BOOKING_COLS = 'id, harvest_date, species, head_count, source, status'

/** Right before a send. A failed read stops the send rather than guess. */
export async function checkBookedText(row: BookedRow): Promise<'ok' | 'rewritten' | 'skipped' | 'no_date' | 'unreadable'> {
  const { data, error } = await supabaseAdmin.from('harvest_appointments').select(BOOKING_COLS).eq('id', row.source_id).maybeSingle()
  if (error) return 'unreadable'
  const booking = (data as Booking | null) ?? undefined
  const held = await holdAgainst(row, booking)
  // The desk can reword it, but the words must still carry the booked day.
  if (held === 'ok' && booking && !(row.body ?? '').includes(bookedDay(booking.harvest_date))) {
    await supabaseAdmin.from('sms_outbox').update({
      status: 'draft', approved_by: null, approved_at: null,
      why: `Not sent: it has to say ${bookedDay(booking.harvest_date)}`, updated_at: new Date().toISOString(),
    }).eq('id', row.id).eq('status', row.status)
    return 'no_date'
  }
  return held
}

/** Before the desk sees the list: bring every waiting booked text up to date. */
export async function refreshBookedDrafts(): Promise<void> {
  const { data: rows, error } = await supabaseAdmin.from('sms_outbox').select('id, source_id, meta, status').eq('kind', 'booked').eq('status', 'draft').limit(200)
  if (error || !rows?.length) return
  const { data: appts, error: aErr } = await supabaseAdmin.from('harvest_appointments').select(BOOKING_COLS).in('id', rows.map(r => r.source_id))
  if (aErr) return   // leave them; the send checks again
  const byId = new Map((appts ?? []).map(a => [a.id as string, a as Booking]))
  await Promise.all(rows.map(r => holdAgainst(r, byId.get(r.source_id))))
}
