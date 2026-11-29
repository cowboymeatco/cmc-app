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
// is spread over everything it makes in proportion to what each part sells
// for (the relative sales value method), so a ribeye carries more of the
// animal's cost than grind does:
//
//   value per hanging lb  V = Σ subprimals, pooled yield × retail $/lb
//   animal $ per retail lb of a subprimal = animal $/hang lb × its retail $/lb ÷ V
//   boxed $ per retail lb                 = boxed quote $/lb ÷ boxed yield
//   break-even boxed quote                = animal $ per retail lb × boxed yield
//
// Below the break-even, boxed is the cheaper way to that cut; above it, the
// animal is. Nothing here buys anything.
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
  'animal_cost_per_hang_lb', 'hang_weight_lbs', 'boxed_price_per_lb', 'boxed_yield', 'yield_pct_override',
] as const
export type SettingField = typeof SETTING_FIELDS[number]
/** Fields set once per species; the rest are set per subprimal. */
export const SPECIES_FIELDS: SettingField[] = ['animal_cost_per_hang_lb', 'hang_weight_lbs']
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
  /** Average shelf price of the subprimal's items that have one. */
  retailPrice: number | null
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
  animalCost: number | null
  /** V: what one hanging lb sells for once cut, at shelf prices. */
  retailValuePerHangLb: number | null
  /** Subprimals that make meat but have no shelf price, so V reads low by their share. */
  valueGaps: string[]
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

const mean = (xs: number[]) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null

export function buildSourcing(args: {
  lines:     DemandLine[]
  sources:   CutSource[]
  yields:    CutYield[]
  basis:     YieldBasis[]
  settings:  CutSetting[]
  /** Average lb per package, by PLU. */
  pkgLbs:    Map<string, number>
  /** Shelf price $/lb, by PLU. */
  retailPrice: Map<string, number>
}): Sourcing {
  const { lines, sources, yields, basis, settings, pkgLbs, retailPrice } = args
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
    const animalCost = set(sp, '', 'animal_cost_per_hang_lb')

    // One row per subprimal, in map order, primal by primal.
    const subs = new Map<string, { primal: string; plus: string[] }>()
    for (const s of mine) {
      const row = subs.get(s.subprimal) ?? { primal: s.primal, plus: [] }
      row.plus.push(s.plu_number)
      subs.set(s.subprimal, row)
    }

    // V: shelf value of one hanging lb, off the pooled yields.
    let value = 0, valued = false
    const valueGaps: string[] = []
    const priceOf = new Map<string, number | null>()
    for (const [sub, row] of subs) {
      const price = mean(row.plus.map(p => retailPrice.get(p)).filter((x): x is number => x != null && x > 0))
      priceOf.set(sub, price)
      const pooled = yieldOf(sp, sub, 'all')?.pct_pooled
      if (pooled == null || pooled <= 0) continue
      if (price == null) { valueGaps.push(sub); continue }
      value += (Number(pooled) / 100) * price
      valued = true
    }
    const V = valued && value > 0 ? value : null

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
      const retailP = priceOf.get(sub) ?? null

      const animalCostPerRetailLb = animalCost != null && V && retailP != null ? animalCost * retailP / V : null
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
        retailPrice: retailP != null ? r2(retailP) : null,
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
      band, animalCost,
      retailValuePerHangLb: V != null ? r2(V) : null, valueGaps,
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
      ...sp, animalCost: null, retailValuePerHangLb: null, valueGaps: [],
      subprimals: sp.subprimals.map(r => ({
        ...r, retailPrice: null, boxedPrice: null, boxedCostPerRetailLb: null,
        animalCostPerRetailLb: null, breakEvenBoxedPrice: null, cheaper: null,
      })),
    })),
  }
}
