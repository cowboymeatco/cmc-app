// Shared cut-schedule model: priority scoring, saved-order merging, and the
// carcass→cut-job row builder. Used by BOTH the desktop planner
// (app/processing/CutScheduleTab) and the read-only mobile crew view
// (app/cut-schedule) so the two can never drift apart.
import { HarvestAppointment, HarvestLog, CarcassAssignment } from '@/lib/types'
import { isoDate, daysBetweenISO, addDaysISO, dayOfWeekISO } from '@/lib/dates'
import type { RackGroup, RackContent } from '@/lib/smokeRacks'

export interface PriorityWeights {
  days_hanging:     number
  has_instructions: number
  portion_size:     number
}

// Portion → fraction of one whole carcass (a carcass is "assigned" once its
// portions sum to a whole).
export const FRACTION: Record<string, number> = { Whole: 1, Half: 0.5, Quarter: 0.25 }

/** One cut customer's claim on a carcass — their portion and their own sheet. */
export interface CutCustomer {
  appointment_customer_id: string
  name:                    string
  portion:                 string
  has_instructions:        boolean
  cutting_instruction_id:  string | null
}

// Why a row has no cut sheet. "Waiting" is a customer to chase; "no buyer" is
// an appointment with an empty customer slot, where there is nobody to chase
// until the office puts a name on it. Both used to read as the same red
// "⚠ Missing", which made a booking nobody had filled in look like a customer
// sitting on their homework (Charlie, 2026-08-24: "why are there so many no
// cut sheet found?").
export type SheetState = 'have' | 'waiting' | 'no-buyer'

export interface ScheduleEntry {
  type:                      'carcass'
  key:                       string
  harvest_log_id:            string
  appointment_id:            string   // = harvest_log_id (the saved-schedule key; kept for back-compat)
  source_appointment_id:     string | null  // the REAL harvest appointment id (drives the assign modal)
  appointment_customer_id:   string
  customer_name:             string
  producer:                  string
  species:                   string
  portion:                   string
  harvest_date:              string
  carcass_tag:               string
  hot_carcass_weight_lbs:    number | null
  /** USDA or Custom, straight off the carcass. The cutter has to know before
   *  the first cut — a USDA carcass carries the mark of inspection and can be
   *  sold, a custom one is the owner's own meat and every package off it is
   *  NOT FOR SALE. Blank on older carcasses that predate the Part A field. */
  kill_type:                 'USDA' | 'Custom' | null
  has_instructions:          boolean
  cutting_instruction_id:    string | null
  days_hanging:              number
  priority_score:            number
  rank:                      number
  locked:                    boolean
  entry_notes:               string
  /** Set when the saved plan had this carcass under a day break that has
   *  already gone by and it is still hanging. buildEntries moves it to the
   *  head of today's day; this keeps the day it was meant for, so the planner
   *  can say "still hanging from Sat 10/3" instead of pretending it was
   *  always today's work. */
  carried_from?:             string
  /** Every cut customer on this carcass, one per assigned portion. A whole
   *  animal to one buyer has one; a split has two or more. Empty when nobody
   *  has been assigned yet. `customer_name` and `portion` above are display
   *  summaries of this list. */
  cut_customers:             CutCustomer[]
  /** have / waiting on the customer / no buyer named on the booking at all. */
  sheet_state:               SheetState
  customer_count:            number   // # of cut customers on the appointment (>1 & unassigned = collapsed, see buildEntries)
  assigned:                  boolean  // true = this row is a real carcass→customer assignment (one cut job per portion)
  appt_assigned_carcasses:   number   // # of this appointment's carcasses fully assigned (portions sum to a whole)
  appt_total_carcasses:      number   // # of this appointment's carcasses currently in the cooler
}

// A moveable "day break" divider the crew inserts between carcasses to mark
// where one day of cutting ends and the next begins. Lives in the same ordered
// list as carcasses (one manual_rank sequence) so it keeps its relative spot.
export interface BreakItem {
  type:       'break'
  key:        string
  rank:       number
  break_date: string  // ISO 'YYYY-MM-DD', or '' when not yet chosen
}

// ONE animal of a booking that hasn't been harvested yet. A booking of 6 head
// becomes 6 of these, because a big producer rarely gets cut in a single day
// (Charlie, 2026-08-19: "I don't think I can do Laurie in one day") — the crew
// splits them across cutting days before the animals ever arrive.
//
// Deliberately thin: no tag, no weight, no cut sheet, because none of that
// exists yet. It holds a place in the running order and nothing more, and it
// contributes HEAD COUNT but no weight to its day's subtotal (Charlie: "we do
// not need to apply a weight to the day break, let's just do a head count").
export interface FutureItem {
  type:           'future'
  key:            string
  rank:           number
  appointment_id: string   // harvest_appointments.id — NOT a harvest_log id
  seq:            number   // which animal of the booking, 1..head_count
  source:         string   // producer / booking name
  species:        string
  harvest_date:   string
  head_count:     number   // of the whole booking, for the "2 of 6" label
}

// A smokehouse rack of cured hams or bacons waiting to be smoked and packed
// (Charlie, 2026-12-19: "I want it to look like a beef ... then I can drag and
// drop it"). The row is a SLOT — "a bacon rack goes here" — and which pieces
// fill it is worked out every load by lib/smokeRacks.ts, oldest rack into the
// earliest slot. `content` is null until that has run.
export interface RackItem {
  type:          'rack'
  key:           string
  rank:          number
  group:         RackGroup
  content:       RackContent | null
  /** Its saved day went by with the rack not marked Done. */
  carried_from?: string
}

export type ListItem = ScheduleEntry | BreakItem | FutureItem | RackItem

export const futureKey = (apptId: string, seq: number) => `future_${apptId}_${seq}`

export const DEFAULT_WEIGHTS: PriorityWeights = {
  days_hanging:     5,
  has_instructions: 8,
  portion_size:     3,
}

export const WEIGHT_LABELS: Record<keyof PriorityWeights, string> = {
  days_hanging:     'Days Hanging',
  has_instructions: 'Instructions Ready',
  portion_size:     'Portion Size',
}

export type SavedItem = {
  id?:                     string
  kind?:                   'carcass' | 'break' | 'future' | 'rack'
  schedule_date?:          string
  appointment_id:          string | null
  appointment_customer_id: string | null
  manual_rank:             number
  locked:                  boolean
  notes:                   string
  break_date?:             string | null
  future_appointment_id?:  string | null
  future_seq?:             number | null
  /** 'rack' rows: which kind of rack, its slot number, and — on the one
   *  bookkeeping row per kind — the pieces already marked Done. */
  rack_group?:             'ham' | 'bacon' | null
  rack_seq?:               number | null
  rack_done?:              string[] | null
}

/** Done marks out of a saved plan, whether or not the plan is still live — a
 *  rack marked Done must stay done after the days it was planned on pass. */
