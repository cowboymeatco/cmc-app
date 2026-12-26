// Smokehouse rack cards on the cut schedule.
//
// Charlie, 2026-12-19: "I would like to have placeholders for hams and bacons
// as far as extra days of processing that would go into my cut schedule ...
// let's go by smokehouse rack ... I want it to look like a beef ... then I can
// drag and drop it so that maybe we do two beef and then we go into hams and
// bacons." Decided the same day: one product per rack (a ham rack of 24, a
// bacon rack of 72 combs), bacon ready 9 days after the cut and hams 11 (the
// median seal-to-done in the cure records), and a rack weighs on its day by
// its own pounds, 500 lb when full (Charlie's Dec 18 number for a load).
//
// Where the pieces come from: the cut card of every carcass that has a cut day
// on the plan (still hanging), and of every carcass marked cut in the last
// RECENT_CUT_DAYS days (already in cure). Not the seals: the floor hasn't
// sealed a piece since Nov 23. A rack leaves the schedule when someone presses
// Done on it; the pieces it held are remembered in the saved plan.
//
// How the cards stay put while their contents move: a rack card in the list is
// a SLOT ('ham' or 'bacon'). Each load, the pieces are sorted by the day they
// come out of cure and cut into racks, and the oldest rack goes to the slot
// with the earliest cut day, the next to the next, and so on. Dragging a slot
// to Thursday means "process a bacon rack Thursday"; which pieces ride on it is
// worked out fresh, so nothing has to be re-dragged when a card changes.
import { addDaysISO, isoDate } from '@/lib/dates'
import { cutDateByKey, type ListItem, type RackItem, type ScheduleEntry, type SavedItem } from '@/lib/cutSchedule'

export type RackGroup = 'ham' | 'bacon'
export const RACK_GROUPS: RackGroup[] = ['bacon', 'ham']

/** Days from cut to ready for the house (Charlie, 2026-12-19). */
export const CURE_DAYS: Record<RackGroup, number> = { bacon: 9, ham: 11 }

/** Raw pounds on a full rack (Charlie, 2026-12-18: "bacon and hams 500"). */
export const LBS_PER_FULL_RACK = 500

/** How far back a carcass already cut still has pieces in play. */
export const RECENT_CUT_DAYS = 30

export const RACK_LABEL: Record<RackGroup, string> = { ham: 'Ham rack', bacon: 'Bacon rack' }
export const RACK_UNIT:  Record<RackGroup, string> = { ham: 'hams', bacon: 'combs' }
export const RACK_COLOR: Record<RackGroup, string> = { ham: '#C2410C', bacon: '#B45309' }

// Rack product (lib/smokehouseBook names) → which rack and how many share one
// spot on it. Shoulder bacon hangs two to a comb and hocks ride the ham rack —
// the same rules lib/cureLoad.ts counts the cure cooler by.
export const RACK_PRODUCTS: Record<string, { group: RackGroup; perSlot: number }> = {
  'Ham':            { group: 'ham',   perSlot: 1 },
  'Hocks':          { group: 'ham',   perSlot: 1 },
  'Bacon':          { group: 'bacon', perSlot: 1 },
  'Shoulder Bacon': { group: 'bacon', perSlot: 2 },
}

// ── What the API sends ──────────────────────────────────────────────────────
export interface RackCard {
  id:       string
  customer: string
  /** Rack product → pieces on this card (for one carcass). */
  pieces:   Record<string, number>
}
export interface RecentCarcass {
  harvest_log_id:    string
  carcass_tag:       string
  producer:          string
  species:           string
  cut_day:           string
  cut_day_estimated: boolean
  card_ids:          string[]
}
export interface RackInputs {
  capacity: Record<RackGroup, number>
  cards:    Record<string, RackCard>
  recent:   RecentCarcass[]
}

/** Card ids on every carcass row, for the API to read. */
export function rackCardIds(list: ListItem[]): string[] {
  const ids = new Set<string>()
  for (const e of list) {
    if (e.type !== 'carcass') continue
    for (const id of carcassCards(e)) ids.add(id)
  }
  return [...ids]
}

function carcassCards(e: ScheduleEntry): string[] {
  const ids = e.cut_customers.map(c => c.cutting_instruction_id).filter((v): v is string => !!v)
  if (!ids.length && e.cutting_instruction_id) ids.push(e.cutting_instruction_id)
  return [...new Set(ids)]
}

export async function loadRackInputs(list: ListItem[]): Promise<RackInputs | null> {
  try {
    const res = await fetch('/api/smoke-racks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cards: rackCardIds(list) }), cache: 'no-store',
    })
    if (!res.ok) return null
    const d = await res.json() as RackInputs
    return d && d.capacity && d.cards ? d : null
  } catch {
    return null
  }
}

