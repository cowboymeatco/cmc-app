export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate } from '@/lib/dates'
import {
  OPEN_STATUSES, freeQuarters, isOwnBooking, isShareSpecies, normalizeSpecies,
  portionAllowed, portionFromName, suggest,
  type BookingSlot, type OpenBooking, type ShareRequest,
} from '@/lib/shares'

export const dynamic = 'force-dynamic'

// The share sign-up list behind the Shares tab on /orders (Charlie,
// 2026-12-07). share_requests is locked (RLS on, no anon grants), so every
// read and write goes through here on the service role.
//
//   GET    the list, the open CMC bookings with their room, and who the list
//          suggests for each. Copies new share orders from the portal shop in
//          first, so a shop buyer takes their place in line too.
//   POST   add a buyer from the desk
//   PATCH  edit a waiting buyer, or cancel / put back on the list
//
// Assigning a buyer to a booking is /api/shares/assign; the website form posts
// to /api/shares/signup.

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const bad = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status })

// Shop orders placed before the list existed were handled by hand (Cory
// Brester's half beef, order #10, and the rest), so only newer ones are copied.
const SHOP_SYNC_FROM = '2026-12-07'

type ShopItem = {
  id: string; order_id: string; product_name: string | null; species: string | null; quantity: number | string | null
  orders: { id: string; order_number: number | null; created_at: string; status: string | null; customer_notes: string | null
            customers: { id: string; name: string | null; phone: string | null; email: string | null } | null } | null
  products: { category: string | null } | null
}

// Best effort: the list still loads if this fails.
async function copyShopShares(): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from('order_items')
      .select('id, order_id, product_name, species, quantity, orders!inner(id, order_number, created_at, status, customer_notes, customers(id, name, phone, email)), products!inner(category)')
      .eq('products.category', 'share')
      .gte('orders.created_at', SHOP_SYNC_FROM)
    if (error) return error.message
    const items = (data ?? []) as unknown as ShopItem[]
    if (!items.length) return null

    const { data: have } = await supabaseAdmin
      .from('share_requests')
      .select('id, portal_order_item_id, portal_seq, status')
      .in('portal_order_item_id', items.map(i => i.id))
    const seen = new Set((have ?? []).map(h => `${h.portal_order_item_id}|${h.portal_seq}`))

    const rows: Record<string, unknown>[] = []
    const cancelledItems: string[] = []
    for (const it of items) {
      const o = it.orders
      if (!o) continue
      if ((o.status ?? '').toLowerCase() === 'cancelled') { cancelledItems.push(it.id); continue }
      const species = normalizeSpecies(it.species)
      const portion = portionFromName(it.product_name)
      if (!species || !portion || !portionAllowed(species, portion)) continue
      const n = Math.max(1, Math.round(Number(it.quantity) || 1))
      for (let seq = 1; seq <= n; seq++) {
        if (seen.has(`${it.id}|${seq}`)) continue
        rows.push({
          created_at: o.created_at,           // their place in line is when they ordered
          name: o.customers?.name?.trim() || 'Shop customer',
          phone: o.customers?.phone ?? '',
          email: o.customers?.email ?? '',
          customer_id: o.customers?.id ?? null,
          species, portion,
          notes: [`Shop order #${o.order_number ?? '?'}`, o.customer_notes ?? ''].filter(Boolean).join(' · '),
          source: 'shop', taken_by: 'Shop',
          portal_order_id: o.id, portal_order_item_id: it.id, portal_seq: seq,
        })
      }
    }
    if (rows.length) {
      const { error: insErr } = await supabaseAdmin.from('share_requests').insert(rows)
      if (insErr) return insErr.message
    }
    // A shop order cancelled after it landed comes off the list, unless the
    // buyer is already on a booking (the desk sorts that one out by hand).
    if (cancelledItems.length) {
      await supabaseAdmin.from('share_requests')
        .update({ status: 'cancelled' })
        .in('portal_order_item_id', cancelledItems)
        .eq('status', 'waiting')
    }
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

