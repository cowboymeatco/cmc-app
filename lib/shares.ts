// Share sign-up list: people waiting to buy a whole, half or quarter of one of
// CMC's own animals (Charlie, 2026-12-07). Table: share_requests (see
// scripts/2026-12-07_share_requests.sql). This file is the pure part: sizes,
// how much room a booking has left, and who the list suggests for it.
//
// Sign-up order is the rule (Charlie, 2026-12-07, "3a"): each open space goes
// to the earliest buyer it fits, and the front desk confirms every match. No
// deposit: a row is just a place in line.

import { OWN_PRODUCER } from '@/lib/ownership'

export type ShareSpecies = 'Beef' | 'Hog' | 'Lamb'
export type SharePortion = 'Whole' | 'Half' | 'Quarter'
export type ShareStatus  = 'waiting' | 'assigned' | 'cancelled' | 'done'
export type ShareSource  = 'desk' | 'website' | 'shop'

export interface ShareRequest {
  id:                   string
  created_at:           string
  name:                 string
  phone:                string
  email:                string
  customer_id:          string | null
  species:              ShareSpecies
  portion:              SharePortion
  wanted_after:         string | null   // YYYY-MM-DD; null = as soon as possible
  notes:                string
  source:               ShareSource
  taken_by:             string
  status:               ShareStatus
  appointment_id:       string | null
  appointment_slot_id:  string | null
  assigned_at:          string | null
  portal_order_id:      string | null
}

export const SHARE_SPECIES: ShareSpecies[] = ['Beef', 'Hog', 'Lamb']

// What each animal can be split into. Beef goes to quarters, hogs to halves,
// lamb whole only (the website price list sells nothing smaller).
export const PORTIONS_FOR: Record<ShareSpecies, SharePortion[]> = {
  Beef: ['Whole', 'Half', 'Quarter'],
  Hog:  ['Whole', 'Half'],
  Lamb: ['Whole'],
}

export function isShareSpecies(s: unknown): s is ShareSpecies {
  return s === 'Beef' || s === 'Hog' || s === 'Lamb'
}
export function portionAllowed(species: ShareSpecies, portion: unknown): portion is SharePortion {
  return (PORTIONS_FOR[species] as unknown[]).includes(portion)
}

/** The portal shop calls hogs "Pork"; the schedule calls them "Hog". */
export function normalizeSpecies(s: string | null | undefined): ShareSpecies | null {
  const v = (s ?? '').trim().toLowerCase()
  if (v === 'beef') return 'Beef'
  if (v === 'hog' || v === 'pork' || v === 'pig') return 'Hog'
  if (v === 'lamb' || v === 'sheep') return 'Lamb'
  return null
}

/** "Half Beef" -> Half. The shop's share products are named this way. */
export function portionFromName(name: string | null | undefined): SharePortion | null {
  const m = /\b(whole|half|quarter)\b/i.exec(name ?? '')
  if (!m) return null
  return (m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()) as SharePortion
}

// Room is counted in quarters for every species, so a whole beef is 4, a half
// is 2, a quarter is 1, and a hog (no quarters) is still 4 split 2 + 2.
export const QUARTERS: Record<SharePortion, number> = { Whole: 4, Half: 2, Quarter: 1 }

export function slotQuarters(portion: string | null | undefined): number {
  const p = (portion ?? '').trim().toLowerCase()
  if (p.startsWith('half')) return 2
  if (p.startsWith('quarter')) return 1
  return 4   // Whole, or blank: a slot nobody sized takes the whole animal
}

export function isOwnBooking(a: { source?: string | null }): boolean {
  return OWN_PRODUCER.test(a.source ?? '')
}

// Bookings still worth filling: confirmed or on the way, not yet cut.
export const OPEN_STATUSES = ['Booked', 'Confirmed', 'InstructionsReceived', 'AnimalIn'] as const

export interface BookingSlot { id?: string; customer_name?: string; portion?: string; [k: string]: unknown }

export interface OpenBooking {
  id:           string
  booking_no:   string | null
  harvest_date: string
  species:      ShareSpecies
  head_count:   number
  status:       string
  slots:        BookingSlot[]
  /** Quarters still free on each head, after the slots already on it. */
  free:         number[]
}

/**
 * Lay a booking's slots onto its animals, biggest first, and return the
 * quarters left on each head. A slot is a portion of one animal, so two halves
 * fill a head and a whole needs an empty one. Slots that don't fit anywhere
 * (more names than animals) are simply over: the booking has no room.
 */
export function freeQuarters(headCount: number, slots: BookingSlot[]): number[] {
  const free = Array.from({ length: Math.max(0, Math.floor(headCount || 0)) }, () => 4)
  const sizes = slots.map(s => slotQuarters(s.portion)).sort((a, b) => b - a)
  for (const q of sizes) {
    const i = free.findIndex(f => f >= q)
    if (i >= 0) free[i] -= q
    else return free.map(() => 0)
  }
  return free
}

export interface Suggestion { request_id: string; appointment_id: string; head: number }

/**
 * Who the list would put on each open booking, in sign-up order.
 *
 * Walk the waiting buyers oldest first. Each goes to the earliest booking of
 * their species, on or after the date they asked for, with a head that still
 * has room for their size: a part-used head first, so quarters pair up on one
 * animal instead of opening a new one each. A buyer who fits nowhere is
 * skipped and keeps their place for the next booking; a smaller buyer behind
 * them can still take the space they couldn't use.
 */
export function suggest(waiting: ShareRequest[], bookings: OpenBooking[]): Suggestion[] {
  const room = new Map(bookings.map(b => [b.id, [...b.free]]))
  const byDate = [...bookings].sort((a, b) =>
    a.harvest_date.localeCompare(b.harvest_date) || (a.booking_no ?? '').localeCompare(b.booking_no ?? ''))
  const queue = [...waiting]
    .filter(r => r.status === 'waiting')
    .sort((a, b) => a.created_at.localeCompare(b.created_at))

  const out: Suggestion[] = []
  for (const r of queue) {
    const need = QUARTERS[r.portion]
    for (const b of byDate) {
      if (b.species !== r.species) continue
      if (r.wanted_after && b.harvest_date < r.wanted_after) continue
      const free = room.get(b.id)!
      // Best fit: the head with the least room that still takes them.
      let pick = -1
      for (let i = 0; i < free.length; i++) {
        if (free[i] >= need && (pick < 0 || free[i] < free[pick])) pick = i
      }
      if (pick < 0) continue
      free[pick] -= need
      out.push({ request_id: r.id, appointment_id: b.id, head: pick + 1 })
      break
    }
  }
  return out
}

/** "Quarter Beef" */
export function shareLabel(r: { species: string; portion: string }): string {
  return `${r.portion} ${r.species}`
}
