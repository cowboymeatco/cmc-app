export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
// `customers` is under RLS and the anon key can no longer reach it. Booking an
// appointment auto-creates and re-roles producer/customer records, which is a
// staff action with no signed-in user behind it, so those specific queries —
// and only those — run on the service role. Server-side only.
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// GET /api/appointments â€” list appointments
//   ?date=YYYY-MM-DD  â€” only that harvest date
//   ?ids=a,b,c        â€” only those appointment ids (the cut schedule fetches
//                       just the appointments its cooler carcasses reference)
//   ?status=Booked    â€” only that status (the cut schedule's Upcoming
//                       Bookings rail uses this for "not yet harvested")
//   ?from=YYYY-MM-DD  â€” that harvest date onward, whatever the status. The cut
//                       schedule draws kill days from this: a day the plant is
//                       killing is a day it isn't cutting, whether the animals
//                       are still booked or already on the rail.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const date = searchParams.get('date')
  const from = searchParams.get('from')
  const idsParam = searchParams.get('ids')
  const status = searchParams.get('status')

  let query = supabaseAdmin
    .from('harvest_appointments')
    .select('*')
    .order('harvest_date', { ascending: true })

  if (date) {
    query = query.eq('harvest_date', date)
  }
  if (from) {
    query = query.gte('harvest_date', from)
  }
  if (idsParam !== null) {
    const ids = idsParam.split(',').map(s => s.trim()).filter(Boolean)
    if (ids.length === 0) return NextResponse.json([])
    query = query.in('id', ids)
  }
  if (status) {
    query = query.eq('status', status)
  }

  const { data, error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(data)
}

// Every customer name typed into an appointment used to live only inside this
// table's `customers` JSON column, so the `customers` table stayed empty and the
// schedule's name autocomplete had nothing to suggest. On save we now look each
// name up and, if it's new, create the customer record and link it back by id.
//
// This is a convenience layer: if anything here fails the appointment still
// saves, just unlinked. Never block an operator from booking an animal.
type ApptCustomer = { customer_name?: string; customer_id?: string | null; contact_value?: string; contact_preference?: string; [k: string]: unknown }

async function linkCustomers(list: unknown): Promise<unknown> {
  if (!Array.isArray(list) || list.length === 0) return list ?? []

  const seen = new Map<string, string>() // lowercased name -> customer id, for dupes within one appointment
  const out: ApptCustomer[] = []

  for (const entry of list as ApptCustomer[]) {
    const c = { ...entry }
    const name = (c.customer_name ?? '').trim()

    // Already linked, or nothing to link on.
    if (c.customer_id || !name) { out.push(c); continue }

    try {
      const key = name.toLowerCase()
      if (seen.has(key)) { c.customer_id = seen.get(key)!; out.push(c); continue }

      // ilike with no wildcards is a case-insensitive exact match.
      const { data: found } = await supabaseAdmin
        .from('customers').select('id').ilike('name', name).limit(1)

      let id = found?.[0]?.id as string | undefined

      if (!id) {
        const contact = (c.contact_value ?? '').trim()
        const isEmail = contact.includes('@')
        const pref = c.contact_preference
        const { data: created } = await supabaseAdmin
          .from('customers')
          .insert([{
            name,
            ranch_name: '',
            phone: isEmail ? '' : contact,
            email: isEmail ? contact : '',
            // The form defaults contact_preference to Email even when the value
            // is a phone number, so trust the value's shape over the default.
            preferred_contact: isEmail ? 'Email'
              : (pref === 'Phone Call' || pref === 'Text Message') ? pref
              : 'Phone Call',
            notes: 'Auto-created from schedule',
          }])
          .select('id')
          .single()
        id = created?.id as string | undefined
      }

      if (id) { c.customer_id = id; seen.set(key, id) }
    } catch {
      // Leave this one unlinked and keep going.
    }

    out.push(c)
  }

  return out
}

// A drop-off booking is created with a blank customer slot (just a portion) —
// the buyer's name only arrives later, on the cut sheet they submit. When a slot
// is linked to a cut sheet but still has no name, copy the name off the sheet.
// The Cut Schedule and the producer/customer report both read the slot, not the
// sheet, so without this the buyer Jill just linked shows up blank on both
// (Jill/Charlie, 2026-07-29).
async function backfillLinkedNames(list: unknown): Promise<unknown> {
  if (!Array.isArray(list) || list.length === 0) return list ?? []
  const slots = list as ApptCustomer[]
  const needy = slots.filter(c =>
    !(c.customer_name ?? '').toString().trim() &&
    typeof c.linked_cutting_instruction_id === 'string' &&
    (c.linked_cutting_instruction_id as string).length > 0
  )
  if (needy.length === 0) return slots

  const ids = [...new Set(needy.map(c => c.linked_cutting_instruction_id as string))]
  const { data } = await supabaseAdmin
    .from('cutting_instructions')
    .select('id, customer_name, data')
    .in('id', ids)

  const nameById = new Map<string, string>()
  for (const ci of data ?? []) {
    const nm = ((ci.customer_name as string) ?? (ci.data as { customerName?: string } | null)?.customerName ?? '').trim()
    if (nm) nameById.set(ci.id as string, nm)
  }

  return slots.map(c => {
    if ((c.customer_name ?? '').toString().trim()) return c
    const id = c.linked_cutting_instruction_id as string | undefined
    const nm = id ? nameById.get(id) : undefined
    return nm ? { ...c, customer_name: nm } : c
  })
}