export function doneFromSaved(rows: SavedItem[]): Set<string> {
  const out = new Set<string>()
  for (const r of rows) if (r.kind === 'rack' && Array.isArray(r.rack_done)) for (const k of r.rack_done) out.add(k)
  return out
}

// A saved plan stays live through the last day it describes — the day it was
// saved under, or its latest day-break date when the planner laid out days
// ahead. Past that, both views must fall back to fresh priority order instead
// of rendering a stale sequence under old day headings.
export function planIsLive(savedItems: SavedItem[], todayISO: string): boolean {
  if (savedItems.length === 0) return false
  let last = ''
  for (const s of savedItems) {
    if (s.schedule_date && s.schedule_date > last) last = s.schedule_date
    if (s.kind === 'break' && s.break_date && s.break_date > last) last = s.break_date
  }
  return last >= todayISO
}

/** Fingerprint of the saved plan. Every save deletes and re-inserts the rows,
 *  so their ids change on any save from any screen. */
export function planSig(rows: SavedItem[], today: string): string {
  const live = planIsLive(rows, today) ? rows : []
  return live
    .map(r => r.id ?? `${r.kind}|${r.manual_rank}|${r.appointment_id}|${r.future_appointment_id}|${r.future_seq}|${r.break_date}`)
    .sort()
    .join(',')
}

export function calcDaysHanging(harvestDate: string): number {
  return Math.max(0, daysBetweenISO(harvestDate, isoDate()))
}

// ── Projected cut day ──────────────────────────────────────────────────────────
// Before the crew places a carcass on a day (or before the animal is even
// harvested), the calendar still needs SOME cut date to show so "future cuts"
// aren't invisible until someone manually schedules them. These are the median
// days from harvest_date to first pack scan (processing_inputs.pack_date) over
// the trailing year of real activity — Beef hangs far longer than the rest, so
// one shared number would either starve beef or over-hang everything else.
// A projection, not a rule: it never overrides a manually placed cut day.
export const DEFAULT_HANG_DAYS: Record<string, number> = {
  Beef: 16, Hog: 3, Lamb: 2, Goat: 3,
}

export function projectedHangDays(species: string): number {
  return DEFAULT_HANG_DAYS[species] ?? 7
}

export function projectedCutDate(harvestDate: string, species: string): string {
  return addDaysISO(harvestDate, projectedHangDays(species))
}

// ── Hang projection ───────────────────────────────────────────────────────────
// `days_hanging` is what an animal has hung SO FAR. The planner lays days out
// ahead of today, so a carcass parked under Thursday's break will have hung
// longer by the time anyone picks up a knife — that's the number that decides
// whether it's still fit to cut (Charlie, 2026-08-05).

/** Cut day per carcass row: the date on the nearest day break ABOVE it (a break
 * heads the day below it). Rows above the first dated break aren't scheduled to
 * a day and are left out. */
export function cutDateByKey(list: ListItem[]): Map<string, string> {
  const byKey = new Map<string, string>()
  let day = ''
  for (const item of list) {
    if (item.type === 'break') day = item.break_date || ''
    else if (day) byKey.set(item.key, day)
  }
  return byKey
}

/** The next cutting day after `iso`. The plant has never once put a day break
 *  on a Saturday or Sunday (97 breaks on record, Mon–Fri only), so the day
 *  after Friday is Monday. */
export function nextCuttingDayISO(iso: string): string {
  let next = addDaysISO(iso, 1)
  while (dayOfWeekISO(next) === 0 || dayOfWeekISO(next) === 6) next = addDaysISO(next, 1)
  return next
}

/**
 * Fill in the date of any day break that has landed underneath a dated one.
 *
 * Charlie, 2026-08-25: "Do I need to really even need to enter a daybreak? if
 * it goes underneath another date then why not just go sequential to that
 * date?" — a break dropped below Wednesday is Thursday, and making him say so
 * is asking him to retype what the list already shows.
 *
 * Only ever fills a BLANK date, and only when something dated sits above it: a
 * date already on a break was put there on purpose and is never moved, and a
 * break above every dated one has nothing to be sequential to, so it keeps
 * waiting rather than inventing a cutting day. Dates already spoken for are
 * skipped, because one break per day is the rule the planner enforces anyway.
 */
export function autoDateBreaks(list: ListItem[]): ListItem[] {
  const taken = new Set(
    list.filter((e): e is BreakItem => e.type === 'break' && !!e.break_date).map(e => e.break_date))
  let above = ''
  return list.map(e => {
    if (e.type !== 'break') return e
    if (e.break_date) { above = e.break_date; return e }
    if (!above) return e
    let d = nextCuttingDayISO(above)
    while (taken.has(d)) d = nextCuttingDayISO(d)
    taken.add(d)
    above = d
    return { ...e, break_date: d }
  })
}

/**
 * Move a dated day break, together with every row under it down to the next
 * break, to where its date falls among the other dated breaks.
 *
 * Charlie, 2026-09-28: "I made this first slot into saturday. Is there a way to
 * move that into place?" — redating a break only changed its label, so the
 * Saturday day sat above Tuesday, and dragging moves one row at a time, leaving
 * its carcasses behind. The day moves as a block, so nothing changes day.
 */
export function moveDayIntoDateOrder(list: ListItem[], key: string): ListItem[] {
  const start = list.findIndex(e => e.key === key)
  if (start === -1) return list
  const brk = list[start]
  if (brk.type !== 'break' || !brk.break_date) return list
  let end = start + 1
  while (end < list.length && list[end].type !== 'break') end++
  const block = list.slice(start, end)
  const rest = [...list.slice(0, start), ...list.slice(end)]
  let at = rest.findIndex(e => e.type === 'break' && !!e.break_date && e.break_date > brk.break_date)
  if (at === -1) at = rest.length
  return [...rest.slice(0, at), ...block, ...rest.slice(at)]
}

/**
 * Roll whatever is still hanging under a day that has already passed forward
 * to the head of today's day.
 *
 * Charlie, 2026-10-06: "Why isn't Cathy Morris on today?" — her beef sat under
 * the Saturday 10/3 break in a plan saved 10/2, Saturday went by with the
 * carcass still on the rail, and on Tuesday the planner still showed her under
 * a stale 10/3 heading while "today" looked empty. The crew view already folds
 * past days into "up first"; the planner now agrees with it, and the row says
 * which day it was carried over from.
 *
 * Past-dated breaks are dropped (an empty stale heading is just noise). What
 * was under them goes under the first break dated today or later. When the
 * plan has no such day, the spot the first stale break held becomes a break
 * dated today, so the carried rows still head a real day rather than falling
 * back into the unscheduled pile. 'future' placeholders under a past day ride
 * along — a booking that is still ahead can't have been cut.
 */