// ── Pieces → racks ──────────────────────────────────────────────────────────
/** One carcass's pieces of one kind off one cut card — the unit a rack is
 *  filled with, and the unit Done remembers. */
export interface RackUnit {
  key:            string   // `${harvest_log_id}|${card_id}|${group}`
  harvest_log_id: string
  group:          RackGroup
  customer:       string
  carcass_tag:    string
  products:       Record<string, number>
  slots:          number
  cut_day:        string
  /** Cut day is the plan's, not a fact yet (or a guess for a cut carcass
   *  that was never scanned). */
  cut_planned:    boolean
  ready:          string
}

export interface RackContent {
  group:     RackGroup
  num:       number
  units:     RackUnit[]
  slots:     number
  capacity:  number
  lbs:       number
  /** The day the last piece on it is out of cure. */
  ready:     string
  customers: string[]
  products:  Record<string, number>
}

function unitsFor(
  harvestLogId: string, tag: string, cutDay: string, planned: boolean,
  cardIds: string[], inputs: RackInputs, done: Set<string>, out: RackUnit[],
) {
  for (const id of cardIds) {
    const card = inputs.cards[id]
    if (!card) continue
    for (const group of RACK_GROUPS) {
      const products: Record<string, number> = {}
      let slots = 0
      for (const [product, n] of Object.entries(card.pieces)) {
        const r = RACK_PRODUCTS[product]
        if (!r || r.group !== group) continue
        products[product] = n
        slots += Math.ceil(n / r.perSlot)
      }
      if (!slots) continue
      const key = `${harvestLogId}|${id}|${group}`
      if (done.has(key)) continue
      out.push({
        key, harvest_log_id: harvestLogId, group, customer: card.customer, carcass_tag: tag,
        products, slots, cut_day: cutDay, cut_planned: planned,
        ready: addDaysISO(cutDay, CURE_DAYS[group]),
      })
    }
  }
}

/** Every unit still waiting on the house: carcasses with a cut day on the
 *  plan, plus the ones cut lately. Units already Done are left out. */
export function rackUnits(list: ListItem[], inputs: RackInputs, done: Set<string>): RackUnit[] {
  const dates = cutDateByKey(list)
  const out: RackUnit[] = []
  const seen = new Set<string>()
  for (const e of list) {
    if (e.type !== 'carcass' || seen.has(e.harvest_log_id)) continue
    const day = dates.get(e.key)
    if (!day) continue
    seen.add(e.harvest_log_id)
    unitsFor(e.harvest_log_id, e.carcass_tag ?? '', day, true, carcassCards(e), inputs, done, out)
  }
  for (const r of inputs.recent) {
    if (seen.has(r.harvest_log_id)) continue
    seen.add(r.harvest_log_id)
    unitsFor(r.harvest_log_id, r.carcass_tag, r.cut_day, r.cut_day_estimated, r.card_ids, inputs, done, out)
  }
  return out
}

/** Unit keys that exist at all (Done or not) — what a saved Done mark can
 *  still refer to. Anything else is history and is dropped on save. */
export function liveUnitKeys(list: ListItem[], inputs: RackInputs): Set<string> {
  return new Set(rackUnits(list, inputs, new Set()).map(u => u.key))
}

/** Fill racks oldest-ready first. A carcass's pieces stay together; when they
 *  don't fit what's left of a rack, the next rack starts. */
export function buildRacks(units: RackUnit[], capacity: Record<RackGroup, number>): Record<RackGroup, RackContent[]> {
  const out: Record<RackGroup, RackContent[]> = { ham: [], bacon: [] }
  for (const group of RACK_GROUPS) {
    const cap = Math.max(1, capacity[group] || 1)
    const mine = units.filter(u => u.group === group)
      .sort((a, b) => a.ready.localeCompare(b.ready) || a.carcass_tag.localeCompare(b.carcass_tag) || a.key.localeCompare(b.key))
    let cur: RackContent | null = null
    for (const u of mine) {
      if (!cur || (cur.slots > 0 && cur.slots + u.slots > cap)) {
        cur = { group, num: out[group].length + 1, units: [], slots: 0, capacity: cap, lbs: 0, ready: u.ready, customers: [], products: {} }
        out[group].push(cur)
      }
      cur.units.push(u)
      cur.slots += u.slots
      if (u.ready > cur.ready) cur.ready = u.ready
      for (const [p, n] of Object.entries(u.products)) cur.products[p] = (cur.products[p] ?? 0) + n
      if (u.customer && !cur.customers.includes(u.customer)) cur.customers.push(u.customer)
    }
    for (const r of out[group]) r.lbs = Math.round(LBS_PER_FULL_RACK * Math.min(r.slots, cap) / cap)
  }
  return out
}

export const rackSlotKey = (group: RackGroup, seq: number | string) => `rack_${group}_${seq}`