// Resolve the source (ranch / producer name) to a customers-table row,
// creating one (role 'producer') when the name is new — same treatment the
// buying customers get. producer_id is what puts the record on the /customers
// Producers tab and the animal on that producer's portal dashboard. A match
// on an existing customer-role record upgrades it to 'both': same name typed
// as a source means they're producing too.
async function resolveProducerId(source: unknown): Promise<string | null> {
  const name = typeof source === 'string' ? source.trim() : ''
  if (!name) return null
  try {
    // ilike with no wildcards is a case-insensitive exact match.
    const { data } = await supabaseAdmin.from('customers').select('id, role').ilike('name', name).limit(1)
    const found = data?.[0]
    if (found) {
      if (found.role === 'customer') {
        await supabaseAdmin.from('customers').update({ role: 'both' }).eq('id', found.id)
      }
      return found.id as string
    }
    const { data: created } = await supabaseAdmin
      .from('customers')
      .insert([{
        name,
        ranch_name: '',
        phone: '',
        email: '',
        preferred_contact: 'Phone Call',
        notes: 'Auto-created from schedule source',
        role: 'producer',
      }])
      .select('id')
      .single()
    return (created?.id as string | undefined) ?? null
  } catch {
    return null
  }
}

// A QuickBooks customer picked on a booking is a person saying "this name bills
// to that customer". Keep it for the next booking under the same name — only
// where no link exists yet, so a booking never silently re-points somebody
// else's confirmed link (2026-09-14). Convenience only: never blocks the save.
async function rememberQboLinks(appt: Record<string, unknown> | null) {
  if (!appt) return
  try {
    const source = String(appt.source ?? '').trim()
    if (source && appt.producer_qbo_customer_id) {
      await supabaseAdmin.from('producer_qbo_links')
        .upsert([{ producer_name: source, qbo_customer_id: String(appt.producer_qbo_customer_id) }], { onConflict: 'producer_name', ignoreDuplicates: true })
      if (appt.producer_id) {
        await supabaseAdmin.from('customers').update({ qbo_customer_id: String(appt.producer_qbo_customer_id) })
          .eq('id', String(appt.producer_id)).or('qbo_customer_id.is.null,qbo_customer_id.eq.')
      }
    }
    for (const c of (Array.isArray(appt.customers) ? appt.customers : []) as ApptCustomer[]) {
      const name = (c.customer_name ?? '').trim()
      const qbo = c.qbo_customer_id ? String(c.qbo_customer_id) : ''
      if (!name || !qbo) continue
      await supabaseAdmin.from('customer_qbo_links')
        .upsert([{ customer_name: name, qbo_customer_id: qbo }], { onConflict: 'customer_name', ignoreDuplicates: true })
      if (c.customer_id) {
        await supabaseAdmin.from('customers').update({ qbo_customer_id: qbo }).eq('id', c.customer_id).or('qbo_customer_id.is.null,qbo_customer_id.eq.')
      }
    }
  } catch { /* the booking saved; the link is a bonus */ }
}

// POST /api/appointments â€” create a new appointment
export async function POST(req: NextRequest) {
  const body = await req.json()
  const { data, error } = await supabaseAdmin
    .from('harvest_appointments')
    .insert([{
      harvest_date:      body.harvest_date,
      // Null lets the DB trigger default it to the day before harvest.
      receive_date:      body.receive_date || null,
      species:           body.species,
      head_count:        body.head_count ?? 1,
      source:            body.source ?? '',
      producer_contact:  body.producer_contact ?? '',
      notes:             body.notes ?? '',
      status:            body.status ?? 'Booked',
      linked_carcass_id: body.linked_carcass_id ?? '',
      customers:         await linkCustomers(body.customers),
      producer_id:       body.producer_id ?? await resolveProducerId(body.source),
      producer_qbo_customer_id: body.producer_qbo_customer_id ?? null,
      producer_qbo_name:        body.producer_qbo_name ?? null,
      kill_only:                !!body.kill_only,
      // Billed as flat fees (price list: outdoor_kill, rush) — Charlie, 2026-11-11.
      outdoor_kill:             !!body.outdoor_kill,
      rush:                     !!body.rush,
    }])
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await rememberQboLinks(data)
  return NextResponse.json(data)
}

