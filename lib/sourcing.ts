// Sourcing: where the demand comes from on the animal, and what it costs to
// get it boxed versus off a whole carcass.
//
// Charlie, 2026-11-29: the full chain "carcass > primal > roast > retail cut",
// "pull from old data to get yields. Should be able to adjust by retail
// carcass sizes and such", for beef, pork and lamb, and "maybe break even from
// boxed vs animal too".
//
// For each subprimal (rib, strip loin, top round, pork belly…), off the items
// /demand says to buy:
//
//   retail lb    what the open orders still need of every item cut from it
//   hanging lb   retail lb ÷ the subprimal's yield, % of hanging weight. The
//                yield is the median our own clean cutting sessions made when
//                they cut it, for the size band of the planning carcass when
//                that band has enough sessions behind it (scripts/
//                2026-11-29_cut_sourcing.sql has the session filter)
//   head         hanging lb ÷ the planning carcass weight, rounded up
//   boxed lb     retail lb ÷ the boxed yield (retail lb per boxed lb)
//
// Break-even, once an animal cost per hanging lb is entered. A carcass's cost
// is spread evenly over every retail lb it makes, so a lb of ribeye and a lb
// of grind carry the same share of the animal:
//
//   animal $ per retail lb  = animal $/hang lb ÷ cut-out (retail lb per hang lb)
//   boxed $ per retail lb   = boxed quote $/lb ÷ boxed yield
//   break-even boxed quote  = animal $ per retail lb × boxed yield
//
// Below the break-even, boxed is the cheaper way to that cut; above it, the
// animal is. Nothing here buys anything.
//
// Where the animal cost comes from:
//   Beef  a typed cost per hanging lb if there is one. Otherwise the USDA
//         Choice cutout on the days we harvested our own beef ("Follow that
//         day", Charlie 2026-11-30): the hanging-weight-weighted average of
//         the last 30 days' harvest days, less the Choice discount per lb
//         (starts at 0). beef_choice_days holds the cutout; lib/beefChoice.ts
//         fetches it.
//   Hog, Lamb  a price per head ÷ the planning carcass weight, or a typed
//         cost per hanging lb.
//
// Pure arithmetic on rows the route fetched; app/api/demand does the reading.

import { r2, type DemandLine } from '@/lib/demand'

export type SourceSpecies = 'Beef' | 'Hog' | 'Lamb'
export type Band = 'S' | 'M' | 'L'
export const SOURCE_SPECIES: SourceSpecies[] = ['Beef', 'Hog', 'Lamb']

/** Hot carcass weight limits: below the first is S, up to the second is M, above is L. */
export const BAND_LIMITS: Record<SourceSpecies, [number, number]> = {
  Beef: [650, 800],
  Hog:  [180, 220],
  Lamb: [60, 80],
}
/** A size band's own median replaces the overall one only with this many sessions behind it. */
export const MIN_BAND_SESSIONS = 10

export const bandOf = (sp: SourceSpecies, carcassLbs: number): Band => {
  const [lo, hi] = BAND_LIMITS[sp]
  return carcassLbs < lo ? 'S' : carcassLbs <= hi ? 'M' : 'L'
}

/** plu_items says Pork; the kill floor and this table say Hog. */
export const sourceSpecies = (s: string | null | undefined): SourceSpecies | null => {
  const v = (s ?? '').trim().toLowerCase()
  if (v === 'beef') return 'Beef'
  if (v === 'hog' || v === 'pork') return 'Hog'
  if (v === 'lamb') return 'Lamb'
  return null
}

export interface CutSource { plu_number: string; species: string; primal: string; subprimal: string }
export interface CutYield {
  species: string; subprimal: string; band: 'all' | Band
  pct_when_cut: number; pct_pooled: number | null; sessions: number
}
export interface YieldBasis {
  species: string; sessions: number; hang_lbs: number; cutout_pct: number
  avg_carcass_lbs: number | null; computed_at: string
}
export const SETTING_FIELDS = [
  'animal_cost_per_hang_lb', 'animal_cost_per_head', 'choice_discount_per_lb', 'hang_weight_lbs', 'boxed_price_per_lb', 'boxed_yield', 'yield_pct_override',
] as const
export type SettingField = typeof SETTING_FIELDS[number]
/** Fields set once per species; the rest are set per subprimal. */
export const SPECIES_FIELDS: SettingField[] = ['animal_cost_per_hang_lb', 'animal_cost_per_head', 'choice_discount_per_lb', 'hang_weight_lbs']

/** Days a harvest-day Choice cutout keeps counting toward the beef cost. */
export const CHOICE_WINDOW_DAYS = 30

