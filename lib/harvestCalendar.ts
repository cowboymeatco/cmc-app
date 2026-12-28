// Rules the Harvest Calendar (/schedule) shares between the page and the API:
// booking order, what can be dragged, the Move up list. How full a week is, and
// which days are open, is lib/killWeek.ts.
// Pure — no database, safe to import in the browser.
import { isoDate } from '@/lib/dates'
import type { HarvestAppointment } from '@/lib/types'

type Appt = HarvestAppointment

/** First booked first: the last ones in are the first to move back
 *  (Charlie, 2026-12-26). */
export function byBookingOrder(a: Pick<Appt, 'created_at' | 'id'>, b: Pick<Appt, 'created_at' | 'id'>): number {
  return (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0) || a.id.localeCompare(b.id)
}

/** The day the booking was made, on the shop clock. */
export function bookedOn(a: Pick<Appt, 'created_at'>): string {
  return a.created_at ? isoDate(new Date(a.created_at)) : ''
}

const GONE    = new Set(['NoShow', 'Declined', 'Cancelled'])
const MOVABLE = new Set(['PendingRequest', 'Tentative', 'Booked', 'Confirmed', 'InstructionsReceived'])

/** Whole-booking drag: only before any animal has been checked in. */
export function canMove(a: { status?: string | null }): boolean {
  return MOVABLE.has(a.status ?? '')
}

/** Head already booked that day by species, without the booking being moved. */
export function dayHead(all: Appt[], moving: Appt, date: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const a of all) {
    if (a.harvest_date !== date || a.id === moving.id || GONE.has(a.status)) continue
    counts[a.species] = (counts[a.species] ?? 0) + (a.head_count ?? 1)
  }
  return counts
}

/** Everyone who asked to come sooner and still can, earliest booking first. */
export function moveUpList(all: Appt[], today: string): Appt[] {
  return all.filter(a => a.move_up && a.harvest_date > today && canMove(a)).sort(byBookingOrder)
}

/** The number to call: the producer's, else the first customer who left one. */
export function contactFor(a: Appt): string {
  return (a.producer_contact ?? '').trim()
    || (a.customers ?? []).map(c => (c.contact_value ?? '').trim()).find(Boolean)
    || ''
}