export function carryForwardPastDays(list: ListItem[], today: string): ListItem[] {
  if (!list.some(e => e.type === 'break' && !!e.break_date && e.break_date < today)) return list
  const kept: ListItem[] = []
  const carried: ListItem[] = []
  let inPast = false
  let day = ''
  let firstStaleAt = -1
  for (const e of list) {
    if (e.type === 'break') {
      day    = e.break_date
      inPast = !!day && day < today
      if (inPast) { if (firstStaleAt === -1) firstStaleAt = kept.length; continue }
      kept.push(e)
      continue
    }
    if (!inPast) { kept.push(e); continue }
    // A rack whose day went by without a Done is still in the cooler too.
    carried.push(e.type === 'carcass' || e.type === 'rack' ? { ...e, carried_from: day } : e)
  }
  if (carried.length === 0) return kept.map((e, i) => ({ ...e, rank: i + 1 }))
  let at = kept.findIndex(e => e.type === 'break' && !!e.break_date && e.break_date >= today)
  if (at === -1) {
    const brk: BreakItem = { type: 'break', key: 'break_carried_today', rank: 0, break_date: today }
    kept.splice(firstStaleAt, 0, brk)
    at = firstStaleAt
  }
  const out = [...kept.slice(0, at + 1), ...carried, ...kept.slice(at + 1)]
  return out.map((e, i) => ({ ...e, rank: i + 1 }))
}

/** Days hung by the scheduled cut day. Never below what it has hung already —
 * a break dated in the past doesn't un-hang an animal. */
export function hangAtCut(harvestDate: string, cutDate: string | undefined, daysHanging: number): number {
  if (!cutDate) return daysHanging
  return Math.max(daysHanging, daysBetweenISO(harvestDate, cutDate))
}

/** Green under a week, amber to nine days, red at ten. One definition, so the
 * planner and the crew view can't disagree on when a carcass is hanging long. */
export function hangColor(days: number): string {
  return days >= 10 ? '#EF4444' : days >= 6 ? '#F59E0B' : '#4CAF50'
}

export function calcScore(
  entry: Pick<ScheduleEntry, 'days_hanging' | 'has_instructions' | 'portion'>,
  w: PriorityWeights
): number {
  let score = 0
  score += Math.min(entry.days_hanging, 14) * w.days_hanging
  if (!entry.has_instructions) score -= w.has_instructions * 10
  const portionScore = entry.portion === 'Whole' ? 3 : entry.portion === 'Half' ? 2 : 1
  score += portionScore * w.portion_size
  return score
}

// Canonical species palette — every page imports these so Beef is the same
// color on the cut schedule, capacity, and harvest schedule alike.
export const SPECIES_CLR: Record<string, string> = {
  Beef: '#E8883A', Hog: '#E879A0', Lamb: '#60A5FA', Goat: '#A78BFA',
}
export const SPECIES_EMOJI: Record<string, string> = {
  Beef: '🐄', Hog: '🐷', Lamb: '🐑', Goat: '🐐',
}

export function speciesColor(s: string): string {
  return SPECIES_CLR[s] ?? '#C9A882'
}

export function speciesIcon(s: string): string {
  return SPECIES_EMOJI[s] ?? '🏷'
}

/**
 * The species a carcass input's description opens with. /api/processing/inputs
 * writes exactly two shapes — "Hog Carcass — Tag 03 (Producer)" and
 * "Hog — Tag 03 L Half (Producer)" — so the species is the first word.
 *
 * The scanner had no species to hand and painted a cow on everything, which
 * put a 🐄 on hog sessions (Charlie, 2026-08-09). Returns '' for anything not
 * in the palette, and speciesIcon() falls back to the neutral tag rather than
 * guessing an animal.
 */
export function speciesFromDescription(desc: string | null | undefined): string {
  const first = (desc ?? '').trim().split(/\s+/)[0] ?? ''
  return Object.prototype.hasOwnProperty.call(SPECIES_EMOJI, first) ? first : ''
}

// A split animal shows as 2+ rows that share harvest_log_id but is ONE
// physical carcass — head counts and hanging weight must count it once.
// These are the only two places that rule lives.
export function uniqueCarcasses(entries: ScheduleEntry[]): ScheduleEntry[] {
  return Array.from(new Map(entries.map(e => [e.harvest_log_id, e])).values())
}

export function carcassTotals(entries: ScheduleEntry[]): { head: number; lbs: number } {
  const uniq = uniqueCarcasses(entries)
  return {
    head: uniq.length,
    lbs:  uniq.reduce((s, e) => s + (e.hot_carcass_weight_lbs ?? 0), 0),
  }
}

/**
 * How much of a carcass its assigned portions add up to. Two halves make a
 * Whole; a single assigned half stays a Half, because the rest of that animal
 * is still looking for a buyer and the badge must not imply otherwise.
 */
export function assignedPortion(cutCustomers: CutCustomer[]): string {
  const sum = cutCustomers.reduce((s, c) => s + (FRACTION[c.portion] ?? 0), 0)
  if (sum >= 0.999) return 'Whole'
  if (sum >= 0.499) return 'Half'
  if (sum >= 0.249) return 'Quarter'
  return cutCustomers[0]?.portion ?? 'Whole'
}

export function portionBadge(p: string): { label: string; color: string } {
  switch (p) {
    case 'Whole':   return { label: 'Whole', color: '#EF4444' }
    case 'Half':    return { label: '½',     color: '#F97316' }
    case 'Quarter': return { label: '¼',     color: '#F59E0B' }
    default:        return { label: p,       color: '#C9A882' }
  }
}

// ── Fetch everything the schedule needs ───────────────────────────────────────
// One pipeline for both the desktop planner and the crew view, so the two can
// never drift on WHAT they load, only on how they render it. The assignments
// and appointments calls chain off the harvest response (fetching only the
// rows the cooler carcasses reference — both tables grow forever, and the
// crew view re-fetches every time a phone wakes) while the other fetches run,
// so nothing is serialized behind unrelated requests. Throws on a malformed
// core response so callers show an error state instead of a falsely empty
// cooler.
// A booked animal that hasn't been harvested yet — no carcass, no tag, no
// weight, just what the appointment itself carries. Shown in the planner's
// rail so the crew can see it coming; never draggable onto a cut day, because
// there's no real carcass yet to schedule. It disappears from here (and the
// real thing appears in the No Cut Day rail above) the moment Harvest logs it
// in and its status moves off 'Booked' — the "exchange" happens for free,
// nothing to reconcile (Charlie, 2026-08-19).
export interface FutureBooking {
  id:           string   // harvest_appointments.id
  source:       string
  species:      string
  head_count:   number
  harvest_date: string
}

/** A day the plant is killing — head booked on it, broken out by species. */
export interface HarvestDay {
  date:    string
  head:    number
  species: Map<string, number>
}

/** One session an animal was scanned (or hand-linked) into. */
export interface CarcassLink {
  customer_name: string | null
  pack_date:     string | null
  /** The scanner session's business day (Mountain Time). Always set by the
   *  scanner; pack_date can be blank. */
  session_date:  string | null
  side:          'L' | 'R' | null
  manual:        boolean
}

