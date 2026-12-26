// Projected kill date per booking (Charlie, 2026-12-18: "1b 2a 3a", then "On 2
// we need to go to biggest constraint so could be freezer could be smokehouse").
//
// Pure model, no database. lib/killDateLoad.ts gathers the inputs; this file
// walks every booking in queue order and gives it the first kill day where all
// five checks pass:
//   1. kill floor   head already on that kill day + this booking <= the day's cap
//   2. cooler rail  beef-equivalents hanging each day until its cut day <= rail cap
//   3. cutting      a cut day between min and max hang with HCW lb left under the crew pace
//   4. freezer      boxes packed that week <= what can leave the freezer that week
//                   (truck runs x 40 x 12 + local load-out racks; CMC's own stock
//                   goes to the retail freezer instead)
//   5. value-add    smoked/cured lb from the carcass fit the packaging pace within
//                   N days of the cut (Charlie: "Packaging would hold us up the most")
// The check that failed on the booked day is the booking's "held by". Because
// bookings are placed in queue order against capacity left by the ones ahead,
// a new booking can never push an earlier one: a date only moves when the line
// ahead of it (or the capacity) moves.
//
// No cut card, no kill date (3a) is a DISPLAY rule: the booking still holds its
// place and its capacity ("Keep the slot", Charlie 2026-12-18), the projection
// is just not shown to the producer until every share has a card. Staff see it.
import { addDaysISO, daysBetweenISO, dayOfWeekISO } from '@/lib/dates'

export type Check = 'kill floor' | 'cooler rail' | 'cutting crew' | 'freezer' | 'value-add packaging'
export const CHECKS: Check[] = ['kill floor', 'cooler rail', 'cutting crew', 'freezer', 'value-add packaging']

export interface KillDateSettings {
  cooler_capacity_eq:      number                 // beef-equivalents the rail holds
  hogs_per_beef:           number
  lambs_per_beef:          number
  goats_per_beef:          number
  beef_head_per_kill_day:  number
  small_head_per_kill_day: number
  beef_kill_weekdays:      number[]               // 0=Sun..6=Sat
  small_kill_weekdays:     number[]
  cut_weekdays:            number[]
  hang_days:               Record<string, [number, number]>  // species -> [min, max]
  cut_hcw_lbs_per_week:    number | null          // null = measured from box scans
  packed_to_hcw:           number                 // packed lb / hanging lb
  avg_box_lbs:             number
  truck_runs_per_week:     number
  boxes_per_pallet:        number
  pallets_per_truck:       number
  loadout_racks:           number
  boxes_per_rack:          number
  local_turns_per_week:    number
  retail_racks:            number
  va_pack_lbs_per_week:    number | null          // null = measured from box scans
  va_share:                number                 // value-add lb as a share of packed lb
  va_max_days:             number                 // value-add must be packed within N days of the cut
}

// Defaults from the Dec 18 plan (kill-date/plan.md). Every one can be changed
// on /capacity once the settings columns exist.
export const KILL_DATE_DEFAULTS: KillDateSettings = {
  cooler_capacity_eq:      70,
  hogs_per_beef:           3,
  lambs_per_beef:          6,
  goats_per_beef:          6,
  beef_head_per_kill_day:  19,
  small_head_per_kill_day: 40,
  beef_kill_weekdays:      [4],        // Thursday
  small_kill_weekdays:     [4],        // any animal on a Thursday (Charlie, 2026-12-26)
  cut_weekdays:            [2, 3, 5],  // Tue, Wed, Fri
  hang_days:               { Beef: [14, 28], Hog: [3, 14], Lamb: [3, 14], Goat: [3, 14] },
  cut_hcw_lbs_per_week:    null,
  packed_to_hcw:           0.54,
  avg_box_lbs:             30,
  truck_runs_per_week:     1,
  boxes_per_pallet:        40,
  pallets_per_truck:       12,
  loadout_racks:           20,
  boxes_per_rack:          7,
  local_turns_per_week:    1,
  retail_racks:            13,
  va_pack_lbs_per_week:    null,
  va_share:                0.07,
  va_max_days:             14,
}

export interface Measured {
  cut_hcw_lbs_per_week: number   // from the last 4 weeks of closed boxes
  va_pack_lbs_per_week: number   // smoked/cured lb packed, last 4 weeks
  va_backlog_lbs:       number   // open smokehouse jobs, raw lb in
  avg_hcw:              Record<string, number>
}

