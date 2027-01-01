// Add-ons: what a customer ordered on top of the cuts, and whether it made it
// into the boxes.
//
// Kevin Swartz ordered 10 lb of honey bacon on his whole beef, was billed for
// it, and none of it was packed. A check of every card found eight customers
// short 80 lb of add-on bacon and two short on brats (Charlie, 2026-12-21). The
// bench list did carry the bacon line, but it ticked off after ONE package of
// any weight, and nothing stopped a session moving to Value Add with it owed.
//
// Charlie's rules (2026-12-21, "B, A, B"):
//   - A retail add-on counts as packed at 90% of the pounds ordered.
//   - Any packer can let a session go on short, with their name and a reason,
//     which go on the session notes for the office.
//   - The bill takes the pounds that were scanned, not the pounds ordered.
//
// Smokehouse products come back from the smokehouse later and finish at a
// weight nobody can call ahead (jerky loses half), so they count once any
// package of theirs is scanned, and only hold a session at Ready to Invoice,
// Complete or pickup - not on the way to Value Add, where they get made.
//
// Pure: the scanner, delivery and billing all read the same rule.

export const ADDON_PACKED_SHARE = 0.9

// Smokehouse products made from the customer's own trim: packed pounds as a
// share of the pre-weight ordered on the card. Proposed off past box scans
// (addon-check/report.md) and approved by Charlie, 2026-12-21 ("Ok with no
// comments"). Outside the range on either side holds the session like a short
// add-on: too little is usually a flavor that never got packed, too much is
// usually someone else's product in the box. Jerky ordered by the round has no
// pre-weight and only needs a package scanned. Billing stays on pre-weight.
export const SMOKEHOUSE_YIELD: { test: RegExp; name: string; lo: number; hi: number }[] = [
  { test: /^(brots|brats)\b/, name: 'brots',          lo: 0.90, hi: 1.10 },
  { test: /^hot dogs\b/,      name: 'hot dogs',       lo: 0.90, hi: 1.10 },
  { test: /^summer sausage\b/, name: 'summer sausage', lo: 0.85, hi: 1.20 },
  { test: /^snack sticks\b/,  name: 'snack sticks',   lo: 0.65, hi: 1.10 },
  { test: /^jerky\b/,         name: 'jerky',          lo: 0.35, hi: 0.60 },
]
export const yieldRangeFor = (key: string) => SMOKEHOUSE_YIELD.find(r => r.test.test(key))
const pct = (n: number) => `${Math.round(n * 100)}%`

export type AddonKind = 'retail' | 'smokehouse'

export interface AddonLineIn {
  key:         string
  label:       string
  spec?:       string
  addon?:      AddonKind
  orderedLbs?: number
  addonPlu?:   string
}
export interface AddonScan  { plu_number: string; weight_lbs: number | string | null }
export interface AddonLink  { plu_number: string; cut_key: string }

export interface AddonState {
  id:         string          // addonId(line): the key, plus the flavor on a smokehouse line
  label:      string
  kind:       AddonKind
  orderedLbs: number          // 0 when the card gave no pounds
  scannedLbs: number
  pkgs:       number
  met:        boolean
  range?:     { lo: number; hi: number }   // smokehouse yield range, when the card gave pounds
}

// Words in a smokehouse line's spec that aren't the flavor: the quantity, the
// unit and the multi-head scope note.
const NOT_FLAVOR = /\b(\d+(\.\d+)?|lbs?|rounds?|all|one|animal|only|not|on|every|head|each|of)\b/g
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const flavorOf = (spec?: string) => words(String(spec ?? '').replace(/ONE ANIMAL ONLY.*$/i, '')).replace(NOT_FLAVOR, ' ').replace(/\s+/g, ' ').trim()

/** A retail add-on is one per cut key (two cards' bacon adds up); a smokehouse
 *  product is one per flavor, since the bench links sit on "brots country",
 *  "snack sticks sweet heat" and so on. */
export function addonId(l: AddonLineIn): string {
  return l.addon === 'smokehouse' ? `${l.key}|${flavorOf(l.spec)}` : l.key
}

// Notes that ride in the smokehouse block but aren't a product to pack.
const NOT_A_PRODUCT = /^jerky shortfall$/

/** Which PLUs answer an add-on line. Retail: its own PLU plus anything linked
 *  to its key. Smokehouse: links on the product with this flavor ("brots" +
 *  "jalapeno cheddar" -> "brots jalapeno cheddar"); a flavor nobody has
 *  linked yet falls back to any flavor of that product. */