/** The day an animal was actually cut, as best the records can say: its
 *  earliest scan into a packing session. The harvest log never records when a
 *  status changed, so the scan is the only event-shaped evidence there is —
 *  the same rule the cooler performance report uses. Null when it was never
 *  scanned in. */
export function scannedCutDay(links: CarcassLink[] | undefined): string | null {
  let best: string | null = null
  for (const l of links ?? []) {
    const d = l.session_date ?? l.pack_date
    if (d && (!best || d < best)) best = d
  }
  return best
}

export interface ScheduleData {
  logs:            HarvestLog[]
  apptMap:         Map<string, HarvestAppointment>
  instrIds:        Set<string>
  /** `${appointment_id}|${customer_id}` → sheet id, for sheets whose back-link
   *  into the appointment's customer list was never written. */
  instrByBuyer:    Map<string, string>
  saved:           SavedItem[]   // already filtered to the live plan (planIsLive)
  assignments:     CarcassAssignment[]
  futureBookings:  FutureBooking[]
  harvestDays:     HarvestDay[]
  /** harvest_log_id → the packing sessions this animal has been scanned into.
   *  Absent (or empty) means nobody ever scanned it in, which is why it is
   *  still hanging on the schedule. */
  carcassLinks:    Map<string, CarcassLink[]>
  /** Smokehouse rack pieces already marked Done (lib/smokeRacks.ts). */
  rackDone:        Set<string>
}

// How far out the Upcoming Bookings rail looks by default. The crew picks the
// window in the planner; this is only the starting point (Charlie, 2026-08-19:
// "we will start with 30 but I want to be 13 weeks out if I can").
//
// NOTE this bounds only what the RAIL OFFERS to drag. Every booking is loaded
// and turned into placeholders regardless, because a head already dropped on a
// cutting day has to keep existing no matter how the window is set — filtering
// it out of the model would erase that placement on the next save.
export const FUTURE_WINDOW_DEFAULT_DAYS = 30
export const FUTURE_WINDOW_CHOICES: { label: string; days: number }[] = [
  { label: '30d',  days: 30 },
  { label: '8wk',  days: 56 },
  { label: '13wk', days: 91 },
]

export async function loadScheduleData(todayISO: string): Promise<ScheduleData> {
  const [harvest, instrData, savedData, futureApptData, killDayData] = await Promise.all([
    fetch('/api/harvest?status=chilling').then(r => r.json()).then(async data => {
      if (!Array.isArray(data)) throw new Error('unexpected /api/harvest response')
      const logs    = data as HarvestLog[]
      const logIds  = logs.map(l => l.id)
      const apptIds = Array.from(new Set(logs.map(l => l.appointment_id).filter(Boolean)))
      const [assignData, apptData, inputData] = await Promise.all([
        logIds.length
          ? fetch(`/api/carcass-assignments?harvest_log_ids=${logIds.join(',')}`)
              .then(r => r.json()).catch(() => [])
          : [],
        apptIds.length
          ? fetch(`/api/appointments?ids=${apptIds.join(',')}`).then(r => r.json())
          : [],
        // Which of these animals has actually reached a packing session. A miss
        // here must not take the schedule down with it — the planner works fine
        // without the badge.
        logIds.length
          ? fetch(`/api/processing/inputs?harvest_log_ids=${logIds.join(',')}`)
              .then(r => r.json()).catch(() => [])
          : [],
      ])
      if (!Array.isArray(apptData)) throw new Error('unexpected /api/appointments response')
      // A kill-only booking (Charlie, 2026-10-01: "Something we don't intend
      // on processing") still puts a carcass on the rail, but it is nobody's
      // cut job — it leaves whole. Off the schedule rather than sitting in
      // the pile as a row with no sheet and no buyer to chase.
      const killOnly = new Set((apptData as HarvestAppointment[]).filter(a => a.kill_only).map(a => a.id))
      return {
        logs: logs.filter(l => !l.appointment_id || !killOnly.has(l.appointment_id)),
        assignments:  Array.isArray(assignData) ? assignData as CarcassAssignment[] : [],
        appointments: apptData as HarvestAppointment[],
        carcassLinks: buildCarcassLinks(Array.isArray(inputData) ? inputData : []),
      }
    }),
    fetch('/api/cutting-instructions?ids_only=1').then(r => r.json()),
    fetch('/api/cut-schedule?latest=1').then(r => r.json()).catch(() => []),
    fetch('/api/appointments?status=Booked').then(r => r.json()).catch(() => []),
    fetch(`/api/appointments?from=${todayISO}`).then(r => r.json()).catch(() => []),
  ])
  if (!Array.isArray(instrData)) {
    throw new Error('unexpected API response')
  }

  // A sheet knows which booking and which buyer it was written for. The
  // appointment is supposed to hold the matching back-link, but a slot can end
  // up without one — and then a sheet that plainly exists reads as missing.
  // Indexed here so buildEntries can find it either way round.
  // Only an UNAMBIGUOUS answer is used. A buyer taking two animals off one
  // booking has two sheets under the same key, and picking either would open
  // the wrong one — those keep waiting on a real link rather than a guess.
  interface InstrRow { id: string; customer_id: string | null; appointment_id: string | null }
  const instrRows = instrData as InstrRow[]
  const buyerHits = new Map<string, string[]>()
  for (const r of instrRows) {
    if (!r.appointment_id || !r.customer_id) continue
    const k = `${r.appointment_id}|${r.customer_id}`
    buyerHits.set(k, [...(buyerHits.get(k) ?? []), r.id])
  }
  const instrByBuyer = new Map<string, string>()
  for (const [k, ids] of buyerHits) if (ids.length === 1) instrByBuyer.set(k, ids[0])
  const savedAll = Array.isArray(savedData) ? (savedData as SavedItem[]) : []

  // Everything still ahead of us, unwindowed — see FUTURE_WINDOW_DEFAULT_DAYS.
  const futureBookings: FutureBooking[] = (Array.isArray(futureApptData) ? futureApptData as HarvestAppointment[] : [])
    .filter(a => a.harvest_date >= todayISO && !a.kill_only)
    .map(a => ({
      id:           a.id,
      source:       a.source ?? '',
      species:      a.species,
      head_count:   a.head_count ?? 1,
      harvest_date: a.harvest_date,
    }))

  // Kill days, from every appointment on the books from today on — not just the
  // ones still Booked. An animal already on the rail took the same day off the
  // saw as one that arrives tomorrow, so filtering by status would drop the kill
  // day the crew is standing in.
  const killDays = new Map<string, HarvestDay>()
  for (const a of (Array.isArray(killDayData) ? killDayData as HarvestAppointment[] : [])) {
    if (!a.harvest_date || a.harvest_date < todayISO) continue
    let d = killDays.get(a.harvest_date)
    if (!d) { d = { date: a.harvest_date, head: 0, species: new Map() }; killDays.set(a.harvest_date, d) }
    const head = a.head_count ?? 1
    d.head += head
    d.species.set(a.species, (d.species.get(a.species) ?? 0) + head)
  }

  return {
    logs:        harvest.logs,
    assignments: harvest.assignments,
    apptMap:     new Map(harvest.appointments.map(a => [a.id, a])),
    instrIds:    new Set<string>(instrRows.map(i => i.id)),
    instrByBuyer,
    saved:       planIsLive(savedAll, todayISO) ? savedAll : [],
    futureBookings,
    harvestDays: [...killDays.values()].sort((a, b) => a.date.localeCompare(b.date)),
    carcassLinks: harvest.carcassLinks,
    rackDone:    doneFromSaved(savedAll),
  }
}