export async function GET(req: NextRequest) {
  const all = new URL(req.url).searchParams.get('all') === '1'
  const shopError = await copyShopShares()

  let q = supabaseAdmin.from('share_requests').select('*').order('created_at', { ascending: true })
  if (!all) q = q.in('status', ['waiting', 'assigned'])
  const { data: reqs, error } = await q
  if (error) return bad(error.message, 500)
  const requests = (reqs ?? []) as ShareRequest[]

  // Our own animals still to come. Bookings are few enough to filter the
  // producer name here with the same pattern /exec and /inventory use.
  const today = isoDate()
  const { data: appts, error: apptErr } = await supabaseAdmin
    .from('harvest_appointments')
    .select('id, booking_no, harvest_date, species, head_count, source, status, customers')
    .in('status', [...OPEN_STATUSES])
    .gte('harvest_date', today)
    .order('harvest_date', { ascending: true })
  if (apptErr) return bad(apptErr.message, 500)

  const bookings: OpenBooking[] = []
  for (const a of appts ?? []) {
    if (!isOwnBooking(a) || !isShareSpecies(a.species)) continue
    const slots = (Array.isArray(a.customers) ? a.customers : []) as BookingSlot[]
    bookings.push({
      id: a.id, booking_no: a.booking_no ?? null, harvest_date: a.harvest_date,
      species: a.species, head_count: Number(a.head_count) || 0, status: a.status,
      slots, free: freeQuarters(Number(a.head_count) || 0, slots),
    })
  }

  // An assigned buyer someone later took off the booking by hand on the
  // schedule: flag it rather than guess.
  const slotIds = new Map<string, Set<string>>()
  if (requests.some(r => r.status === 'assigned')) {
    const ids = [...new Set(requests.filter(r => r.status === 'assigned' && r.appointment_id).map(r => r.appointment_id!))]
    if (ids.length) {
      const { data: assignedAppts } = await supabaseAdmin
        .from('harvest_appointments').select('id, booking_no, harvest_date, customers').in('id', ids)
      for (const a of assignedAppts ?? []) {
        slotIds.set(a.id, new Set(((a.customers ?? []) as BookingSlot[]).map(s => String(s.id ?? ''))))
      }
    }
  }
  const withFlags = requests.map(r => ({
    ...r,
    off_booking: r.status === 'assigned' && !!r.appointment_id &&
      !(slotIds.get(r.appointment_id)?.has(r.appointment_slot_id ?? '') ?? false),
  }))

  return NextResponse.json({
    requests: withFlags,
    bookings,
    suggestions: suggest(requests, bookings),
    shop_error: shopError,
  })
}

function cleanText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({})) as Record<string, unknown>
  const name = cleanText(b.name, 120)
  const phone = cleanText(b.phone, 40)
  const email = cleanText(b.email, 200)
  const species = b.species
  const portion = b.portion
  const wanted = cleanText(b.wanted_after, 10)
  if (!name) return bad('Name is required')
  if (!phone && !email) return bad('A phone number or email is required')
  if (!isShareSpecies(species)) return bad('Pick beef, hog or lamb')
  if (!portionAllowed(species, portion)) return bad(`A ${species.toLowerCase()} can't be split that way`)
  if (wanted && !ISO_DAY.test(wanted)) return bad('Wanted date must be YYYY-MM-DD')

  const { data, error } = await supabaseAdmin.from('share_requests').insert({
    name, phone, email, species, portion,
    wanted_after: wanted || null,
    notes: cleanText(b.notes, 1000),
    source: 'desk',
    taken_by: cleanText(b.taken_by, 60),
  }).select().single()
  if (error) return bad(error.message, 500)
  return NextResponse.json(data)
}

export async function PATCH(req: NextRequest) {
  const b = await req.json().catch(() => ({})) as Record<string, unknown>
  const id = cleanText(b.id, 64)
  if (!id) return bad('id required')

  const { data: cur, error: curErr } = await supabaseAdmin.from('share_requests').select('*').eq('id', id).maybeSingle()
  if (curErr) return bad(curErr.message, 500)
  if (!cur) return bad('Not found', 404)

  const updates: Record<string, unknown> = {}

  if ('status' in b) {
    const to = b.status
    if (to === 'cancelled' && cur.status === 'waiting') updates.status = 'cancelled'
    else if (to === 'waiting' && cur.status === 'cancelled') updates.status = 'waiting'
    else if (to === 'done' && cur.status === 'assigned') updates.status = 'done'
    else return bad(cur.status === 'assigned'
      ? 'Take them off the booking first (Undo on the Shares tab)'
      : `Can't go from ${cur.status} to ${String(to)}`, 409)
  }

  const editable = ['name', 'phone', 'email', 'notes', 'wanted_after', 'species', 'portion']
  if (editable.some(k => k in b)) {
    if (cur.status !== 'waiting') return bad('Only a buyer still waiting can be edited', 409)
    if ('name' in b) { const v = cleanText(b.name, 120); if (!v) return bad('Name is required'); updates.name = v }
    if ('phone' in b) updates.phone = cleanText(b.phone, 40)
    if ('email' in b) updates.email = cleanText(b.email, 200)
    if ('notes' in b) updates.notes = cleanText(b.notes, 1000)
    if ('wanted_after' in b) {
      const v = cleanText(b.wanted_after, 10)
      if (v && !ISO_DAY.test(v)) return bad('Wanted date must be YYYY-MM-DD')
      updates.wanted_after = v || null
    }
    const species = 'species' in b ? b.species : cur.species
    const portion = 'portion' in b ? b.portion : cur.portion
    if (!isShareSpecies(species)) return bad('Pick beef, hog or lamb')
    if (!portionAllowed(species, portion)) return bad(`A ${species.toLowerCase()} can't be split that way`)
    updates.species = species
    updates.portion = portion
  }

  if (!Object.keys(updates).length) return NextResponse.json(cur)
  const { data, error } = await supabaseAdmin.from('share_requests').update(updates).eq('id', id).select().single()
  if (error) return bad(error.message, 500)
  return NextResponse.json(data)
}
