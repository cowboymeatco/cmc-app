// Timekeeping rules for the payroll mockup (/timekeeping).
//
// Breaks — company policy, not Montana law. Montana follows the federal
// standard: no meal or rest breaks are required for adult employees. What the
// law DOES say is how breaks we choose to give must be paid (FLSA, 29 CFR
// 785.18–.19):
//   • Short rest breaks (5–20 min) are hours worked — always paid.
//   • A meal period is unpaid only if it's 30+ min and the employee is fully
//     relieved of duty. A shorter or interrupted lunch is paid time.
//
// PTO — Montana treats earned vacation as wages: no use-it-or-lose-it, and the
// balance is paid out at separation. A cap on how much can build up is legal.

import { addDaysISO } from '@/lib/dates'

// ── Breaks ──────────────────────────────────────────────────────────────────

export const BREAK_RULES = {
  firstPaidBreakAt:  4,   // hours worked → 15-min paid break
  lunchAt:           6,   // hours worked → 30-min unpaid lunch
  secondPaidBreakAt: 8,   // hours worked → another 15-min paid break
  paidBreakMinutes:  15,
  lunchMinutes:      30,
}

/** The most paid break time any day earns: two 15s. */
export const MAX_PAID_BREAK_MINUTES = 2 * BREAK_RULES.paidBreakMinutes

export interface Entitlement { paidBreaks: number; lunch: boolean }

/** Breaks owed for a shift of `workedHours` (paid time; unpaid lunch excluded). */
export function breakEntitlement(workedHours: number): Entitlement {
  return {
    paidBreaks: (workedHours >= BREAK_RULES.firstPaidBreakAt ? 1 : 0)
              + (workedHours >= BREAK_RULES.secondPaidBreakAt ? 1 : 0),
    lunch: workedHours >= BREAK_RULES.lunchAt,
  }
}

export interface BreakPunch { start: string; end: string | null } // HH:MM

export interface Shift {
  id:          string
  empId:       string
  date:        string        // YYYY-MM-DD, shop clock
  clockIn:     string        // HH:MM
  clockOut:    string | null // null while still on the clock
  lunchStart:  string | null
  lunchEnd:    string | null
  breaks:      BreakPunch[]  // paid 15s, punched out and back in
}

export function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

/**
 * Minutes from clock-in to a time on the same shift. A time earlier on the
 * clock face than the clock-in is the next morning — the night sanitation
 * shift clocks in at 22:00 and out at 06:30, and that's 8.5 hours, not −15.5.
 * Every time inside a shift (lunch, breaks, "now") is measured this way, so a
 * shift is at most 24 hours and always counts on the day it started.
 */
export function sinceIn(clockIn: string, hhmm: string): number {
  const d = toMin(hhmm) - toMin(clockIn)
  return d < 0 ? d + 24 * 60 : d
}

/** Minutes between two times on one shift, in shift order. */
export function between(clockIn: string, from: string, to: string): number {
  return sinceIn(clockIn, to) - sinceIn(clockIn, from)
}

/** Did this shift clock out on the morning after it clocked in? */
export function overnight(s: Pick<Shift, 'clockIn' | 'clockOut'>): boolean {
  return !!s.clockOut && toMin(s.clockOut) < toMin(s.clockIn)
}

/**
 * A punched shift that nobody closed: open from before yesterday, or from
 * yesterday and already 24 hours past its clock-in. Open shifts from today, or
 * from last night and still inside 24 hours, are simply still on the clock.
 */
export function neverClosed(s: Pick<Shift, 'date' | 'clockIn' | 'clockOut'>, today: string, nowHHMM: string): boolean {
  if (s.clockOut) return false
  if (s.date === today) return false
  return s.date !== addDaysISO(today, -1) || toMin(nowHHMM) >= toMin(s.clockIn)
}

/** Longest shift a clock-out at the kiosk will save without asking whether they forgot to clock out. */
export const MAX_SHIFT_HOURS = 16