/** Group carcass inputs by the animal they point at. The side comes off the
 *  identifier's -L/-R suffix, which is the only place it is recorded. */
export function buildCarcassLinks(rows: unknown[]): Map<string, CarcassLink[]> {
  const out = new Map<string, CarcassLink[]>()
  for (const r of rows as Array<{
    linked_harvest_id: string | null; customer_name: string | null
    pack_date: string | null; session_date: string | null
    box_identifier: string | null; notes: string | null
  }>) {
    if (!r?.linked_harvest_id) continue
    const m = (r.box_identifier ?? '').match(/-([LR])$/i)
    const list = out.get(r.linked_harvest_id) ?? []
    list.push({
      customer_name: r.customer_name,
      pack_date:     r.pack_date,
      session_date:  r.session_date ?? null,
      side:          m ? (m[1].toUpperCase() as 'L' | 'R') : null,
      manual:        /not scanned/i.test(r.notes ?? ''),
    })
    out.set(r.linked_harvest_id, list)
  }
  return out
}

// ── Build ranked list from cooler inventory ───────────────────────────────────
/** A buyer slot that actually names somebody. Blank slots are placeholders. */
function namedBuyer(name: string | null | undefined): boolean {
  return !!(name && name.trim() && name.trim().toLowerCase() !== 'unknown')
}