/** One beef_choice_days row: the Choice cutout, $/cwt, on a day we harvested our own beef. */
export interface ChoiceDay { harvest_date: string; report_date: string; choice_cwt: number }

/** The Choice cutout averaged over our own beef harvest days, weighted by hanging lb. */
export interface BeefChoice {
  /** $ per hanging lb, before the discount. */
  perLb: number
  days: number
  head: number
  hangLbs: number
  latestDate: string
  latestReportDate: string
  latestCwt: number
}

/**
 * Weight each harvest day's Choice cutout by the hanging lb we killed of our
 * own beef that day. A day whose carcasses aren't weighed yet counts one
 * head's worth at the average weight of the others, so it still pulls on the
 * average without swinging it.
 */
export function beefChoiceCost(days: ChoiceDay[], carcasses: { harvest_date: string; hang_lbs: number }[]): BeefChoice | null {
  if (!days.length) return null
  const byDay = new Map<string, { head: number; lbs: number }>()
  for (const c of carcasses) {
    const d = byDay.get(c.harvest_date) ?? { head: 0, lbs: 0 }
    d.head += 1; d.lbs += c.hang_lbs > 0 ? c.hang_lbs : 0
    byDay.set(c.harvest_date, d)
  }
  const weighed = [...byDay.values()].filter(d => d.lbs > 0)
  const fallbackLbs = weighed.length ? weighed.reduce((s, d) => s + d.lbs, 0) / weighed.reduce((s, d) => s + d.head, 0) : 1
  let w = 0, sum = 0, head = 0, lbs = 0
  for (const day of days) {
    const k = byDay.get(day.harvest_date)
    const weight = k && k.lbs > 0 ? k.lbs : fallbackLbs * Math.max(k?.head ?? 1, 1)
    w += weight; sum += weight * (day.choice_cwt / 100)
    head += k?.head ?? 0; lbs += k?.lbs ?? 0
  }
  const latest = [...days].sort((a, z) => z.harvest_date.localeCompare(a.harvest_date))[0]
  return {
    perLb: r2(sum / w), days: days.length, head, hangLbs: Math.round(lbs),
    latestDate: latest.harvest_date, latestReportDate: latest.report_date, latestCwt: latest.choice_cwt,
  }
}
export interface CutSetting {
  species: string; subprimal: string; field: SettingField; value: number
  updated_by: string | null; updated_at: string
}

export interface SourcedItem {
  plu_number: string; item_name: string; unit: 'LB' | 'EA'
  toBuy: number
  /** Pounds this item adds to the subprimal. An EA item uses its average package weight. */
  retailLbs: number
  /** EA item with no package weight on file: counted as nothing, and said so. */
  noWeight: boolean
}

export interface SubprimalSourcing {
  species: SourceSpecies; primal: string; subprimal: string
  items: SourcedItem[]
  retailLbs: number
  /** % of hanging weight this subprimal makes as retail cuts. Null = never measured and not set. */
  yieldPct: number | null
  yieldBasis: 'set' | 'band' | 'all' | null
  yieldSessions: number
  measuredPct: number | null
  hangLbs: number | null
  head: number | null
  boxedYield: number | null
  boxedLbs: number | null
  boxedPrice: number | null
  boxedCostPerRetailLb: number | null
  animalCostPerRetailLb: number | null
  breakEvenBoxedPrice: number | null
  /** Which is cheaper per retail lb, once both sides have a number. */
  cheaper: 'boxed' | 'animal' | null
}

export interface SpeciesSourcing {
  species: SourceSpecies
  /** Planning carcass weight, hot. Picks the size band and turns hanging lb into head. */
  hangWeight: number | null
  hangWeightBasis: 'set' | 'measured' | null
  band: Band | null
  /** Animal $ per hanging lb: set per lb, or a per-head price ÷ the planning carcass weight. */
  animalCost: number | null
  animalCostBasis: 'per_lb' | 'per_head' | 'choice' | null
  /** The per-head price, when that is how this species is priced. */
  animalCostPerHead: number | null
  /** Beef: the harvest-day Choice cutout average, and the discount taken off it. */
  choice: BeefChoice | null
  choiceDiscount: number | null
  /** Animal $ per retail lb, the same for every subprimal: animal cost ÷ cut-out. */
  animalCostPerRetailLb: number | null
  cutoutPct: number | null
  sessions: number
  computedAt: string | null
  /** Every mapped subprimal; those with nothing to buy have retailLbs 0. */
  subprimals: SubprimalSourcing[]
  /** Head it takes to cover every subprimal at once, and the subprimal that sets it. */
  headForAll: number | null
  driver: string | null
  retailLbsToBuy: number
}

export interface UnmappedLine { plu_number: string | null; item_name: string; unit: 'LB' | 'EA'; toBuy: number; smokehouse: boolean }