/** Minutes from a shift's clock-in to now on the shop clock, across days. */
export function minutesSinceClockIn(s: Pick<Shift, 'date' | 'clockIn'>, today: string, nowHHMM: string): number {
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${s.date}T00:00:00Z`)) / 86_400_000)
  return days * 24 * 60 + toMin(nowHHMM) - toMin(s.clockIn)
}

/**
 * Why a set of punches can't be a shift, or null when they can. Shared by the
 * manager's correction form and its route so both say the same thing. Times
 * are HH:MM; a time earlier than the clock-in is the next morning, so the
 * only clock-out we refuse is one equal to the clock-in.
 */
export function shiftTimesProblem(b: {
  clockIn: string; clockOut?: string | null; lunchStart?: string | null; lunchEnd?: string | null
  breaks?: { start: string; end: string | null }[]
}): string | null {
  const span = b.clockOut ? sinceIn(b.clockIn, b.clockOut) : 24 * 60
  if (b.clockOut && span === 0) return 'Clock-out can\'t be the same minute as clock-in. (An out time before the in time means the next morning.)'
  const inside = (t: string) => sinceIn(b.clockIn, t) <= span
  if (b.clockOut && !!b.lunchStart !== !!b.lunchEnd) return 'Lunch needs both a start and an end.'
  if (b.lunchStart && !inside(b.lunchStart)) return 'Lunch starts after the clock-out.'
  if (b.lunchEnd && !inside(b.lunchEnd)) return 'Lunch ends after the clock-out.'
  if (b.lunchStart && b.lunchEnd && between(b.clockIn, b.lunchStart, b.lunchEnd) < 0) return 'Lunch ends before it starts.'
  for (const x of b.breaks ?? []) {
    if (!inside(x.start) || (x.end && !inside(x.end))) return 'A break falls after the clock-out.'
    if (x.end && between(b.clockIn, x.start, x.end) < 0) return 'A break ends before it starts.'
  }
  return null
}

export function fmtHours(h: number): string {
  const sign = h < 0 ? '-' : ''
  const m = Math.round(Math.abs(h) * 60)
  return `${sign}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`
}

export interface ShiftCalc {
  spanHours:          number  // clock-in to clock-out
  lunchMinutes:       number  // lunch taken
  lunchUnpaid:        boolean // false when a short lunch had to be paid
  breakMinutes:       number  // all break time punched
  paidBreakMinutes:   number  // up to 15 per break earned
  uptoMinutes:        number  // UPTO: break time past the day's paid allowance
  unpaidMinutes:      number  // everything off the clock: unpaid lunch + UPTO
  workedHours:        number  // paid hours
  owed:               Entitlement
  flags:              string[]
}

/**
 * Breaks are punched, and settled once, at the end of the day. Paid break
 * time is a daily total: 15 min per break earned (30 on an 8+ hour day),
 * taken however the employee likes — one 30 is fine. Anything past it is
 * UPTO (unpaid time off): a 10-hour shift with 37 min of breaks pays 30 and
 * logs 7 min UPTO. Lunch is separate and already unpaid, so it isn't UPTO.
 *
 * FLSA allows not paying an over-long break only if the employee was told,
 * clearly and in advance, how long breaks are and that extensions are unpaid
 * and against the rules. That notice belongs in the handbook and the kiosk.
 *
 * `nowHHMM` stands in for any punch still open (clock-out, lunch, break).
 */
export function calcShift(s: Shift, nowHHMM?: string): ShiftCalc {
  const now = nowHHMM ?? s.clockIn
  const out = s.clockOut ?? now
  const spanMin = sinceIn(s.clockIn, out)
  const flags: string[] = []

  let lunchMin = 0
  let lunchUnpaid = false
  if (s.lunchStart) {
    const end = s.lunchEnd ?? (s.clockOut ? null : now)
    if (end == null) flags.push('Lunch started but never ended.')
    else {
      lunchMin = Math.max(0, between(s.clockIn, s.lunchStart, end))
      // A lunch still in progress is off the clock; the 30-min test applies once it ends.
      lunchUnpaid = !s.lunchEnd || lunchMin >= BREAK_RULES.lunchMinutes
      if (!lunchUnpaid) flags.push(`Lunch was only ${lunchMin} min — under 30 min it can't be unpaid, so it's counted as paid time.`)
    }
  }

  const breakMin = s.breaks.reduce((t, b) => {
    const end = b.end ?? (s.clockOut ? b.start : now)
    return t + Math.max(0, between(s.clockIn, b.start, end))
  }, 0)
  if (s.clockOut && s.breaks.some(b => !b.end)) flags.push('A break was started but never ended.')

  // Working time, not counting any break or unpaid lunch.
  const working = spanMin - breakMin - (lunchUnpaid ? lunchMin : 0)
  // Earned breaks depend on paid hours, which depend on paid break time.
  // Start from "all break time paid" and step down if that overstates it.
  let owed = breakEntitlement((working + breakMin) / 60)
  let paidBreak = Math.min(breakMin, owed.paidBreaks * BREAK_RULES.paidBreakMinutes)
  const settled = breakEntitlement((working + paidBreak) / 60)
  if (settled.paidBreaks < owed.paidBreaks) {
    owed = settled
    paidBreak = Math.min(breakMin, owed.paidBreaks * BREAK_RULES.paidBreakMinutes)
  }
  owed = { ...owed, lunch: breakEntitlement((working + paidBreak) / 60).lunch }
  // Breaks settle at clock-out. Until then, measure against the most a day
  // can earn, so a 30 taken early isn't shown as UPTO before it's been earned.
  if (!s.clockOut) paidBreak = Math.min(breakMin, MAX_PAID_BREAK_MINUTES)

  const upto = breakMin - paidBreak
  const worked = (working + paidBreak) / 60

  if (upto > 0 && s.clockOut) flags.push(`Breaks ${breakMin} min — ${upto} min over the ${paidBreak} paid → UPTO.`)
  if (s.clockOut) {
    if (owed.lunch && !(lunchUnpaid && lunchMin > 0)) flags.push('Worked 6+ hours with no 30-min lunch.')
    const allowance = owed.paidBreaks * BREAK_RULES.paidBreakMinutes
    if (breakMin < allowance) flags.push(`Took ${breakMin} of ${allowance} paid break minutes.`)
  }

  return {
    spanHours: spanMin / 60,
    lunchMinutes: lunchMin,
    lunchUnpaid,
    breakMinutes: breakMin,
    paidBreakMinutes: paidBreak,
    uptoMinutes: upto,
    unpaidMinutes: (lunchUnpaid ? lunchMin : 0) + upto,
    workedHours: worked,
    owed,
    flags,
  }
}

/** Montana and federal: over 40 hours in the workweek is time-and-a-half. */
export function splitOvertime(weekHours: number) {
  return { regular: Math.min(40, weekHours), overtime: Math.max(0, weekHours - 40) }
}

// ── PTO ─────────────────────────────────────────────────────────────────────

export const PTO_RULES = {
  fullTimeHours:  2080, // the yardstick: 2080 hours worked = one year's rate
  baseAnnual:     40,   // hours of PTO per 2080 worked, first year
  stepPerYear:    10,   // added at every work anniversary → +50 every 5 years (Charlie, 10/7)
  maxAnnual:      null as number | null, // optional ceiling on the annual rate
  maxBalance:     null as number | null, // optional accrual cap (legal in MT)
}

/** Whole years of service completed on `onISO`. */
export function yearsOfService(hireISO: string, onISO: string): number {
  const [hy, hm, hd] = hireISO.split('-').map(Number)
  const [y, m, d] = onISO.split('-').map(Number)
  let years = y - hy
  if (m < hm || (m === hm && d < hd)) years--
  return Math.max(0, years)
}

/** PTO hours earned per 2080 worked, at a given service length. */
export function annualPtoRate(years: number): number {
  const rate = PTO_RULES.baseAnnual + PTO_RULES.stepPerYear * years
  return PTO_RULES.maxAnnual == null ? rate : Math.min(rate, PTO_RULES.maxAnnual)
}

/** PTO earned per hour worked, at a given service length. */
export function accrualPerHour(years: number): number {
  return annualPtoRate(years) / PTO_RULES.fullTimeHours
}

/** Next anniversary on or after `onISO`, as YYYY-MM-DD. */
export function nextAnniversary(hireISO: string, onISO: string): string {
  const [, hm, hd] = hireISO.split('-')
  const year = Number(onISO.slice(0, 4))
  const thisYear = `${year}-${hm}-${hd}`
  return thisYear > onISO ? thisYear : `${year + 1}-${hm}-${hd}`
}

export interface WeekHours { weekStart: string; hours: number }

/** PTO earned over a run of weeks, each at the rate in effect that week. */
export function ptoEarned(hireISO: string, weeks: WeekHours[]): number {
  return weeks.reduce((sum, w) => sum + w.hours * accrualPerHour(yearsOfService(hireISO, w.weekStart)), 0)
}

// ── Day breakdown ───────────────────────────────────────────────────────────

export interface Segment {
  start:   string                    // HH:MM
  end:     string                    // HH:MM ("now" for a punch still open)
  open:    boolean
  kind:    'work' | 'break' | 'lunch'
  pay:     'Pd' | 'Upd' | 'UPTO'
  minutes: number
}

/**
 * The shift as a line-by-line timeline — work, breaks and lunch in order,
 * each marked paid, unpaid or UPTO — so the employee can see exactly where
 * every minute went. Paid break minutes are spent in order: the first
 * breaks of the day use up the allowance, and whatever runs past it is UPTO.
 */
export function shiftSegments(s: Shift, nowHHMM?: string): Segment[] {
  const now = nowHHMM ?? s.clockIn
  const c = calcShift(s, now)
  const end = s.clockOut ?? now

  const offs: { start: string; end: string; open: boolean; kind: 'break' | 'lunch' }[] = [
    ...s.breaks.map(b => ({ start: b.start, end: b.end ?? (s.clockOut ? b.start : now), open: !b.end, kind: 'break' as const })),
    ...(s.lunchStart ? [{ start: s.lunchStart, end: s.lunchEnd ?? (s.clockOut ? s.lunchStart : now), open: !s.lunchEnd, kind: 'lunch' as const }] : []),
  ].sort((a, b) => sinceIn(s.clockIn, a.start) - sinceIn(s.clockIn, b.start))

  const segs: Segment[] = []
  const push = (start: string, stop: string, kind: Segment['kind'], pay: Segment['pay'], open = false) => {
    const minutes = between(s.clockIn, start, stop)
    if (minutes > 0 || open) segs.push({ start, end: stop, open, kind, pay, minutes: Math.max(0, minutes) })
  }
  // Minutes on the clock face → HH:MM, wrapping past midnight.
  const hhmm = (m: number) => { const w = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(w / 60)).padStart(2, '0')}:${String(w % 60).padStart(2, '0')}` }

  let cursor = s.clockIn
  let breakPaidLeft = c.paidBreakMinutes
  for (const o of offs) {
    push(cursor, o.start, 'work', 'Pd')
    if (o.kind === 'lunch') push(o.start, o.end, 'lunch', c.lunchUnpaid ? 'Upd' : 'Pd', o.open)
    else {
      const dur = between(s.clockIn, o.start, o.end)
      const paid = Math.min(dur, breakPaidLeft)
      breakPaidLeft -= paid
      const split = hhmm(toMin(o.start) + paid)
      if (paid > 0) push(o.start, split, 'break', 'Pd', o.open && paid === dur)
      if (dur - paid > 0 || (o.open && paid < dur)) push(split, o.end, 'break', 'UPTO', o.open)
      if (dur === 0 && o.open) push(o.start, o.end, 'break', 'Pd', true)
    }
    cursor = o.end
  }
  // Out on lunch or break right now: that open punch is the last line.
  if (!offs.some(o => o.open && !s.clockOut)) push(cursor, end, 'work', 'Pd', !s.clockOut)
  return segs
}

/** "6:15a", "4:30p" — the way the crew reads a clock. */
export function fmt12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')}${h < 12 ? 'a' : 'p'}`
}