export function buildEntries(
  harvestLogs:    HarvestLog[],
  apptMap:        Map<string, HarvestAppointment>,
  instructionIds: Set<string>,
  savedItems:     SavedItem[],
  assignments:    CarcassAssignment[],
  w:              PriorityWeights,
  futureBookings: FutureBooking[] = [],
  instrByBuyer:   Map<string, string> = new Map()
): ListItem[] {
  /** The sheet written for this buyer on this booking, back-link or not. */
  const sheetFor = (apptId: string | null | undefined, customerId: string | null | undefined) =>
    (apptId && customerId) ? (instrByBuyer.get(`${apptId}|${customerId}`) ?? null) : null

  const raw: Omit<ScheduleEntry, 'type' | 'priority_score' | 'rank'>[] = []

  // Saved rows keyed the same way entry keys are built, so the per-row lookups
  // below are O(1) instead of scanning savedItems per carcass.
  const savedByKey = new Map(
    savedItems
      .filter(s => s.kind !== 'break')
      .map(s => [`${s.appointment_id}__${s.appointment_customer_id}`, s])
  )

  // Group assignments by the carcass they belong to.
  const assignByLog = new Map<string, CarcassAssignment[]>()
  for (const a of assignments) {
    const bucket = assignByLog.get(a.harvest_log_id)
    if (bucket) bucket.push(a); else assignByLog.set(a.harvest_log_id, [a])
  }

  // Buyers already placed on SOME carcass. A producer's animals can be assigned
  // across their bookings, so an unassigned carcass must not go on claiming a
  // customer who has been moved to the animal next door.
  const placedCustomers = new Set(assignments.map(a => a.appointment_customer_id))

  // Per-appointment progress: how many of its cooler carcasses are FULLY
  // assigned (portions sum to a whole) out of the total in the cooler.
  const fillByLog = new Map<string, number>()
  for (const a of assignments) {
    fillByLog.set(a.harvest_log_id, (fillByLog.get(a.harvest_log_id) ?? 0) + (FRACTION[a.portion] ?? 0))
  }
  const apptStats = new Map<string, { total: number; assigned: number }>()
  for (const log of harvestLogs) {
    const apptId = log.appointment_id ?? ''
    const s = apptStats.get(apptId) ?? { total: 0, assigned: 0 }
    s.total++
    if ((fillByLog.get(log.id) ?? 0) >= 0.999) s.assigned++
    apptStats.set(apptId, s)
  }

  for (const log of harvestLogs) {
    const appt      = log.appointment_id ? apptMap.get(log.appointment_id) : undefined
    const customers = appt?.customers ?? []
    const daysHanging = calcDaysHanging(log.harvest_date)
    const logAssigns  = assignByLog.get(log.id) ?? []

    if (logAssigns.length > 0) {
      // ── This carcass is assigned to one or more cut customers.
      //
      // ONE ROW PER CARCASS, listing every customer on it. A split animal is
      // one thing hanging on the rail that happens to carry two cut sheets;
      // showing it as two rows made a day's card count run ahead of its head
      // count and read as a miscount (Charlie, 2026-08-09 — "one row per
      // carcass with both names is better"). The cut sheets don't disappear,
      // they move into cut_customers and render on the single row.
      //
      // Sorted by name so the key below is stable across loads.
      const cutCustomers: CutCustomer[] = logAssigns
        .map(asg => {
          const cust    = customers.find(c => c.id === asg.appointment_customer_id)
          const instrId =
            cust?.linked_cutting_instruction_id
            || asg.linked_cutting_instruction_id
            // Back-link never written — ask the sheets who they were written for.
            || sheetFor(appt?.id ?? log.appointment_id, cust?.customer_id)
            || null
          return {
            appointment_customer_id: asg.appointment_customer_id,
            name:                    cust?.customer_name || asg.customer_name || 'Unknown',
            portion:                 asg.portion || cust?.portion || 'Whole',
            has_instructions:        !!(instrId && instructionIds.has(instrId)),
            cutting_instruction_id:  instrId,
          }
        })
        .sort((a, b) => a.name.localeCompare(b.name))

      // The saved plan may still hold a row PER PORTION from before this
      // collapse. Match on any of them and take the earliest slot, so a split
      // carcass keeps the place the planner gave it instead of losing its day
      // and reappearing above the first break as unscheduled.
      const saved = cutCustomers
        .map(cc => savedByKey.get(`${log.id}__${cc.appointment_customer_id}`))
        .filter((s): s is SavedItem => !!s)
        .sort((a, b) => a.manual_rank - b.manual_rank)[0]

      raw.push({
        key:                     `${log.id}__${cutCustomers[0].appointment_customer_id}`,
        harvest_log_id:          log.id,
        appointment_id:          log.id,
        source_appointment_id:   appt?.id ?? log.appointment_id ?? null,
        appointment_customer_id: cutCustomers[0].appointment_customer_id,
        customer_name:           cutCustomers.map(c => c.name).join(' + '),
        producer:                log.producer ?? '',
        species:                 log.species,
        // What of the animal is actually spoken for — two halves make a whole,
        // but a lone assigned half must not claim the carcass is fully placed.
        portion:                 assignedPortion(cutCustomers),
        harvest_date:            log.harvest_date,
        carcass_tag:             log.carcass_tag,
        hot_carcass_weight_lbs:  log.hot_carcass_weight_lbs,
        kill_type:               log.kill_type ?? null,
        // Every sheet has to be in before the row is clear — one missing sheet
        // still stops the carcass, so the flag follows the weakest portion.
        has_instructions:        cutCustomers.every(c => c.has_instructions),
        cutting_instruction_id:  cutCustomers.length === 1 ? cutCustomers[0].cutting_instruction_id : null,
        sheet_state:             cutCustomers.every(c => c.has_instructions)
                                   ? 'have'
                                   : cutCustomers.some(c => !c.has_instructions && !namedBuyer(c.name))
                                     ? 'no-buyer'
                                     : 'waiting',
        days_hanging:            daysHanging,
        locked:                  saved?.locked ?? false,
        entry_notes:             saved?.notes  ?? '',
        cut_customers:           cutCustomers,
        customer_count:          customers.length,
        assigned:                true,
        appt_assigned_carcasses: apptStats.get(log.appointment_id ?? '')?.assigned ?? 0,
        appt_total_carcasses:    apptStats.get(log.appointment_id ?? '')?.total ?? 0,
      })
      continue
    }

    // INTERIM (2026-06-26): ONE row per carcass, so the head count stays true.
    // This loop used to emit one row per customer on the appointment, so an
    // appointment with N carcasses and M customers produced N×M rows — a
    // cross-join — because the data records WHO the buyers are but not WHICH
    // carcass is whose. We collapse to the carcass and tie it to the producer.
    // This is now the FALLBACK for carcasses with no assignments yet; once the
    // crew assigns them (Assign button → modal), the branch above takes over.
    const lone   = customers.length === 1 ? customers[0] : null
    const single = lone && !placedCustomers.has(lone.id) ? lone : null
    const custId = single ? single.id : 'standalone'
    const open = customers.filter(c => !placedCustomers.has(c.id))
    // A slot's own link first, then the sheets themselves — one written for this
    // buyer on this booking counts even if nothing wrote the link back.
    const apptKey  = appt?.id ?? log.appointment_id
    const sheetOf  = (c: { linked_cutting_instruction_id?: string | null; customer_id?: string | null }) =>
      (c.linked_cutting_instruction_id && instructionIds.has(c.linked_cutting_instruction_id))
        ? c.linked_cutting_instruction_id
        : sheetFor(apptKey, c.customer_id)
    const singleSheet     = single ? sheetOf(single) : null
    const hasInstructions = single ? !!singleSheet : open.some(c => !!sheetOf(c))
    const saved = savedByKey.get(`${log.id}__${custId}`)
    raw.push({
      key:                     `${log.id}__${custId}`,
      harvest_log_id:          log.id,
      appointment_id:          log.id,
      source_appointment_id:   appt?.id ?? log.appointment_id ?? null,
      appointment_customer_id: custId,
      customer_name:           single ? single.customer_name : (log.producer || appt?.source || 'Unknown'),
      producer:                log.producer ?? '',
      species:                 log.species,
      portion:                 single ? single.portion : 'Whole',
      harvest_date:            log.harvest_date,
      carcass_tag:             log.carcass_tag,
      hot_carcass_weight_lbs:  log.hot_carcass_weight_lbs,
      kill_type:               log.kill_type ?? null,
      has_instructions:        hasInstructions,
      cutting_instruction_id:  singleSheet || single?.linked_cutting_instruction_id || null,
      // Nobody has been written down as buying this animal yet, so there is no
      // sheet to be waiting on — the booking needs a name before anything else.
      sheet_state:             hasInstructions
                                 ? 'have'
                                 : (open.length === 0 || !open.some(c => namedBuyer(c.customer_name)))
                                   ? 'no-buyer'
                                   : 'waiting',
      days_hanging:            daysHanging,
      locked:                  saved?.locked ?? false,
      entry_notes:             saved?.notes  ?? '',
      // Nobody assigned yet — the buyers are known but not which carcass is
      // whose, so there is no per-portion truth to list.
      cut_customers:           [],
      customer_count:          customers.length,
      assigned:                false,
      appt_assigned_carcasses: apptStats.get(log.appointment_id ?? '')?.assigned ?? 0,
      appt_total_carcasses:    apptStats.get(log.appointment_id ?? '')?.total ?? 0,
    })
  }

  const scored: ScheduleEntry[] = raw.map(e => ({
    type: 'carcass' as const,
    ...e,
    priority_score: calcScore(e, w),
    rank: 0,
  }))

  // Saved manual ranks for carcasses (keyed by appointment + customer).
  const savedRank = new Map(
    Array.from(savedByKey, ([key, s]) => [key, s.manual_rank] as const)
  )

  // Day-break dividers come straight from saved rows (they aren't re-derived
  // from inventory). Each carries its own saved rank so it slots back in place.
  const breakWraps = savedItems
    .filter(s => s.kind === 'break')
    .map(s => ({
      item:  { type: 'break' as const, key: `break_${s.id ?? s.manual_rank}`, rank: 0, break_date: s.break_date ?? '' } as ListItem,
      saved: s.manual_rank,
      score: 0,
    }))

  const carcassWraps = scored.map(e => ({
    item:  e as ListItem,
    saved: savedRank.get(e.key),
    score: e.priority_score,
  }))

  // One placeholder per head of every upcoming booking. Rebuilt from the
  // bookings each load, NOT from saved rows — a booking that gets cancelled,
  // harvested, or re-counted must stop producing placeholders on its own. The
  // saved row only supplies where a placeholder was dragged to.
  const savedFuture = new Map(
    savedItems
      .filter(s => s.kind === 'future' && s.future_appointment_id && s.future_seq != null)
      .map(s => [futureKey(s.future_appointment_id as string, s.future_seq as number), s.manual_rank])
  )
  const futureWraps: { item: ListItem; saved: number | undefined; score: number }[] = []
  for (const fb of futureBookings) {
    for (let seq = 1; seq <= Math.max(1, fb.head_count); seq++) {
      const key = futureKey(fb.id, seq)
      futureWraps.push({
        item: {
          type: 'future', key, rank: 0,
          appointment_id: fb.id, seq,
          source:         fb.source,
          species:        fb.species,
          harvest_date:   fb.harvest_date,
          head_count:     Math.max(1, fb.head_count),
        },
        saved: savedFuture.get(key),
        // Below every real carcass in the unplaced pile: meat in the cooler is
        // the more urgent thing to look at, and these have no score to earn a
        // place among them.
        score: Number.NEGATIVE_INFINITY,
      })
    }
  }

  // Smokehouse rack slots that were given a day. Their contents are filled in
  // afterwards (lib/smokeRacks.ts applyRacks), which also adds slots for racks
  // nobody has placed yet.
  const rackWraps = savedItems
    .filter(s => s.kind === 'rack' && !s.rack_done && (s.rack_group === 'ham' || s.rack_group === 'bacon'))
    .map(s => ({
      item:  { type: 'rack' as const, key: `rack_${s.rack_group}_${s.rack_seq ?? s.manual_rank}`, rank: 0, group: s.rack_group as RackGroup, content: null } as ListItem,
      saved: s.manual_rank as number | undefined,
      score: Number.NEGATIVE_INFINITY,
    }))

  const combined = [...carcassWraps, ...breakWraps, ...futureWraps, ...rackWraps]
  const useSaved = savedItems.length > 0

  // A carcass the saved plan has never seen — hung since the last save — sorts
  // ABOVE the first day break, not below the last one. Sorting it to the bottom
  // parked it under the final break, where it read as scheduled for that day
  // when in truth nobody had picked a day for it (Charlie, 2026-08-05). Above
  // every break it has no day, which is the honest answer and the one the
  // planner's No Cut Day tally counts. Unplaced carcasses order by score
  // among themselves.
  combined.sort((a, b) => {
    if (useSaved) {
      const ra = a.saved ?? -1
      const rb = b.saved ?? -1
      if (ra !== rb) return ra - rb
    }
    return b.score - a.score
  })

  return carryForwardPastDays(combined.map((c, i) => ({ ...c.item, rank: i + 1 })), isoDate())
}

