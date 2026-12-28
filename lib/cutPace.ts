// Ahead or behind: weeks of cutting waiting, and who that says to move
// (Charlie, 2026-12-26: "if we underperform then we roll back. If we are ahead
// we roll forward"). Pure, no database; /api/schedule/pace gathers the numbers.
//
// Weeks of work = pounds waiting to be cut / pounds the crew cuts in a week.
// Same sum as the Monday look-ahead check: what is hanging, less a week's pace
// (cut down by the cutting days a holiday takes), plus that week's kills at
// average hanging weight. Nothing here moves a booking or tells a customer.
import { addDaysISO, dayOfWeekISO, daysBetweenISO, mondayOfISO } from '@/lib/dates'
import { HOLIDAYS } from '@/lib/holidays'
import { byBookingOrder, canMove, moveUpList } from '@/lib/harvestCalendar'
import { checkDay, isFullMark, isKillDay, nextOpenDay, unitsOf, type KillCalendar } from '@/lib/killWeek'
import type { HarvestAppointment } from '@/lib/types'

export const BEHIND_WEEKS = 2    // more than this waiting: roll back
export const AHEAD_WEEKS  = 1    // less than this waiting: roll forward
export const LOOK_AHEAD   = 5    // weeks past this one
const LOCKED_DAYS = 7            // a kill this close stays where it is

export interface PaceNumbers {
  pace_lbs:     number                    // hanging lb cut a week, last 4 weeks
  waiting_lbs:  number                    // hanging now, less kill only and stale rows
  waiting_head: number
  avg_hcw:      Record<string, number>
  cut_weekdays: number[]
  /** Bookings whose animals are already on the rail. */
  killed_ids:   string[]
  /** The last two full weeks, oldest first, in animal units. */
  cut_weeks:    { monday: string; units: number }[]
}

export interface WeekAhead {
  monday:  string
  lbs:     number    // waiting right after that week's kills
  weeks:   number
}

const DEFAULT_HCW: Record<string, number> = { Beef: 740, Hog: 206, Pork: 206, Lamb: 71, Goat: 40 }
const DONE = new Set(['Complete', 'NoShow', 'Declined', 'Cancelled'])

export function lookAhead(all: HarvestAppointment[], p: PaceNumbers, today: string): WeekAhead[] {
  const out: WeekAhead[] = []
  if (!(p.pace_lbs > 0)) return out
  const killed = new Set(p.killed_ids)
  const cutDays = p.cut_weekdays.length || 1
  let lbs = p.waiting_lbs
  for (let i = 0; i <= LOOK_AHEAD; i++) {
    const monday = addDaysISO(mondayOfISO(today), i * 7)
    let open = 0
    for (let d = 0; d < 7; d++) {
      const day = addDaysISO(monday, d)
      if (day >= today && p.cut_weekdays.includes(dayOfWeekISO(day)) && !HOLIDAYS[day]) open++
    }
    lbs = Math.max(0, lbs - p.pace_lbs * open / cutDays)
    const sunday = addDaysISO(monday, 6)
    for (const a of all) {
      if (a.harvest_date < today || a.harvest_date < monday || a.harvest_date > sunday) continue
      if (a.kill_only || DONE.has(a.status) || killed.has(a.id)) continue
      lbs += (a.head_count ?? 1) * (p.avg_hcw[a.species] ?? DEFAULT_HCW[a.species] ?? 200)
    }
    out.push({ monday, lbs: Math.round(lbs), weeks: lbs / p.pace_lbs })
  }
  return out
}

export interface RollBackRow { appt: HarvestAppointment; needed: boolean; to: string | null }
export interface RollBack    { week: WeekAhead; units: number; rows: RollBackRow[] }
export interface RollForward { week: WeekAhead; rows: { appt: HarvestAppointment; to: string }[]; marked: string | null; expand: string | null }

/** Behind: the first week still far enough out to move that ends up over two
 *  weeks of work, with its bookings, last booked first. `needed` marks enough
 *  of them to get back to two weeks. */
