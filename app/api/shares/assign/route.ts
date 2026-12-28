export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { linkCustomers } from '@/lib/appointmentCustomers'
import {
  OPEN_STATUSES, QUARTERS, freeQuarters, isOwnBooking,
  type BookingSlot, type ShareRequest,
} from '@/lib/shares'

export const dynamic = 'force-dynamic'

// POST   /api/shares/assign { request_id, appointment_id }
//   The front desk's Confirm on the Shares tab. Puts a waiting buyer on one of
//   our own bookings as a slot they pay for (payment_responsibility
//   'customer'), the same way a buyer is added on the schedule, so they flow
//   into cut sheets, the cut schedule and billing like any other customer.
// DELETE /api/shares/assign { request_id }
//   Undo: takes that slot back off the booking and returns the buyer to the
//   list in their original place (their created_at never changes).
//
// The booking's customers list is read, changed and written back, the same as
// the schedule page saves it; there is no transaction on the edge. The buyer's
// row is claimed first (waiting -> assigned) so two clicks can't place them
// twice, and released again if the booking write fails.

const bad = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status })

export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({})) as Record<string, unknown>
  const requestId = String(b.request_id ?? '').trim()
  const apptId = String(b.appointment_id ?? '').trim()
  if (!requestId || !apptId) return bad('request_id and appointment_id required')

  const { data: r } = await supabaseAdmin.from('share_requests').select('*').eq('id', requestId).maybeSingle()
  if (!r) return bad('Buyer not found', 404)
  const buyer = r as ShareRequest
  if (buyer.status !== 'waiting') return bad('That buyer is not waiting any more', 409)

  const { data: a } = await supabaseAdmin
    .from('harvest_appointments')
    .select('id, booking_no, harvest_date, species, head_count, source, status, customers')
    .eq('id', apptId).maybeSingle()
  if (!a) return bad('Booking not found', 404)
  if (!isOwnBooking(a)) return bad('That booking is not one of our own animals', 409)
  if (!(OPEN_STATUSES as readonly string[]).includes(a.status)) return bad(`That booking is ${a.status}`, 409)
  if (a.species !== buyer.species) return bad(`That booking is ${a.species}, the buyer wants ${buyer.species}`, 409)

  const slots = (Array.isArray(a.customers) ? a.customers : []) as BookingSlot[]
  const free = freeQuarters(Number(a.head_count) || 0, slots)
  if (!free.some(f => f >= QUARTERS[buyer.portion])) {
    return bad(`No room left for a ${buyer.portion.toLowerCase()} on ${a.booking_no ?? 'that booking'}`, 409)
  }

  const slotId = crypto.randomUUID()
  const slot = {
    id: slotId,
    customer_name: buyer.name,
    customer_id: buyer.customer_id,
    portion: buyer.portion,
    payment_responsibility: 'customer',
    contact_preference: buyer.phone ? 'Phone Call' : 'Email',
    contact_value: buyer.phone || buyer.email,
    linked_cutting_instruction_id: '',
    reminder_last_sent_at: null,
    reminder_count: 0,
  }

  // Claim the buyer first.
  const { data: claimed } = await supabaseAdmin.from('share_requests')
    .update({ status: 'assigned', appointment_id: apptId, appointment_slot_id: slotId, assigned_at: new Date().toISOString() })
    .eq('id', requestId).eq('status', 'waiting')
    .select('id')
  if (!claimed?.length) return bad('That buyer was just placed by someone else', 409)

  const customers = await linkCustomers([...slots, slot]) as BookingSlot[]
  const { error } = await supabaseAdmin.from('harvest_appointments').update({ customers }).eq('id', apptId)
  if (error) {
    await supabaseAdmin.from('share_requests')
      .update({ status: 'waiting', appointment_id: null, appointment_slot_id: null, assigned_at: null })
      .eq('id', requestId)
    return bad(error.message, 500)
  }

  // Remember the customers row the schedule linked, for the next time.
  const linked = customers.find(c => c.id === slotId)?.customer_id
  if (linked && !buyer.customer_id) {
    await supabaseAdmin.from('share_requests').update({ customer_id: linked }).eq('id', requestId)
  }

  return NextResponse.json({ ok: true, appointment_id: apptId, booking_no: a.booking_no, slot_id: slotId })
}

export async function DELETE(req: NextRequest) {
  const b = await req.json().catch(() => ({})) as Record<string, unknown>
  const requestId = String(b.request_id ?? '').trim()
  if (!requestId) return bad('request_id required')

  const { data: r } = await supabaseAdmin.from('share_requests').select('*').eq('id', requestId).maybeSingle()
  if (!r) return bad('Buyer not found', 404)
  const buyer = r as ShareRequest
  if (buyer.status !== 'assigned') return bad('That buyer is not on a booking', 409)

  if (buyer.appointment_id) {
    const { data: a } = await supabaseAdmin
      .from('harvest_appointments').select('id, customers').eq('id', buyer.appointment_id).maybeSingle()
    if (a) {
      const slots = (Array.isArray(a.customers) ? a.customers : []) as BookingSlot[]
      const mine = slots.find(s => s.id === buyer.appointment_slot_id)
      // A slot with a cut sheet on it has work hanging off it; take it off on
      // the schedule, where that link is visible, not from here.
      if (mine && String(mine.linked_cutting_instruction_id ?? '').trim()) {
        return bad('This buyer already has a cut sheet on the booking. Take them off on the Harvest Calendar instead.', 409)
      }
      if (mine) {
        const { error } = await supabaseAdmin.from('harvest_appointments')
          .update({ customers: slots.filter(s => s.id !== buyer.appointment_slot_id) })
          .eq('id', a.id)
        if (error) return bad(error.message, 500)
      }
    }
  }

  const { error } = await supabaseAdmin.from('share_requests')
    .update({ status: 'waiting', appointment_id: null, appointment_slot_id: null, assigned_at: null })
    .eq('id', requestId)
  if (error) return bad(error.message, 500)
  return NextResponse.json({ ok: true })
}