// ── The plan as the crew reads it: cut into cutting days ─────────────────────
// Shared by the phone view (app/cut-schedule) and the paper print-off
// (app/cut-schedule/print), so the sheet in a cutter's pocket and the screen
// on his phone can never disagree about which day a carcass is on.

export interface CrewSection {
  key:     string
  /** Break date heading this day; null = the leading pile, "up first". */
  date:    string | null
  entries: ScheduleEntry[]
  /** Kill days that fall between the previous cutting day and this one. Not
   *  work — the reason there's no work on those dates (Charlie, 2026-08-24). */
  harvest: HarvestDay[]
  /** Head killed on this cutting day itself, when there's a harvest booked too. */
  alsoKilling: number | null
  /** Smokehouse racks to smoke and pack on this day. */
  racks:   RackItem[]
}

/**
 * Split the ordered plan into day sections: a break heads the day below it,
 * carcasses before the first break are simply "up first".
 *
 * Carcasses with no dated day break above them have no cut day yet — that's
 * the planner's pile to sort out, and the crew must not see it as work
 * (Charlie, 2026-08-05). The one exception is a plan with no dated break
 * anywhere: then nothing is scheduled, the list falls back to plain priority
 * order, and hiding would leave the crew staring at an empty cooler.
 *
 * Days already behind us fold into the leading section — anything still
 * hanging from a past day is overdue and cuts first.
 *
 * 'future' placeholders are planning intent for animals that aren't in the
 * building yet — never work the crew can pick up — and are left out.
 */
export function buildCrewSections(list: ListItem[], harvestDays: HarvestDay[], today: string): CrewSection[] {
  const rawSecs: CrewSection[] = []
  let current: CrewSection = { key: 'first', date: null, entries: [], harvest: [], alsoKilling: null, racks: [] }
  for (const item of list) {
    if (item.type === 'break') {
      rawSecs.push(current)
      current = { key: item.key, date: item.break_date || null, entries: [], harvest: [], alsoKilling: null, racks: [] }
    } else if (item.type === 'carcass') {
      current.entries.push(item)
    } else if (item.type === 'rack' && item.content) {
      current.racks.push(item)
    }
  }
  rawSecs.push(current)

  const anyDated = rawSecs.some(s => s.date !== null)

  const lead: CrewSection = { key: 'first', date: null, entries: [], harvest: [], alsoKilling: null, racks: [] }
  const rest: CrewSection[] = []
  for (const sec of rawSecs) {
    if (anyDated && sec.date === null) continue
    if (sec.key === 'first' || (sec.date && sec.date < today)) { lead.entries.push(...sec.entries); lead.racks.push(...sec.racks) }
    else rest.push(sec)
  }
  const secs = [lead, ...rest].filter(s => s.entries.length > 0 || s.racks.length > 0)

  // Hang each kill day above the next cutting day after it, so a jump from
  // Wednesday to the following Tuesday says why instead of just looking like
  // a week off. Only within the span the plan covers — a kill day past the
  // last cutting day isn't explaining a gap the crew can see.
  const dated   = secs.filter(s => s.date !== null)
  const planEnd = dated.length ? dated[dated.length - 1].date! : ''
  for (const hd of harvestDays) {
    if (!planEnd || hd.date > planEnd || hd.date < today) continue
    const host = dated.find(s => s.date! >= hd.date)
    if (!host) continue
    if (host.date === hd.date) host.alsoKilling = hd.head
    else host.harvest.push(hd)
  }
  return secs
}

/** How many of a day's carcasses are USDA and how many are custom. Deduped by
 *  carcass, since a split animal shows as one row per cut sheet. */
export function killMix(entries: ScheduleEntry[]): { type: 'USDA' | 'Custom'; head: number }[] {
  const seen = new Set<string>()
  let usda = 0, custom = 0
  for (const e of entries) {
    if (seen.has(e.harvest_log_id)) continue
    seen.add(e.harvest_log_id)
    if (e.kill_type === 'USDA') usda++
    else if (e.kill_type === 'Custom') custom++
  }
  return [
    ...(usda   ? [{ type: 'USDA'   as const, head: usda }] : []),
    ...(custom ? [{ type: 'Custom' as const, head: custom }] : []),
  ]
}

// ── Weight-based days ─────────────────────────────────────────────────────────
// Charlie, 2026-10-11 (/processing): "Optimize the day break or maybe graduate
// into a calendar view?" — and, asked what a full day should mean: pounds per
// day, with the animals not yet harvested weighed by "our average carcass
// sizes (taking in all our past data)" rather than a head count. These helpers
// give the week view and the auto-fill one shared idea of how heavy a day is.

/** Trailing average hot carcass weight per species, off /api/cut-schedule/averages. */
export type CarcassAverages = Record<string, { avg: number; n: number }>

// Used only when the history has too little of a species to average: a new
// species, or a bad fetch. Rounded off the all-time harvest_log means.
export const FALLBACK_AVG_LBS: Record<string, number> = { Beef: 725, Hog: 190, Lamb: 75, Goat: 50 }

export function avgLbsFor(species: string, averages: CarcassAverages): number {
  const a = averages[species]
  if (a && a.n >= 10 && a.avg > 0) return a.avg
  return FALLBACK_AVG_LBS[species] ?? 0
}

/** The pounds a row brings to its day: the hanging weight when the carcass is
 *  on the rail and weighed, otherwise the species average, flagged `estimated`. */
