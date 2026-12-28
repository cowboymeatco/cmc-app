// The weekly kill limit (Charlie, 2026-12-26): bookings are held to so many
// animal units a week, any animal, on the days open for kills.
//
//   1 beef = 3 hogs = 6 lambs = 6 goats
//   15 units a week, Monday to Sunday, for new bookings
//   Thursday is the kill day. Any other day stays closed until he opens it, and
//   an opened day adds its own units to that week.
//   A day marked Full or Closed by hand stays that way whatever the count says.
//   Bookings already made stay put, also in weeks over the limit.
//
// Settings: capacity_settings (scripts/2026-12-26_kill_limit.sql). Pure, no
// database. The producer portal carries a copy of this file
// (cmc-platform/apps/portal/lib/killWeek.ts): change both together.
import { addDaysISO, dayOfWeekISO, mondayOfISO } from './dates'
import { HOLIDAYS } from './holidays'

export interface KillRules {
  weekly_unit_limit: number
  hogs_per_beef:     number
  lambs_per_beef:    number
  goats_per_beef:    number
  kill_weekdays:     number[]                 // 0=Sun..6=Sat
  open_kill_days:    Record<string, number>   // opened by hand -> units it adds
}

export const KILL_RULE_DEFAULTS: KillRules = {
  weekly_unit_limit: 15,
  hogs_per_beef:     3,
  lambs_per_beef:    6,
  goats_per_beef:    6,
  kill_weekdays:     [4],
  open_kill_days:    {},
}

/** A capacity_settings row as rules. A blank or bad value means the default. */
export function resolveKillRules(row: Record<string, unknown> | null | undefined): KillRules {
  const r = row ?? {}
  const num = (k: 'weekly_unit_limit' | 'hogs_per_beef' | 'lambs_per_beef' | 'goats_per_beef') => {
    const n = Number(r[k])
    return n > 0 ? n : KILL_RULE_DEFAULTS[k]
  }
  // One list: any animal can come on any open day. The table has a beef and a
  // small-animal column from before; a day in either is open.
  const days = [r.beef_kill_weekdays, r.small_kill_weekdays]
    .flatMap(v => Array.isArray(v) ? v.map(Number) : [])
    .filter(n => Number.isInteger(n) && n >= 0 && n <= 6)
  const open: Record<string, number> = {}
  if (r.open_kill_days && typeof r.open_kill_days === 'object') {
    for (const [d, v] of Object.entries(r.open_kill_days as Record<string, unknown>)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) open[d] = Math.max(0, Number(v) || 0)
    }
  }
  return {
    weekly_unit_limit: num('weekly_unit_limit'),
    hogs_per_beef:     num('hogs_per_beef'),
    lambs_per_beef:    num('lambs_per_beef'),
    goats_per_beef:    num('goats_per_beef'),
    kill_weekdays:     days.length ? [...new Set(days)].sort() : KILL_RULE_DEFAULTS.kill_weekdays,
    open_kill_days:    open,
  }
}

/** Animal units for so many head. The portal says Pork, the shop says Hog. */
export function unitsOf(species: string | null | undefined, head: number | null | undefined, r: KillRules): number {
  const n = Math.max(1, Number(head) || 1)
  switch ((species ?? '').toLowerCase()) {
    case 'hog': case 'pork': return n / r.hogs_per_beef
    case 'lamb':             return n / r.lambs_per_beef
    case 'goat':             return n / r.goats_per_beef
    default:                 return n
  }
}

/** 16.8333 -> "16.8", 15 -> "15" */
export const fmtUnits = (u: number) => String(Math.round(u * 10) / 10)

const EPS = 1e-6
const NOT_COMING = new Set(['NoShow', 'Declined', 'Cancelled'])

export interface UnitBooking {
  id?:          string
  harvest_date: string
  species:      string
  head_count:   number | null
  status?:      string | null
}

/** Units booked in the week (Monday to Sunday) that holds `date`. */
export function weekUnits(bookings: UnitBooking[], date: string, r: KillRules, exceptId?: string): number {
  const mon = mondayOfISO(date), next = addDaysISO(mon, 7)
  let u = 0
  for (const b of bookings) {
    if (b.harvest_date < mon || b.harvest_date >= next) continue
    if (NOT_COMING.has(b.status ?? '') || (exceptId && b.id === exceptId)) continue
    u += unitsOf(b.species, b.head_count, r)
  }
  return u
}

/** The week's limit: the weekly number plus what any opened day adds. */
export function weekLimit(date: string, r: KillRules): number {
  const mon = mondayOfISO(date)
  let n = r.weekly_unit_limit
  for (let i = 0; i < 7; i++) n += r.open_kill_days[addDaysISO(mon, i)] ?? 0
  return n
}

/** A regular kill weekday, or a day he opened. */
export function isKillDay(date: string, r: KillRules): boolean {
  return r.kill_weekdays.includes(dayOfWeekISO(date)) || r.open_kill_days[date] !== undefined
}

/** schedule_blocked_dates: "FULL|note" is a full day, anything else is closed. */
export function isFullMark(reason: string): boolean {
  return reason === 'FULL' || reason.startsWith('FULL|')
}

export interface KillCalendar {
  today:    string
  rules:    KillRules
  bookings: UnitBooking[]
  /** Days marked by hand, date -> reason. */
  marks:    Record<string, string>
}

export type NoRoom = 'past' | 'holiday' | 'marked closed' | 'marked full' | 'not a kill day' | 'over the limit'

export interface DayCheck {
  why:    NoRoom | null    // null = open for this booking
  booked: number           // units in that week without this booking
  limit:  number
  room:   number           // units left before this booking, never below 0
}

/** Can `units` more be booked on `date`? `exceptId` leaves out the booking
 *  being moved or edited. */
export function checkDay(date: string, units: number, c: KillCalendar, exceptId?: string): DayCheck {
  const booked = weekUnits(c.bookings, date, c.rules, exceptId)
  const limit  = weekLimit(date, c.rules)
  const mark   = c.marks[date]
  const why: NoRoom | null =
      date <= c.today                     ? 'past'
    : HOLIDAYS[date]                      ? 'holiday'
    : mark !== undefined                  ? (isFullMark(mark) ? 'marked full' : 'marked closed')
    : !isKillDay(date, c.rules)           ? 'not a kill day'
    : booked + units > limit + EPS        ? 'over the limit'
    : null
  return { why, booked, limit, room: Math.max(0, limit - booked) }
}

/** First open day for `units`, from `from` up to and including `to`. */
export function nextOpenDay(units: number, c: KillCalendar, from: string, to: string, exceptId?: string): string | null {
  for (let d = from; d <= to; d = addDaysISO(d, 1)) {
    if (!checkDay(d, units, c, exceptId).why) return d
  }
  return null
}

/** Units left as head: "1 beef, 3 hogs or 6 lambs". Blank when not even a lamb fits. */
export function roomInHead(units: number, r: KillRules): string {
  const n = (per: number) => Math.floor(units * per + EPS)
  const say = (k: number, one: string, many: string) => k > 0 ? [`${k} ${k === 1 ? one : many}`] : []
  const parts = [
    ...say(n(1), 'beef', 'beef'),
    ...say(n(r.hogs_per_beef), 'hog', 'hogs'),
    ...say(n(r.lambs_per_beef), 'lamb', 'lambs'),
  ]
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}` : parts[0] ?? ''
}