export interface RailCarcass {
  species:      string
  harvest_date: string
  hcw:          number | null
  kill_only:    boolean
  own:          boolean
}

export interface BookingIn {
  id:         string
  label:      string           // producer / booking name, for the staff list
  requested:  string           // the day the desk booked
  species:    string
  head:       number
  kill_only:  boolean
  own:        boolean          // CMC's own animals -> retail freezer
  card_in:    boolean
  rush:       boolean
  created_at: string
}

export interface BookingOut {
  id:          string
  label:       string
  species:     string
  head:        number
  requested:   string
  projected:   string | null   // null = no kill day fits inside the horizon
  cut_date:    string | null   // first projected cut day
  held_by:     Check | 'over capacity' | 'too far out' | null
  reasons:     Check[]         // every check that failed on the booked day
  slip_days:   number | null
  card_in:     boolean
  oversize:    boolean         // more head than one kill day holds; floor check skipped
}

export interface WeekLoad {
  monday:      string
  cut_hcw:     number
  cut_cap:     number
  boxes:       number
  box_cap:     number
  va_lbs:      number
  va_cap:      number
  rail_peak:   number
  rail_cap:    number
  tightest:    Check
}

export interface Projection {
  today:    string
  settings: KillDateSettings
  measured: Measured
  bookings: BookingOut[]
  weeks:    WeekLoad[]
}

const HORIZON = 450   // days modelled ahead (bookings run into next fall)
const SEARCH  = 180   // how far past the booked day a booking may slide

export function resolveSettings(row: Record<string, unknown> | null | undefined): KillDateSettings {
  const s: KillDateSettings = { ...KILL_DATE_DEFAULTS, hang_days: { ...KILL_DATE_DEFAULTS.hang_days } }
  if (!row) return s
  const num = (k: keyof KillDateSettings) => {
    const v = row[k as string]
    if (v === null || v === undefined || v === '') return
    const n = Number(v)
    if (Number.isFinite(n)) (s as unknown as Record<string, unknown>)[k] = n
  }
  const days = (k: keyof KillDateSettings) => {
    const v = row[k as string]
    if (Array.isArray(v) && v.length && v.every(x => Number.isInteger(Number(x)) && Number(x) >= 0 && Number(x) <= 6)) {
      (s as unknown as Record<string, unknown>)[k] = v.map(Number)
    }
  }
  for (const k of ['cooler_capacity_eq', 'hogs_per_beef', 'lambs_per_beef', 'goats_per_beef',
    'beef_head_per_kill_day', 'small_head_per_kill_day', 'cut_hcw_lbs_per_week', 'packed_to_hcw',
    'avg_box_lbs', 'truck_runs_per_week', 'boxes_per_pallet', 'pallets_per_truck', 'loadout_racks',
    'boxes_per_rack', 'local_turns_per_week', 'retail_racks', 'va_pack_lbs_per_week', 'va_share',
    'va_max_days'] as (keyof KillDateSettings)[]) num(k)
  for (const k of ['beef_kill_weekdays', 'small_kill_weekdays', 'cut_weekdays'] as (keyof KillDateSettings)[]) days(k)
  const hang = row.hang_days
  if (hang && typeof hang === 'object') {
    for (const [sp, v] of Object.entries(hang as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length === 2 && v.every(x => Number.isFinite(Number(x)))) {
        const [lo, hi] = v.map(Number)
        if (lo >= 0 && hi >= lo) s.hang_days[sp] = [lo, hi]
      }
    }
  }
  return s
}

export function beefEq(species: string, s: KillDateSettings): number {
  switch (species) {
    case 'Beef': return 1
    case 'Hog':  return 1 / (s.hogs_per_beef || 3)
    case 'Lamb': return 1 / (s.lambs_per_beef || 6)
    case 'Goat': return 1 / (s.goats_per_beef || 6)
    default:     return 1
  }
}

const isBeef = (species: string) => species === 'Beef'
const hangFor = (species: string, s: KillDateSettings): [number, number] =>
  s.hang_days[species] ?? (isBeef(species) ? [14, 28] : [3, 14])