// Moving an appointment to another day, once its animals are already checked in,
// spends carcass numbers on the old day that can't be handed back: tags for that
// day are printed with its Julian code and the numbers are physically on the
// rail. Record the move so the old day's worksheet keeps showing those numbers
// as "moved to <date>" instead of letting everyone behind slide up onto them
// (Charlie, 2026-08-03). Best-effort — a failure here never blocks the move.
async function recordRoll(id: string, fromDate: string, toDate: string) {
  try {
    const { data: appt } = await supabaseAdmin
      .from('harvest_appointments')
      .select('source, species, head_count, customers')
      .eq('id', id)
      .single()
    if (!appt) return

    const { data: animals } = await supabaseAdmin
      .from('animal_receiving_log')
      .select('animal_index, status, received_at')
      .eq('appointment_id', id)
    const all = animals ?? []
    // Nothing was ever checked in on the old day, so it spent no numbers —
    // this is an ordinary reschedule, not a roll.
    if (all.length === 0) return

    const live = all.filter(a => a.status !== 'no_show' && a.status !== 'removed')
    if (live.length === 0) return

    const slots = Math.max(
      all.length,
      ...all.map(a => (a.animal_index as number) ?? 0),
      (appt.head_count as number) ?? 0,
    )
    const firstIn = live
      .map(a => a.received_at as string)
      .filter(Boolean)
      .sort()[0] ?? null

    const slot0 = (appt.customers as { customer_name?: string }[] | null)?.[0]
    await supabaseAdmin.from('harvest_rolls').insert([{
      appointment_id: id,
      from_date: fromDate,
      to_date:   toDate,
      producer:  (appt.source as string) || slot0?.customer_name || 'Unknown',
      species:   (appt.species as string) ?? '',
      slots,
      first_in:  firstIn,
    }])
  } catch {
    // The move itself matters more than the paper trail.
  }
}

// Moving a booking moves its carcasses with it.
//
// Part A seeds a harvest_log row per head as soon as the booking is on a day,
// and that row carries its own harvest_date. Rescheduling the appointment left
// those rows behind, so an animal taken off the schedule went on standing in
// Part B of a kill day it was no longer part of (Jill, 2026-08-25 - Wibaux
// Belles was still on the 8/25 list after the booking moved to 9/3).
//
// A row that has real harvest data on it stays put: weights, a knock time or a
// finished Part B mean the animal was killed that day, and a kill record is a
// record of a day, not of a booking. Same test the Harvest Log's delete guard
// uses before it warns.
async function moveCarcasses(apptId: string, toDate: string) {
  try {
    const { data: logs } = await supabaseAdmin
      .from('harvest_log')
      .select('id, hot_carcass_weight_lbs, live_weight_lbs, part_b_complete, knock_time')
      .eq('appointment_id', apptId)

    const unharvested = (logs ?? []).filter(l =>
      l.hot_carcass_weight_lbs == null && l.live_weight_lbs == null && !l.part_b_complete && !l.knock_time)
    if (unharvested.length === 0) return

    await supabaseAdmin
      .from('harvest_log')
      .update({ harvest_date: toDate })
      .in('id', unharvested.map(l => l.id))
  } catch {
    // Same rule as the roll log: the booking's move is what matters.
  }
}

// PATCH /api/appointments â€” update an appointment
export async function PATCH(req: NextRequest) {
  const body = await req.json()
  const { id, ...updates } = body

  // Capture the day being left before the update lands.
  let rollFrom: string | null = null
  if ('harvest_date' in updates && updates.harvest_date) {
    const { data: before } = await supabaseAdmin
      .from('harvest_appointments')
      .select('harvest_date')
      .eq('id', id)
      .single()
    const prev = before?.harvest_date as string | undefined
    if (prev && prev !== updates.harvest_date) rollFrom = prev
  }

  // The booking number is set once by the database (BK1001, BK1002, ...) and
  // printed on QuickBooks invoices; an edit never changes it.
  delete updates.booking_no

  // An empty receive_date means "use the default" — coerce to null so the
  // trigger fills the day before harvest instead of erroring on ''.
  if ('receive_date' in updates && !updates.receive_date) updates.receive_date = null

  // Only touch `customers` when the edit actually carries it. Backfill any
  // just-linked-but-unnamed slot from its cut sheet FIRST, so linkCustomers
  // then resolves a customer_id for the newly filled name.
  if ('customers' in updates) {
    updates.customers = await backfillLinkedNames(updates.customers)
    updates.customers = await linkCustomers(updates.customers)
  }

  // Keep producer_id mirroring the source name (unless the caller — e.g. the
  // portal — set it explicitly). Re-resolving on every source edit means a
  // renamed source can't leave a stale link behind.
  if ('source' in updates && !('producer_id' in updates)) {
    updates.producer_id = await resolveProducerId(updates.source)
  }

  const { data, error } = await supabaseAdmin
    .from('harvest_appointments')
    .update(updates)
    .eq('id', id)
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await rememberQboLinks(data)
  if (rollFrom) {
    await recordRoll(id, rollFrom, updates.harvest_date)
    await moveCarcasses(id, updates.harvest_date)
  }
  return NextResponse.json(data)
}

// DELETE /api/appointments â€” delete an appointment
export async function DELETE(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const id = searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })

  const { error } = await supabaseAdmin
    .from('harvest_appointments')
    .delete()
    .eq('id', id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