export interface Sourcing {
  species: SpeciesSourcing[]
  unmapped: UnmappedLine[]
}

export function buildSourcing(args: {
  lines:     DemandLine[]
  sources:   CutSource[]
  yields:    CutYield[]
  basis:     YieldBasis[]
  settings:  CutSetting[]
  /** Average lb per package, by PLU. */
  pkgLbs:    Map<string, number>
  /** Harvest-day Choice cutout, for beef with no typed cost. */
  beefChoice?: BeefChoice | null
}): Sourcing {
  const { lines, sources, yields, basis, settings, pkgLbs } = args
  const beefChoice = args.beefChoice ?? null
  const srcByPlu = new Map(sources.map(s => [s.plu_number, s]))
  const set = (sp: string, sub: string, f: SettingField) =>
    settings.find(s => s.species === sp && s.subprimal === sub && s.field === f)?.value ?? null
  const yieldOf = (sp: string, sub: string, band: 'all' | Band) =>
    yields.find(y => y.species === sp && y.subprimal === sub && y.band === band) ?? null

  // Demand onto subprimals.
  const unmapped: UnmappedLine[] = []
  const itemsBySub = new Map<string, SourcedItem[]>()
  for (const l of lines) {
    if (l.toBuy <= 0) continue
    const src = l.plu_number ? srcByPlu.get(l.plu_number) : undefined
    if (!src || !l.plu_number) {
      unmapped.push({ plu_number: l.plu_number, item_name: l.item_name, unit: l.unit, toBuy: l.toBuy, smokehouse: l.smokehouse })
      continue
    }
    const per = l.unit === 'EA' ? pkgLbs.get(l.plu_number) : 1
    const k = `${src.species}|${src.subprimal}`
    const list = itemsBySub.get(k) ?? []
    list.push({
      plu_number: l.plu_number, item_name: l.item_name, unit: l.unit, toBuy: l.toBuy,
      retailLbs: per ? r2(l.toBuy * per) : 0, noWeight: !per,
    })
    itemsBySub.set(k, list)
  }

  const out: SpeciesSourcing[] = []
  for (const sp of SOURCE_SPECIES) {
    const mine = sources.filter(s => s.species === sp)
    if (!mine.length) continue
    const b = basis.find(x => x.species === sp) ?? null

    const setWeight = set(sp, '', 'hang_weight_lbs')
    const measuredWeight = b?.avg_carcass_lbs != null && b.avg_carcass_lbs > 0 ? Number(b.avg_carcass_lbs) : null
    const hangWeight = setWeight ?? measuredWeight
    const band = hangWeight ? bandOf(sp, hangWeight) : null
    // A typed cost per hanging lb wins. Otherwise beef follows the harvest-day
    // Choice cutout less the discount, and hogs and lambs are priced per head
    // (Charlie, 2026-11-29/30), spread over the planning carcass weight.
    const costPerLb = set(sp, '', 'animal_cost_per_hang_lb')
    const costPerHead = sp === 'Beef' ? null : set(sp, '', 'animal_cost_per_head')
    const choice = sp === 'Beef' ? beefChoice : null
    const choiceDiscount = sp === 'Beef' ? set(sp, '', 'choice_discount_per_lb') ?? 0 : null
    let animalCost: number | null = null
    let animalCostBasis: SpeciesSourcing['animalCostBasis'] = null
    if (costPerLb != null) { animalCost = costPerLb; animalCostBasis = 'per_lb' }
    else if (choice && choiceDiscount != null && choice.perLb - choiceDiscount > 0) { animalCost = choice.perLb - choiceDiscount; animalCostBasis = 'choice' }
    else if (costPerHead != null && hangWeight) { animalCost = costPerHead / hangWeight; animalCostBasis = 'per_head' }

    // One row per subprimal, in map order, primal by primal.
    const subs = new Map<string, { primal: string; plus: string[] }>()
    for (const s of mine) {
      const row = subs.get(s.subprimal) ?? { primal: s.primal, plus: [] }
      row.plus.push(s.plu_number)
      subs.set(s.subprimal, row)
    }

    // Even spread: every retail lb carries the same share of the animal.
    const cutout = b?.cutout_pct != null && Number(b.cutout_pct) > 0 ? Number(b.cutout_pct) / 100 : null
    const animalCostPerRetailLb = animalCost != null && cutout ? animalCost / cutout : null

    const rows: SubprimalSourcing[] = []
    for (const [sub, row] of subs) {
      const items = (itemsBySub.get(`${sp}|${sub}`) ?? []).sort((a, z) => z.retailLbs - a.retailLbs)
      const retailLbs = items.reduce((s, i) => s + i.retailLbs, 0)

      const all = yieldOf(sp, sub, 'all')
      const banded = band ? yieldOf(sp, sub, band) : null
      const override = set(sp, sub, 'yield_pct_override')
      let yieldPct: number | null = null, yieldBasis: SubprimalSourcing['yieldBasis'] = null, yieldSessions = 0
      if (override != null && override > 0) { yieldPct = override; yieldBasis = 'set' }
      else if (banded && banded.sessions >= MIN_BAND_SESSIONS) { yieldPct = Number(banded.pct_when_cut); yieldBasis = 'band'; yieldSessions = banded.sessions }
      else if (all) { yieldPct = Number(all.pct_when_cut); yieldBasis = 'all'; yieldSessions = all.sessions }
      const measuredPct = banded && banded.sessions >= MIN_BAND_SESSIONS ? Number(banded.pct_when_cut) : all ? Number(all.pct_when_cut) : null

      const hangLbs = yieldPct && yieldPct > 0 ? retailLbs / (yieldPct / 100) : null
      const head = hangLbs != null && hangWeight ? Math.ceil(hangLbs / hangWeight - 1e-9) : null

      const boxedYield = set(sp, sub, 'boxed_yield')
      const boxedLbs = boxedYield && boxedYield > 0 ? retailLbs / boxedYield : null
      const boxedPrice = set(sp, sub, 'boxed_price_per_lb')

      const boxedCostPerRetailLb = boxedPrice != null && boxedYield && boxedYield > 0 ? boxedPrice / boxedYield : null
      const breakEvenBoxedPrice = animalCostPerRetailLb != null && boxedYield ? animalCostPerRetailLb * boxedYield : null
      const cheaper = animalCostPerRetailLb != null && boxedCostPerRetailLb != null
        ? (boxedCostPerRetailLb < animalCostPerRetailLb ? 'boxed' : 'animal') : null

      rows.push({
        species: sp, primal: row.primal, subprimal: sub, items,
        retailLbs: r2(retailLbs),
        yieldPct: yieldPct != null ? r2(yieldPct) : null, yieldBasis, yieldSessions,
        measuredPct: measuredPct != null ? r2(measuredPct) : null,
        hangLbs: hangLbs != null ? Math.round(hangLbs) : null, head,
        boxedYield, boxedLbs: boxedLbs != null ? r2(boxedLbs) : null,
        boxedPrice,
        boxedCostPerRetailLb: boxedCostPerRetailLb != null ? r2(boxedCostPerRetailLb) : null,
        animalCostPerRetailLb: animalCostPerRetailLb != null ? r2(animalCostPerRetailLb) : null,
        breakEvenBoxedPrice: breakEvenBoxedPrice != null ? r2(breakEvenBoxedPrice) : null,
        cheaper,
      })
    }

    // The subprimal that needs the most animals sets the head count for a
    // whole-animal plan; every other subprimal comes along with it.
    let headForAll: number | null = null, driver: string | null = null
    for (const r of rows) if (r.head != null && r.head > 0 && (headForAll == null || r.head > headForAll)) { headForAll = r.head; driver = r.subprimal }

    out.push({
      species: sp, hangWeight: hangWeight != null ? Math.round(hangWeight) : null,
      hangWeightBasis: setWeight != null ? 'set' : measuredWeight != null ? 'measured' : null,
      band, animalCost: animalCost != null ? r2(animalCost) : null, animalCostBasis, animalCostPerHead: costPerHead,
      choice, choiceDiscount,
      animalCostPerRetailLb: animalCostPerRetailLb != null ? r2(animalCostPerRetailLb) : null,
      cutoutPct: b ? r2(Number(b.cutout_pct)) : null,
      sessions: b?.sessions ?? 0, computedAt: b?.computed_at ?? null,
      subprimals: rows, headForAll, driver,
      retailLbsToBuy: r2(rows.reduce((s, r) => s + r.retailLbs, 0)),
    })
  }

  unmapped.sort((a, z) => z.toBuy - a.toBuy)
  return { species: out, unmapped }
}

/** The same answer with every dollar figure taken out, for a browser without an /exec session. */
export function withoutCosts(s: Sourcing): Sourcing {
  return {
    unmapped: s.unmapped,
    species: s.species.map(sp => ({
      ...sp, animalCost: null, animalCostBasis: null, animalCostPerHead: null, animalCostPerRetailLb: null,
      choice: null, choiceDiscount: null,
      subprimals: sp.subprimals.map(r => ({
        ...r, boxedPrice: null, boxedCostPerRetailLb: null,
        animalCostPerRetailLb: null, breakEvenBoxedPrice: null, cheaper: null,
      })),
    })),
  }
}