export function rollBack(all: HarvestAppointment[], weeks: WeekAhead[], p: PaceNumbers, c: KillCalendar): RollBack | null {
  for (const week of weeks) {
    if (week.weeks <= BEHIND_WEEKS) continue
    const sunday = addDaysISO(week.monday, 6)
    const group = all
      .filter(a => a.harvest_date >= week.monday && a.harvest_date <= sunday && !a.kill_only
        && canMove(a) && daysBetweenISO(c.today, a.harvest_date) > LOCKED_DAYS)
      .sort((a, b) => byBookingOrder(b, a))
    if (!group.length) continue
    const beef  = p.avg_hcw.Beef ?? DEFAULT_HCW.Beef
    const over  = week.lbs - BEHIND_WEEKS * p.pace_lbs
    let left = over
    // Each one that has to go takes its spot, so two are never sent to the same room.
    const plan = { ...c, bookings: [...c.bookings] }
    const rows = group.map(appt => {
      const needed = left > 0
      left -= (appt.head_count ?? 1) * (p.avg_hcw[appt.species] ?? DEFAULT_HCW[appt.species] ?? 200)
      const to = nextOpenDay(unitsOf(appt.species, appt.head_count, c.rules), plan, addDaysISO(sunday, 1), addDaysISO(sunday, 182), appt.id)
      if (needed && to) plan.bookings.push({ harvest_date: to, species: appt.species, head_count: appt.head_count })
      return { appt, needed, to }
    })
    return { week, units: over / beef, rows }
  }
  return null
}

/** The earliest open day a booking could move up to, or null. */
export function moveUpDay(a: HarvestAppointment, c: KillCalendar): string | null {
  return nextOpenDay(unitsOf(a.species, a.head_count, c.rules), c, addDaysISO(c.today, 1), addDaysISO(a.harvest_date, -1), a.id)
}

/** Ahead: the first week that ends up under a week of work and could still take
 *  a kill, with everyone who asked to move up and fits, first booked first. */
export function rollForward(all: HarvestAppointment[], weeks: WeekAhead[], c: KillCalendar): RollForward | null {
  for (const week of weeks) {
    if (week.weeks >= AHEAD_WEEKS) continue
    const days = Array.from({ length: 7 }, (_, i) => addDaysISO(week.monday, i))
      .filter(d => d > c.today && isKillDay(d, c.rules) && !HOLIDAYS[d])
      .filter(d => c.marks[d] === undefined || isFullMark(c.marks[d]))
    if (!days.length) continue
    const rows = moveUpList(all, c.today).flatMap(appt => {
      const to = moveUpDay(appt, c)
      return to ? [{ appt, to }] : []
    })
    // Why that week can't take more as it stands: marked Full by hand, or booked
    // to its limit, when the day after the kill day could be opened.
    const marked = days.every(d => c.marks[d] !== undefined) ? days[0] : null
    const next   = addDaysISO(days[days.length - 1], 1)
    const full   = checkDay(days[0], 0, c).room * c.rules.lambs_per_beef < 1 - 1e-6
    const expand = !marked && full && !isKillDay(next, c.rules) && !HOLIDAYS[next] ? next : null
    return { week, rows, marked, expand }
  }
  return null
}

/** Two straight full weeks over the limit: the next limit to try, else null. */
export function suggestedLimit(p: PaceNumbers, limit: number): number | null {
  if (p.cut_weeks.length < 2 || !p.cut_weeks.every(w => w.units > limit)) return null
  const n = Math.floor(Math.min(...p.cut_weeks.map(w => w.units)))
  return n > limit ? n : null
}

/** Hand-marked Full kill days whose week still has room under the limit. */
export function fullButRoom(c: KillCalendar, to: string): { date: string; room: number }[] {
  const out: { date: string; room: number }[] = []
  for (const [date, reason] of Object.entries(c.marks)) {
    if (date <= c.today || date > to || !isFullMark(reason) || !isKillDay(date, c.rules) || HOLIDAYS[date]) continue
    const { room } = checkDay(date, 0, c)
    if (room * c.rules.lambs_per_beef >= 1 - 1e-6) out.push({ date, room })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}