export function rowLbs(item: ListItem, averages: CarcassAverages): { lbs: number; estimated: boolean } {
  if (item.type === 'carcass') {
    if (item.hot_carcass_weight_lbs != null && item.hot_carcass_weight_lbs > 0) return { lbs: item.hot_carcass_weight_lbs, estimated: false }
    return { lbs: avgLbsFor(item.species, averages), estimated: true }
  }
  if (item.type === 'future') return { lbs: avgLbsFor(item.species, averages), estimated: true }
  if (item.type === 'rack') return { lbs: item.content?.lbs ?? 0, estimated: true }
  return { lbs: 0, estimated: false }
}

export interface DayLoad {
  date:       string
  breakKey:   string
  head:       number   // carcasses (deduped) + placeholders
  lbs:        number   // weighed + estimated
  estLbs:     number   // the estimated part of `lbs`
  estHead:    number   // rows carrying an estimate
}

/** Head and pounds under every dated day break. A split carcass counts once. */
export function dayLoads(list: ListItem[], averages: CarcassAverages): Map<string, DayLoad> {
  const out = new Map<string, DayLoad>()
  let cur: DayLoad | null = null
  let seen = new Set<string>()
  for (const e of list) {
    if (e.type === 'break') {
      cur = e.break_date ? { date: e.break_date, breakKey: e.key, head: 0, lbs: 0, estLbs: 0, estHead: 0 } : null
      if (cur) out.set(cur.date, cur)
      seen = new Set()
      continue
    }
    if (!cur) continue
    if (e.type === 'carcass') {
      if (seen.has(e.harvest_log_id)) continue
      seen.add(e.harvest_log_id)
    }
    const { lbs, estimated } = rowLbs(e, averages)
    // A rack is pounds of work on the day but not an animal.
    if (e.type !== 'rack') cur.head += 1
    cur.lbs  += lbs
    if (estimated) { cur.estLbs += lbs; if (e.type !== 'rack') cur.estHead += 1 }
  }
  return out
}

/** Monday..Sunday of the week holding `iso`. */
export function weekDatesISO(mondayISO: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDaysISO(mondayISO, i))
}

/**
 * Put one row (and, for a split carcass, its sibling rows) at the end of the
 * day dated `date`, creating that day's break in date order when the plan has
 * none. The week view's "drop on a column" and the auto-fill both go through
 * here, so a day created by either lands in the same place.
 */
export function moveItemToDay(list: ListItem[], key: string, date: string): ListItem[] {
  const item = list.find(e => e.key === key)
  if (!item || item.type === 'break' || !date) return list
  const group = item.type === 'carcass'
    ? list.filter(e => e.type === 'carcass' && e.harvest_log_id === item.harvest_log_id)
    : [item]
  const groupKeys = new Set(group.map(g => g.key))
  let rest = list.filter(e => !groupKeys.has(e.key))

  let at = rest.findIndex(e => e.type === 'break' && e.break_date === date)
  if (at === -1) {
    // No such day yet: a new break goes after the last day dated before it
    // (and that day's rows), or above the first dated break when none is earlier.
    const brk: BreakItem = { type: 'break', key: `break_${date}_${Math.random().toString(36).slice(2, 8)}`, rank: 0, break_date: date }
    let insertAt = rest.findIndex(e => e.type === 'break' && !!e.break_date && e.break_date > date)
    if (insertAt === -1) insertAt = rest.length
    rest = [...rest.slice(0, insertAt), brk, ...rest.slice(insertAt)]
    at = insertAt
  }
  // End of this day's block = just before the next break.
  let end = at + 1
  while (end < rest.length && rest[end].type !== 'break') end++
  const out = [...rest.slice(0, end), ...group, ...rest.slice(end)]
  return out.map((e, i) => ({ ...e, rank: i + 1 }))
}

export interface LayoutOptions {
  today:      string
  lbsPerDay:  number
  averages:   CarcassAverages
  /** Kill days: no cutting there unless the plan already has a break on the date. */
  killDays:   Set<string>
  /** How far ahead to look for room, in calendar days. */
  horizonDays?: number
}

export interface LayoutResult {
  list:     ListItem[]
  placed:   number   // rows given a day
  daysMade: string[] // breaks created
  leftover: number   // rows that found no room inside the horizon
}

/**
 * Lay the undated pile out into days by weight.
 *
 * Only rows with no cutting day move; anything already under a dated break
 * stays exactly where it was put (Charlie, 2026-10-18: "only carcasses with
 * no day yet"). Carcasses on the rail go first, in priority order, then the
 * not-yet-harvested placeholders by kill date — one of those can't be cut
 * before its animal is on the rail, so it waits for the first cutting day
 * after its harvest date.
 *
 * Each row goes into the earliest cutting day with room for its pounds; a
 * day with nothing on it takes a row regardless, so one carcass heavier than
 * a whole day still lands somewhere instead of nowhere. Weekends are skipped,
 * and so are kill days the plan isn't already cutting on.
 */
export function layoutByWeight(list: ListItem[], opts: LayoutOptions): LayoutResult {
  const horizon = opts.horizonDays ?? 60
  const dates   = cutDateByKey(list)
  const carcassRows = list.filter((e): e is ScheduleEntry => e.type === 'carcass' && !dates.get(e.key))
  const futureRows  = list.filter((e): e is FutureItem  => e.type === 'future'  && !dates.get(e.key))

  // One pass per physical carcass; its sibling rows ride along in moveItemToDay.
  const seen = new Set<string>()
  const carcassHeads = carcassRows
    .filter(e => { if (seen.has(e.harvest_log_id)) return false; seen.add(e.harvest_log_id); return true })
    .sort((a, b) => b.priority_score - a.priority_score)
  const futureHeads = [...futureRows].sort((a, b) => a.harvest_date.localeCompare(b.harvest_date) || a.seq - b.seq)

  const start = (() => {
    let d = opts.today
    while (dayOfWeekISO(d) === 0 || dayOfWeekISO(d) === 6) d = addDaysISO(d, 1)
    return d
  })()
  const last = addDaysISO(start, horizon)

  let out = list
  let loads = dayLoads(out, opts.averages)
  const existing = new Set(loads.keys())
  const cuttable = (d: string) => {
    const dow = dayOfWeekISO(d)
    if (dow === 0 || dow === 6) return false
    if (opts.killDays.has(d) && !existing.has(d)) return false
    return true
  }

  let placed = 0, leftover = 0
  const daysMade: string[] = []
  const place = (item: ListItem, notBefore: string) => {
    const { lbs } = rowLbs(item, opts.averages)
    let d = notBefore > start ? notBefore : start
    while (d <= last) {
      if (cuttable(d)) {
        const load = loads.get(d)
        const used = load?.lbs ?? 0
        if (used === 0 || used + lbs <= opts.lbsPerDay) {
          if (!load) daysMade.push(d)
          out = moveItemToDay(out, item.key, d)
          loads = dayLoads(out, opts.averages)
          placed++
          return
        }
      }
      d = addDaysISO(d, 1)
    }
    leftover++
  }

  for (const c of carcassHeads) place(c, start)
  for (const f of futureHeads)  place(f, addDaysISO(f.harvest_date, 1))
  return { list: out, placed, daysMade, leftover }
}