/** Run the whole queue. Deterministic: same inputs, same dates. */
export function projectKillDates(input: {
  today:    string
  settings: KillDateSettings
  measured: Measured
  rail:     RailCarcass[]
  bookings: BookingIn[]
  blocked:  Set<string>      // days closed to kills (schedule_blocked_dates, not the FULL ones)
}): Projection {
  const { today, settings: s, measured: m, blocked } = input
  const iso = (d: number) => addDaysISO(today, d)
  const dow = (d: number) => dayOfWeekISO(iso(d))
  const mondayShift = (dayOfWeekISO(today) + 6) % 7
  const week = (d: number) => Math.floor((d + mondayShift) / 7)
  const WEEKS = week(HORIZON - 1) + 1

  // ── Capacities ──────────────────────────────────────────────────────────────
  // A week with no box scans (or a 0 typed in) would make every date
  // impossible; fall back to the Dec 18 measured pace instead.
  const cutWeek  = (s.cut_hcw_lbs_per_week ?? m.cut_hcw_lbs_per_week) || 12000
  const cutDays  = Math.max(1, s.cut_weekdays.length)
  // Closed days on the booking calendar stop a kill, not the cutting crew
  // (Dec 18 is closed for bookings and the crew is cutting).
  const cutCap   = (d: number) => s.cut_weekdays.includes(dow(d)) ? cutWeek / cutDays : 0
  const boxCap   = s.truck_runs_per_week * s.boxes_per_pallet * s.pallets_per_truck
                 + s.loadout_racks * s.boxes_per_rack * s.local_turns_per_week
  const retailCap = s.retail_racks * s.boxes_per_rack * s.local_turns_per_week
  const vaCapSet = s.va_pack_lbs_per_week ?? m.va_pack_lbs_per_week
  const vaOn     = vaCapSet > 0          // no pace known: skip the value-add check
  const vaCap    = vaOn ? vaCapSet : Number.POSITIVE_INFINITY
  const avgHcw   = (sp: string) => m.avg_hcw[sp] ?? ({ Beef: 760, Hog: 190, Lamb: 73, Goat: 50 } as Record<string, number>)[sp] ?? 200

  // ── Load state ──────────────────────────────────────────────────────────────
  const cutLbs  = new Array<number>(HORIZON).fill(0)
  const railEq  = new Array<number>(HORIZON).fill(0)
  const killBeef = new Array<number>(HORIZON).fill(0)
  const killSmall = new Array<number>(HORIZON).fill(0)
  const boxesW  = new Array<number>(WEEKS).fill(0)
  const retailW = new Array<number>(WEEKS).fill(0)
  const vaW     = new Array<number>(WEEKS).fill(0)

  // Open smokehouse work packs first, at the packaging pace.
  let backlog = vaOn ? m.va_backlog_lbs : 0
  for (let w = 0; w < WEEKS && backlog > 0; w++) {
    const take = Math.min(backlog, vaCap)
    vaW[w] += take
    backlog -= take
  }

  const packed = (hcw: number) => hcw * s.packed_to_hcw

  /** Where the value-add from a cut on day c can be packed: the first week
   *  between the cut and cut + va_max_days with room. */
  const vaWeekFor = (c: number, lbs: number, tent: Map<number, number>): number | null => {
    if (lbs <= 0) return week(c)
    const last = Math.min(HORIZON - 1, c + s.va_max_days)
    for (let w = week(c); w <= week(last); w++) {
      if (vaW[w] + (tent.get(w) ?? 0) + lbs <= vaCap + 1e-6) return w
    }
    return null
  }

  // ── Carcasses already hanging ───────────────────────────────────────────────
  // Oldest first. They are already on the rail, so no max-hang check: they get
  // the first cut day with room on or after their minimum hang.
  const rail = [...input.rail].sort((a, b) => a.harvest_date.localeCompare(b.harvest_date))
  for (const r of rail) {
    const eq  = beefEq(r.species, s)
    const kd  = daysBetweenISO(today, r.harvest_date)
    if (r.kill_only) {
      const leave = Math.min(HORIZON, Math.max(1, kd + 7))
      for (let d = 0; d < leave; d++) railEq[d] += eq
      continue
    }
    const hcw = r.hcw && r.hcw > 0 ? r.hcw : avgHcw(r.species)
    const [minHang] = hangFor(r.species, s)
    let c = Math.max(0, kd + minHang)
    while (c < HORIZON && cutLbs[c] + hcw > cutCap(c) + 1e-6 && !(cutCap(c) > 0 && cutLbs[c] === 0)) c++
    if (c >= HORIZON) c = HORIZON - 1
    cutLbs[c] += hcw
    for (let d = 0; d < c; d++) railEq[d] += eq
    const p = packed(hcw)
    if (r.own) retailW[week(c)] += p / s.avg_box_lbs
    else       boxesW[week(c)]  += p / s.avg_box_lbs
    const tent = new Map<number, number>()
    const vw = vaWeekFor(c, p * s.va_share, tent)
    vaW[vw ?? week(c)] += p * s.va_share
  }

  // ── Bookings, in queue order ────────────────────────────────────────────────
  const queue = [...input.bookings].sort((a, b) =>
    a.requested.localeCompare(b.requested) ||
    Number(b.rush) - Number(a.rush) ||
    a.created_at.localeCompare(b.created_at))

  const out: BookingOut[] = []
  for (const b of queue) {
    const beef   = isBeef(b.species)
    const killWd = beef ? s.beef_kill_weekdays : s.small_kill_weekdays
    const floorCap = beef ? s.beef_head_per_kill_day : s.small_head_per_kill_day
    const oversize = b.head > floorCap
    const eq     = beefEq(b.species, s)
    const hcw    = avgHcw(b.species)
    const [minHang, maxHang] = hangFor(b.species, s)
    const p      = packed(hcw)
    const va     = b.kill_only ? 0 : p * s.va_share
    const boxes  = b.kill_only ? 0 : p / s.avg_box_lbs

    const start = Math.max(0, daysBetweenISO(today, b.requested))
    // Candidate kill days: the booked day itself (unless it's closed), then the
    // configured kill weekdays after it.
    const candidates: number[] = []
    for (let d = start; d < Math.min(HORIZON - maxHang - 1, start + SEARCH); d++) {
      if (blocked.has(iso(d))) continue
      if (d === start || killWd.includes(dow(d))) candidates.push(d)
    }

    let placed: { k: number; cuts: number[]; vaWeeks: number[] } | null = null
    let firstReasons: Check[] = []
    const reasonCount = new Map<Check, number>()
    for (const k of candidates) {
      const reasons: Check[] = []
      const killed = beef ? killBeef[k] : killSmall[k]
      if (!oversize && killed + b.head > floorCap) reasons.push('kill floor')

      // Cut days, rail, freezer, value-add for each head.
      const tentCut  = new Map<number, number>()
      const tentRail = new Map<number, number>()
      const tentBox  = new Map<number, number>()
      const tentVa   = new Map<number, number>()
      const cuts: number[] = []
      const vaWeeks: number[] = []
      let cutFail = false, railFail = false, boxFail = false, vaFail = false
      for (let i = 0; i < b.head; i++) {
        if (b.kill_only) {
          for (let d = k; d < Math.min(HORIZON, k + 7); d++) {
            const v = (tentRail.get(d) ?? 0) + eq
            tentRail.set(d, v)
            if (railEq[d] + v > s.cooler_capacity_eq + 1e-6) railFail = true
          }
          cuts.push(k + 7)
          continue
        }
        let c = -1
        for (let d = k + minHang; d <= Math.min(HORIZON - 1, k + maxHang); d++) {
          const cap = cutCap(d)
          if (cap <= 0) continue
          if (cutLbs[d] + (tentCut.get(d) ?? 0) + hcw <= cap + 1e-6) { c = d; break }
        }
        if (c < 0) { cutFail = true; break }
        tentCut.set(c, (tentCut.get(c) ?? 0) + hcw)
        cuts.push(c)
        for (let d = k; d < c; d++) {
          const v = (tentRail.get(d) ?? 0) + eq
          tentRail.set(d, v)
          if (railEq[d] + v > s.cooler_capacity_eq + 1e-6) railFail = true
        }
        const w = week(c)
        const bv = (tentBox.get(w) ?? 0) + boxes
        tentBox.set(w, bv)
        if (b.own ? retailW[w] + bv > retailCap + 1e-6 : boxesW[w] + bv > boxCap + 1e-6) boxFail = true
        const vw = vaWeekFor(c, va, tentVa)
        if (vw === null) vaFail = true
        else { tentVa.set(vw, (tentVa.get(vw) ?? 0) + va); vaWeeks.push(vw) }
      }
      if (cutFail) reasons.push('cutting crew')
      else {
        if (railFail) reasons.push('cooler rail')
        if (boxFail)  reasons.push('freezer')
        if (vaFail)   reasons.push('value-add packaging')
      }
      // Keep pipeline order so the first reason is the earliest step that binds.
      reasons.sort((x, y) => CHECKS.indexOf(x) - CHECKS.indexOf(y))
      if (k === candidates[0]) firstReasons = reasons
      if (reasons[0]) reasonCount.set(reasons[0], (reasonCount.get(reasons[0]) ?? 0) + 1)
      if (reasons.length === 0) { placed = { k, cuts, vaWeeks }; break }
    }

    if (!placed && candidates.length === 0) {
      // Booked past the modelled window: no projection, and not a capacity problem.
      out.push({ id: b.id, label: b.label, species: b.species, head: b.head, requested: b.requested, projected: null, cut_date: null,
        held_by: 'too far out', reasons: [], slip_days: null, card_in: b.card_in, oversize })
      continue
    }
    if (!placed) {
      // Nothing fits: name the step that stopped it most often, not just the
      // booked day's.
      const top = [...reasonCount].sort((a, b) => b[1] - a[1])[0]?.[0]
      out.push({ id: b.id, label: b.label, species: b.species, head: b.head, requested: b.requested, projected: null, cut_date: null,
        held_by: top ?? firstReasons[0] ?? 'over capacity', reasons: firstReasons,
        slip_days: null, card_in: b.card_in, oversize })
      continue
    }

    // Commit.
    const { k, cuts, vaWeeks } = placed
    if (beef) killBeef[k] += b.head; else killSmall[k] += b.head
    for (let i = 0; i < cuts.length; i++) {
      const c = cuts[i]
      if (b.kill_only) {
        for (let d = k; d < Math.min(HORIZON, c); d++) railEq[d] += eq
        continue
      }
      cutLbs[c] += hcw
      for (let d = k; d < c; d++) railEq[d] += eq
      if (b.own) retailW[week(c)] += boxes; else boxesW[week(c)] += boxes
      vaW[vaWeeks[i] ?? week(c)] += va
    }
    const projected = iso(k)
    const moved = projected !== b.requested
    out.push({
      id: b.id, label: b.label, species: b.species, head: b.head, requested: b.requested, projected,
      cut_date: b.kill_only || !cuts.length ? null : iso(Math.min(...cuts)),
      held_by: moved ? (firstReasons[0] ?? null) : null,
      reasons: moved ? firstReasons : [],
      slip_days: daysBetweenISO(b.requested, projected),
      card_in: b.card_in, oversize,
    })
  }

  // ── Week view for /capacity ─────────────────────────────────────────────────
  const weeks: WeekLoad[] = []
  for (let w = 0; w < Math.min(WEEKS, 14); w++) {
    let cut = 0, cap = 0, peak = 0
    for (let d = 0; d < HORIZON; d++) {
      if (week(d) !== w) continue
      cut += cutLbs[d]; cap += cutCap(d); peak = Math.max(peak, railEq[d])
    }
    const util: Record<Check, number> = {
      'kill floor':          0,
      'cooler rail':         s.cooler_capacity_eq ? peak / s.cooler_capacity_eq : 0,
      'cutting crew':        cap ? cut / cap : 0,
      'freezer':             boxCap ? boxesW[w] / boxCap : 0,
      'value-add packaging': vaOn ? vaW[w] / vaCap : 0,
    }
    const tightest = (Object.entries(util) as [Check, number][]).sort((a, b) => b[1] - a[1])[0][0]
    weeks.push({
      monday: addDaysISO(today, w * 7 - mondayShift),
      cut_hcw: Math.round(cut), cut_cap: Math.round(cap),
      boxes: Math.round(boxesW[w]), box_cap: Math.round(boxCap),
      va_lbs: Math.round(vaW[w]), va_cap: vaOn ? Math.round(vaCap) : 0,
      rail_peak: Math.round(peak * 10) / 10, rail_cap: s.cooler_capacity_eq,
      tightest,
    })
  }

  return { today, settings: s, measured: m, bookings: out, weeks }
}
