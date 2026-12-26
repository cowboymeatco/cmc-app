// Rules the Harvest Calendar (/schedule) shares between the page and the API:
// booking order, what can be dragged, how full a day is, the Move up list.
// Pure — no database, safe to import in the browser.
import { isoDate } from '@/lib/dates'
import type { HarvestAppointment } from '@/lib/types'
import type { KillDateSettings } from '@/lib/killDate'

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

export interface DayLoad {
  counts:   Record<string, number>   // species -> head already booked that day
  now:      number                   // head sharing this booking's kill floor cap
  after:    number                   // the same once this booking lands
  cap:      number
  capLabel: string                   // 'beef' | 'hogs, lambs and goats'
}

/** How full `date` is, and what this booking would make it. Beef has its own
 *  daily limit; hogs, lambs and goats share one (same limits lib/killDate.ts
 *  projects with). */
export function dayLoad(all: Appt[], moving: Appt, date: string, s: Pick<KillDateSettings, 'beef_head_per_kill_day' | 'small_head_per_kill_day'>): DayLoad {
  const beef = moving.species === 'Beef'
  const counts: Record<string, number> = {}
  let now = 0
  for (const a of all) {
    if (a.harvest_date !== date || a.id === moving.id || GONE.has(a.status)) continue
    const head = a.head_count ?? 1
    counts[a.species] = (counts[a.species] ?? 0) + head
    if ((a.species === 'Beef') === beef) now += head
  }
  return {
    counts, now,
    after:    now + (moving.head_count ?? 1),
    cap:      beef ? s.beef_head_per_kill_day : s.small_head_per_kill_day,
    capLabel: beef ? 'beef' : 'hogs, lambs and goats',
  }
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