function plusFor(l: AddonLineIn, links: AddonLink[]): { plus: Set<string>; exact: boolean } {
  const plus = new Set<string>()
  if (l.addonPlu) plus.add(String(l.addonPlu))
  if (l.addon !== 'smokehouse') {
    for (const lk of links) if (lk.cut_key === l.key) plus.add(String(lk.plu_number))
    return { plus, exact: true }
  }
  const product = links.filter(lk => lk.cut_key === l.key || lk.cut_key.startsWith(`${l.key} `))
  const flavor  = flavorOf(l.spec).split(' ').filter(Boolean)
  const exact   = flavor.length ? product.filter(lk => flavor.every(w => lk.cut_key.split(' ').includes(w))) : []
  for (const lk of (exact.length ? exact : product)) plus.add(String(lk.plu_number))
  return { plus, exact: exact.length > 0 }
}

/** One state per add-on (see addonId). */
export function addonStates(lines: AddonLineIn[], scans: AddonScan[], links: AddonLink[]): AddonState[] {
  const byId = new Map<string, { label: string; kind: AddonKind; ordered: number; plus: Set<string>; exact: boolean; key: string }>()
  for (const l of lines) {
    if (!l.addon || NOT_A_PRODUCT.test(words(l.label)) || NOT_A_PRODUCT.test(words(l.key))) continue
    const id  = addonId(l)
    const hit = plusFor(l, links)
    const cur = byId.get(id) ?? { label: l.addon === 'smokehouse' && l.spec ? `${l.label} (${l.spec})` : l.label, kind: l.addon, ordered: 0, plus: new Set<string>(), exact: hit.exact, key: l.key }
    cur.ordered += Number(l.orderedLbs) || 0
    for (const p of hit.plus) cur.plus.add(p)
    byId.set(id, cur)
  }
  // A flavor with no link of its own falls back to the whole product, but not
  // to a flavor another line on this session owns - jalapeno brots scanned
  // must not answer the chili cheese brots order beside them.
  const owned = new Set<string>()
  for (const a of byId.values()) if (a.kind === 'smokehouse' && a.exact) for (const p of a.plus) owned.add(p)
  for (const a of byId.values()) if (a.kind === 'smokehouse' && !a.exact) for (const p of owned) a.plus.delete(p)
  const out: AddonState[] = []
  for (const [id, a] of byId) {
    let lbs = 0, pkgs = 0
    for (const s of scans) {
      if (!a.plus.has(String(s.plu_number))) continue
      pkgs += 1
      lbs  += Number(s.weight_lbs) || 0
    }
    const range = a.kind === 'smokehouse' && a.ordered > 0 ? yieldRangeFor(a.key) : undefined
    const met = a.kind === 'retail' && a.ordered > 0
      ? lbs >= a.ordered * ADDON_PACKED_SHARE - 1e-9
      : range
        ? pkgs > 0 && lbs >= a.ordered * range.lo - 1e-9 && lbs <= a.ordered * range.hi + 1e-9
        : pkgs > 0
    out.push({ id, label: a.label, kind: a.kind, orderedLbs: a.ordered, scannedLbs: Math.round(lbs * 100) / 100, pkgs, met,
      ...(range ? { range: { lo: range.lo, hi: range.hi } } : {}) })
  }
  return out
}

/** The add-ons still short, for a move to `to`. */
export function shortAddons(states: AddonState[], to: string): AddonState[] {
  const all = ['ready_to_invoice', 'complete', 'baker_storage', 'picked_up'].includes(to)
  return states.filter(s => !s.met && (all || s.kind === 'retail'))
}

export function describeAddon(s: AddonState): string {
  if (s.kind === 'retail' && s.orderedLbs > 0) {
    return `${s.label}: ${s.orderedLbs} lb ordered, ${s.scannedLbs.toFixed(1)} lb scanned`
  }
  if (s.range && s.orderedLbs > 0) {
    const share = s.scannedLbs / s.orderedLbs
    return `${s.label}: ${s.scannedLbs.toFixed(1)} lb packed of ${s.orderedLbs} lb pre-weight (${pct(share)}, expected ${pct(s.range.lo)}-${pct(s.range.hi)})`
  }
  return `${s.label}: nothing scanned yet`
}

/** The line that goes on the session notes when a packer lets one go short. */
export function addonOverrideNote(name: string, reason: string, shorts: AddonState[], when = new Date()): string {
  const stamp = when.toLocaleString('en-US', { timeZone: 'America/Denver', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  return `[${stamp}] Add-on short, let go by ${name.trim()}: ${shorts.map(describeAddon).join('; ')}. Reason: ${reason.trim()}`
}

export const appendNote = (prev: string | null | undefined, note: string) =>
  prev?.trim() ? `${prev.trim()}\n${note}` : note