/**
 * Put the racks into the plan: one slot per rack, oldest rack in the slot with
 * the earliest cut day. A slot with no day is in the rail. Missing slots are
 * added to the rail; spare ones go, unplaced first, then the latest day.
 * Returns the same array when nothing changed, so callers can skip a render.
 */
export function syncRacks(list: ListItem[], racks: Record<RackGroup, RackContent[]>): ListItem[] {
  const dates = cutDateByKey(list)
  let out = list
  for (const group of RACK_GROUPS) {
    const want = racks[group]
    const ordered = () => out
      .map((e, i) => ({ e, i }))
      .filter((x): x is { e: RackItem; i: number } => x.e.type === 'rack' && x.e.group === group)
      .sort((a, b) => {
        const da = dates.get(a.e.key) ?? '9999', db = dates.get(b.e.key) ?? '9999'
        return da.localeCompare(db) || a.i - b.i
      })
    let slots = ordered()
    // Too many: drop from the back — unplaced first, then the latest day.
    if (slots.length > want.length) {
      const drop = new Set(slots.slice(want.length).map(s => s.e.key))
      out = out.filter(e => !drop.has(e.key))
      slots = ordered()
    }
    // Too few: new slots go at the end of the undated pile (before the first
    // day break), which is the rail.
    if (slots.length < want.length) {
      const used = new Set(out.filter(e => e.type === 'rack').map(e => e.key))
      const add: RackItem[] = []
      for (let n = 1; add.length < want.length - slots.length; n++) {
        const key = rackSlotKey(group, `n${n}`)
        if (used.has(key)) continue
        used.add(key)
        add.push({ type: 'rack', key, rank: 0, group, content: null })
      }
      let at = out.findIndex(e => e.type === 'break')
      if (at === -1) at = out.length
      out = [...out.slice(0, at), ...add, ...out.slice(at)]
      slots = ordered()
    }
    const contentByKey = new Map(slots.map((s, i) => [s.e.key, want[i]] as const))
    let changed = false
    const next = out.map(e => {
      if (e.type !== 'rack' || e.group !== group) return e
      const c = contentByKey.get(e.key) ?? null
      if (rackSig(c) === rackSig(e.content)) return e
      changed = true
      return { ...e, content: c }
    })
    if (changed) out = next
  }
  if (out === list) return list
  return out.map((e, i) => ({ ...e, rank: i + 1 }))
}

function rackSig(c: RackContent | null): string {
  return c ? `${c.num}|${c.slots}|${c.ready}|${c.lbs}|${c.units.map(u => u.key).join(',')}` : ''
}

/** Everything a page needs: the plan with its racks filled in. */
export function applyRacks(list: ListItem[], inputs: RackInputs | null, done: Set<string>): ListItem[] {
  if (!inputs) return list
  return syncRacks(list, buildRacks(rackUnits(list, inputs, done), inputs.capacity))
}

// ── Saving ──────────────────────────────────────────────────────────────────
type RackRow = Omit<SavedItem, 'id'> & { rack_group: RackGroup; rack_seq: number | null; rack_done: string[] | null }

/**
 * Rows that keep the racks: one per rack slot that has a cut day (unplaced
 * ones are rebuilt every load, like booking placeholders), and one per rack
 * kind carrying the pieces already Done. `keep` limits the Done marks to units
 * that still exist; pass null to carry them all through untouched (a screen
 * that never loaded the pieces).
 */
export function rackRows(list: ListItem[], done: Set<string>, keep: Set<string> | null, firstRank: number): RackRow[] {
  const dates = cutDateByKey(list)
  const rows: RackRow[] = []
  const seq: Record<RackGroup, number> = { ham: 0, bacon: 0 }
  for (const e of list) {
    if (e.type !== 'rack') continue
    seq[e.group]++
    if (!dates.get(e.key)) continue
    rows.push({
      kind: 'rack', appointment_id: null, appointment_customer_id: null,
      manual_rank: e.rank, locked: false, notes: '', break_date: null,
      rack_group: e.group, rack_seq: seq[e.group], rack_done: null,
    })
  }
  let rank = firstRank
  for (const group of RACK_GROUPS) {
    const keys = [...done].filter(k => k.endsWith(`|${group}`) && (!keep || keep.has(k))).sort()
    if (!keys.length) continue
    rows.push({
      kind: 'rack', appointment_id: null, appointment_customer_id: null,
      manual_rank: rank++, locked: true, notes: '', break_date: null,
      rack_group: group, rack_seq: null, rack_done: keys,
    })
  }
  return rows
}

/** "ready Tue 12/29", or how late it is. */
export function readyNote(ready: string, cutDay: string | undefined, today = isoDate()): { text: string; early: boolean } {
  const early = !!cutDay && cutDay < ready
  return { text: ready <= today ? `ready since ${ready.slice(5).replace('-', '/')}` : `ready ${ready.slice(5).replace('-', '/')}`, early }
}
