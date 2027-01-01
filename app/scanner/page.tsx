'use client'
import { useEffect, useState, useRef, useCallback, useMemo } from 'react'
import Link from 'next/link'
import { isCureTagNumber, ValueAddJob, type ProcessingInput, type CureTag } from '@/lib/types'
import { CURE_PICKER_PRODUCTS, sourceCutOptions } from '@/lib/cureLoad'
import { isoDate } from '@/lib/dates'
import { addBreadcrumb } from '@/lib/feedbackTelemetry'
import { speciesIcon, speciesFromDescription } from '@/lib/cutSchedule'

import CustomerPicker, { resolveCiScan, type CustomerName } from './CustomerPicker'
import AnimalStart, { type AnimalPick } from './AnimalStart'
import { isCarcassTag } from '@/lib/carcassTag'
import { wedgeOnline, type Wedge } from '@/lib/scaleCallup'
import { weightInName } from '@/lib/label'
import { WHOLE_BOX_PLUS, labelKey, type ScannerProducerSet } from '@/lib/producerLabels'
const C = {
  dark:       '#1A0A04',
  darkBrown:  '#351E0E',
  medBrown:   '#75471B',
  lightBrown: '#A6785A',
  tan:        '#C9A882',
  cream:      '#F2E8D9',
  green:      '#4CAF50',
  red:        '#E53E3E',
  yellow:     '#D97706',
}

// ── PLU → species detection ───────────────────────────────────────────────────
function detectSpecies(plu: string): string {
  const n = parseInt(plu)
  if (isNaN(n)) return ''
  if (n >= 413000)             return 'Wholesale'
  if (n >= 9000 && n <= 11999) return 'Cheese'
  if (n >= 8000 && n <= 8999)  return 'Wild Game'
  if (n >= 4000 && n <= 7999)  return 'Processed'
  if (n >= 3000 && n <= 3999)  return 'Goat'
  if (n >= 2000 && n <= 2999)  return 'Lamb'
  if (n >= 1000 && n <= 1999)  return 'Pork'
  if (n >= 100  && n <= 999)   return 'Beef'
  return ''
}

// ── Barcode decode ─────────────────────────────────────────────────────────────
// Hobart EAN-13 weight-embedded format:
//   [0]     = '2' (weight-embedded prefix)
//   [1–5]   = PLU number (zero-padded, 5 digits)
//   [6]     = flag digit (always '0' on Hobart lb config)
//   [7–11]  = weight in hundredths of a pound  (÷ 100)
//   [12]    = EAN-13 check digit (ignored)
// Example: 2 00114 0 00069 9  →  PLU=114, Weight=0.69 lbs
function decodeBarcode(barcode: string): { plu: string; weightLbs: number } | null {
  if (barcode.length !== 13) return null
  if (!/^\d{13}$/.test(barcode)) return null
  if (barcode[0] !== '2') return null
  const plu    = parseInt(barcode.substring(1, 6), 10)
  const weight = parseInt(barcode.substring(7, 12), 10) / 100
  if (plu <= 0 || weight <= 0) return null
  return { plu: String(plu), weightLbs: weight }
}

// Returns PLU from a Hobart-format barcode even when weight is 0 (box/each products)
function decodePluFromBarcode(barcode: string): string | null {
  if (barcode.length !== 13 || !/^\d{13}$/.test(barcode) || barcode[0] !== '2') return null
  const plu = parseInt(barcode.substring(1, 6), 10)
  return plu > 0 ? String(plu) : null
}

// A produced box's own serial, off a label we printed: CMC + YYMMDD + 4 chars.
// No dashes, which is what separates it from the inbound receiving identifier
// CMC-YYYYMMDD-NNN. Scanning one can only mean the box is being taken apart.
const BOX_SERIAL_RE = /^CMC\d{6}[A-Z0-9]{4}$/i

// baker_storage = hauled to the Baker storage locker — out of our freezer but not
// yet in the customer's hands, and accruing a monthly storage fee.
// ready_to_invoice = packed and in the freezer, waiting on the office to write
// the invoice before the customer is called (Jill, 2026-10-20: "put a place on
// this page to send cards that are ready to invoice, then once I get them
// invoiced I will send them to finished/call"). The crew's ✓ Complete lands
// here; Jill's ✓ Invoiced moves it on to complete, which is the Freezer / call
// list it always was. Our own animals (cmc) are never invoiced, so they skip it.
type SessionStatus = 'scanning' | 'burger' | 'value_add' | 'ready_to_invoice' | 'complete' | 'baker_storage' | 'picked_up'

// 'burger' sits between Scanning and Value Add. AE, 2026-11-02: "Can you make
// a section to send to burger? After cut then send to burger then send to
// value add or complete ... so [the packager] can see which ones need burger
// instead of searching scan sheet." The cuts are packed; the trim is still
// waiting on the grinder. A burger session can be opened and scanned like a
// scanning one, and goes on to Value Add or Complete from there.

/** Two customer names that are the same person, ignoring case and spacing. */
function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  const k = (x: string | null | undefined) => (x ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  return !!k(a) && k(a) === k(b)
}

/** Where a packed session goes when the crew calls it done. */
function finishedStatus(cmc: boolean | null | undefined): SessionStatus {
  return cmc ? 'complete' : 'ready_to_invoice'
}

interface SessionWithStats {
  id:             string | null
  customer_name:  string
  session_date:   string
  status:         SessionStatus
  notes:          string
  box_type?:      BoxType | null
  cmc?:           boolean
  pickup_date?:   string | null
  box_count:      number
  closed_count:   number
  total_weight:   number
  total_cuts:     number
  animals?:       string[]   // carcass input descriptions, e.g. "Beef — Tag 06 (Holdbrook)"
  carcass_weight?: number    // summed hanging weight of the session's carcass inputs
  linked_appointment_id?:         string | null   // the animal it's working (lib/sessionLinks.ts)
  linked_cutting_instruction_id?: string | null
}

interface BoxRecord {
  id:               string
  customer_name:    string
  pack_date:        string
  box_number:       number
  is_closed:        boolean
  is_final:         boolean
  total_weight_lbs: number
  total_cuts:       number
  serial_number?:   string
  box_label?:       string | null
  order_id?:        string | null
}

interface RetailOrderItem {
  id: string; plu_number: string | null; item_name: string
  unit: string; qty_ordered: number; qty_filled: number; notes?: string | null
}
interface RetailOrderLite {
  id: string; customer_name: string; due_date: string; status: string
  fulfillment_type?: string; notes?: string | null
  retail_order_items?: RetailOrderItem[]
}

// A line on the customer's packaging sheet, and what the scale has been told
// answers it.
interface ExpectedLine {
  key:     string
  section: string
  cut:     string
  label:   string
  species: string
  spec:    string
  isGrind: boolean
  writeIn: boolean
  card:    number
}
interface PluLink { species: string; cut_key: string; plu_number: string; item_name: string | null }
// packSpecies vocabulary ('pork', not 'Hog') → the banner over that card's
// lines when two cards share the bench.
const PACK_SPECIES_BANNER: Record<string, string> = {
  beef: '🐄 BEEF CARD', pork: '🐷 HOG CARD', lamb: '🐑 LAMB CARD', goat: '🐐 GOAT CARD',
}
interface ExpectedCard {
  found:   boolean
  via:     string
  name:    string
  cards:   number
  species: string[]
  lines:   ExpectedLine[]
  links:   PluLink[]
  cure:    string[]   // seal-picker products the sheet(s) order, in picker order
  scaleLabels?: string[] // producer labels set on the card(s); empty = house label
}

interface ScanLine {
  id:         string
  box_id:     string
  plu_number: string
  item_name:  string
  weight_lbs: number
  quantity:   number
  created_at?: string   // set by the server; drives the live lbs/hr pace
  barcode?:   string | null   // what the gun read — how Take out finds the exact package
}

/**
 * What the cutting sheet still owes, given every scan in the session. A row
 * whose cut key other rows share stays up until the whole group is covered
 * (see the in-session list below for why). Pure, so the session card's
 * ✓ Complete can run the same check off freshly fetched data instead of
 * waiting for the open session's lists to load.
 */
function stillToPack(card: ExpectedCard | null, scans: ScanLine[]) {
  const lines = card?.lines ?? []
  const keysForPlu = new Map<string, string[]>()
  for (const l of card?.links ?? []) {
    const arr = keysForPlu.get(l.plu_number) ?? []
    arr.push(l.cut_key)
    keysForPlu.set(l.plu_number, arr)
  }
  const packed = new Map<string, number>()
  for (const sc of scans) {
    for (const key of keysForPlu.get(sc.plu_number) ?? []) packed.set(key, (packed.get(key) ?? 0) + 1)
  }
  const totals = new Map<string, number>()
  for (const l of lines) totals.set(l.key, (totals.get(l.key) ?? 0) + 1)
  const out: { line: ExpectedLine; of: number; done: number }[] = []
  for (const l of lines) {
    const of   = totals.get(l.key) ?? 1
    const done = Math.min(packed.get(l.key) ?? 0, of)
    if (done < of) out.push({ line: l, of, done })
  }
  return out
}

/** The still-owed rows as the pack-out prompt lists them. */
function missingLabels(rows: ReturnType<typeof stillToPack>): string[] {
  return rows.map(({ line, of, done }) => of > 1 ? `${line.label} (${done}/${of})` : line.label)
}

// Quarter-aware yield: response from /api/processing/yield when this session
// shares a carcass half (same tag identifier) with other sessions.
interface SharedYield {
  partners:           { customer_name: string; session_date: string; output_lbs: number }[]
  pool_input_lbs:     number
  other_output_lbs:   number
  shared_identifiers: Record<string, string[]>
}

interface LabelFlags { usda_bug: boolean; retail_exempt: boolean; not_for_sale: boolean; not_for_human: boolean }
const DEFAULT_FLAGS: LabelFlags = { usda_bug: true, retail_exempt: false, not_for_sale: false, not_for_human: false }

// Which label printer THIS machine prints to. Unlike box type this is a
// property of the station, not of the session — the packing bench has the 4in
// thermal, Jill's desk has a Brother QL on a 62mm roll — so it's remembered per
// device rather than per session, and the label route reflows to match.
// Charlie, 2026-08-25: "Can a label get optimized for Jill on her brother
// printer so I don't have to buy another shipping label printer?"
type LabelRoll = '4in' | '62mm'
const ROLL_KEY = 'scannerLabelRoll'

// The Hobart HT scales on the shop LAN. Which ones sit at THIS station is a
// per-device setting like the printer width — a station can work a box scale
// AND a packaging scale at once, so it's a set, not a single pick. The crew
// calls them Scale 1/2/3; the number→IP mapping below is a PLACEHOLDER —
// Charlie is confirming which physical scale is which IP, then these three
// `ip` values get set to match (the `name` numbers stay). The IP shows only
// in the hover text.
const SCALE_KEY = 'scannerScaleIps'
const SCALES = [
  { ip: '192.168.1.190', name: '1' },
  { ip: '192.168.1.191', name: '2' },
  { ip: '192.168.1.192', name: '3' },
]
const SCALE_DEFAULT_NAME = 'COWBOY MEAT CO'
const ROLL_LABEL: Record<LabelRoll, string> = { '4in': '4in', '62mm': 'Brother 2.4in' }

// A session's compliance type, picked once up front and sticky for every box
// in it. One of four, never two at once: USDA prints the mark of inspection;
// Retail Exempt prints RETAIL EXEMPT and no mark (the exemption is why the
// product was not inspected — Chris/Charlie, 2026-08-12); Custom (custom-exempt)
// prints NOT FOR SALE; Pet Food prints NOT FOR HUMAN CONSUMPTION and no mark.
// Drives the label mark server-side.
//
// CMC used to sit in this list, with Retail Exempt as a toggle on top. Neither
// fit: a label can't be USDA and retail exempt, and CMC isn't a mark at all —
// it says the product goes back into our own inventory for sale, which can be
// USDA or retail exempt. So CMC is its own checkbox now (Charlie, 2026-09-04:
// "A label cannot have USDA and Retail Exempt… CMC being like a standalone
// checkbox").
type BoxType = 'USDA' | 'Retail Exempt' | 'Custom' | 'Pet Food'
const BOX_TYPES: BoxType[] = ['USDA', 'Retail Exempt', 'Custom', 'Pet Food']
// Sessions typed before the split can still carry 'CMC' on the record — that
// was an inspected, for-sale box, so it reads as USDA.
function normalizeBoxType(t: string | null | undefined): BoxType {
  return (BOX_TYPES as string[]).includes(t ?? '') ? (t as BoxType) : 'USDA'
}
// Every label flag follows from the type.
function flagsForType(t: BoxType, prev: LabelFlags): LabelFlags {
  return {
    ...prev,
    usda_bug:      t === 'USDA',
    retail_exempt: t === 'Retail Exempt',
    not_for_sale:  t === 'Custom',
    not_for_human: t === 'Pet Food',
  }
}
// What each type does to the label, in one line — used by both pickers.
const BOX_TYPE_HELP: Record<BoxType, string> = {
  USDA:            'USDA — labels print the USDA mark of inspection.',
  'Retail Exempt': 'Retail exempt — labels print RETAIL EXEMPT and no USDA mark.',
  Custom:          'Custom-exempt — labels print NOT FOR SALE.',
  'Pet Food':      'Animal food — labels print NOT FOR HUMAN CONSUMPTION and no USDA mark.',
}
const CMC_HELP = 'CMC — this product goes back into our own inventory for sale. Ownership, not a mark: it can be USDA or retail exempt.'

const LBL: React.CSSProperties = {
  display: 'block', fontSize: '0.68rem', color: C.lightBrown,
  textTransform: 'uppercase', letterSpacing: '0.12em', marginBottom: '0.3rem',
}
const INPUT: React.CSSProperties = {
  width: '100%', background: 'rgba(255,255,255,0.07)',
  border: '1px solid rgba(166,120,90,0.4)', borderRadius: 4,
  padding: '0.75rem', color: C.cream, fontSize: '1.1rem',
  outline: 'none', boxSizing: 'border-box',
}

// ── Packout report builder ─────────────────────────────────────────────────────
// One shared builder for both report buttons. Produces a 3-page print report that
// mirrors the Excel workbook: Packout Slip (every package), By Box (items per box),
// and Weight Summary (items totalled across all boxes + a pie chart).
const PIE_COLORS = [
  '#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E',
  '#636363', '#997300', '#255E91', '#43682B', '#698ED0', '#F1975A', '#B7B7B7', '#FFCD33',
  '#7CAFDD', '#8CC168', '#327DC2', '#C6600C',
]

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function fmtDue(iso: string): string {
  if (!iso) return '—'
  return new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// Hanging weight for the Weight Summary (Jill, 2026-09-17): the carcass tags
// scanned into the session — the same sum the session list shows. A half that
// other sessions also pull from (quarters) would read as a half-sized yield on
// this customer's slip, so a shared carcass prints its weight but no yield.
interface CarcassSummary { hangingLbs: number; shared: boolean }

async function loadCarcassSummary(cust: string, dt: string): Promise<CarcassSummary | null> {
  try {
    const q = `customer_name=${encodeURIComponent(cust)}&session_date=${dt}`
    const [inputs, pool] = await Promise.all([
      fetch(`/api/processing/inputs?${q}`).then(r => r.json()),
      fetch(`/api/processing/yield?${q}`).then(r => r.json()).catch(() => null),
    ])
    const hangingLbs = (Array.isArray(inputs) ? inputs as ProcessingInput[] : [])
      .filter(i => i.input_type === 'carcass')
      .reduce((t, i) => t + (Number(i.weight_lbs) || 0), 0)
    return hangingLbs > 0 ? { hangingLbs, shared: !!pool?.shared } : null
  } catch { return null }
}

function buildPackoutHTML(
  customer: string,
  dateISO: string,
  sortedBoxes: BoxRecord[],
  allScans: (ScanLine & { boxNum: number })[],
  cureTags: CureTag[] = [],
  carcass: CarcassSummary | null = null,
): string {
  const dateStr   = new Date(dateISO + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
  const grandLbs  = allScans.reduce((t, sc) => t + (Number(sc.weight_lbs) || 0), 0)
  const grandPkgs = allScans.length
  const boxCount  = sortedBoxes.length

  // ── Page 1: Packout Slip — every individual package ──
  const lineRows = allScans.map((sc, i) => `
      <tr class="${i % 2 === 0 ? 'even' : 'odd'}">
        <td class="num">${i + 1}</td>
        <td>${esc(sc.item_name || `PLU ${sc.plu_number}`)}</td>
        <td class="num mono">${esc(sc.plu_number)}</td>
        <td class="num mono">${(Number(sc.weight_lbs) || 0).toFixed(2)}</td>
        <td class="num">${sc.boxNum}</td>
      </tr>`).join('')

  // ── Page 2: By Box — items aggregated within each box ──
  const byBox = sortedBoxes.map(box => {
    const boxScans = allScans.filter(sc => sc.boxNum === box.box_number)
    const agg: Record<string, { weight: number; pieces: number }> = {}
    for (const sc of boxScans) {
      const key = sc.item_name || `PLU ${sc.plu_number}`
      if (!agg[key]) agg[key] = { weight: 0, pieces: 0 }
      agg[key].weight += Number(sc.weight_lbs) || 0
      agg[key].pieces += sc.quantity ?? 1
    }
    const rows   = Object.entries(agg).sort((a, b) => b[1].weight - a[1].weight)
    const boxLbs = boxScans.reduce((t, sc) => t + (Number(sc.weight_lbs) || 0), 0)
    const boxPcs = boxScans.reduce((t, sc) => t + (sc.quantity ?? 1), 0)
    const itemRows = rows.map(([name, v]) => `
        <tr>
          <td>${esc(name)}</td>
          <td class="num">${v.pieces}</td>
          <td class="num mono">${v.weight.toFixed(2)}</td>
        </tr>`).join('')
    return `
    <div class="box-block">
      <div class="box-head">Box ${box.box_number}${box.is_final ? ' ★' : ''}${box.box_label ? ` &nbsp;—&nbsp; ${esc(box.box_label)}` : ''}</div>
      <table>
        <thead><tr><th>Item Name</th><th class="num"># Pieces</th><th class="num">Weight (lbs)</th></tr></thead>
        <tbody>${itemRows}
        <tr class="subtotal"><td>Box ${box.box_number} total</td><td class="num">${boxPcs}</td><td class="num mono">${boxLbs.toFixed(2)}</td></tr>
        </tbody>
      </table>
    </div>`
  }).join('')

  // ── Page 3: Weight Summary — items totalled across all boxes + pie chart ──
  const summaryMap: Record<string, { weight: number; pieces: number }> = {}
  for (const sc of allScans) {
    const key = sc.item_name || `PLU ${sc.plu_number}`
    if (!summaryMap[key]) summaryMap[key] = { weight: 0, pieces: 0 }
    summaryMap[key].weight += Number(sc.weight_lbs) || 0
    summaryMap[key].pieces += sc.quantity ?? 1
  }
  const summary       = Object.entries(summaryMap).sort((a, b) => b[1].weight - a[1].weight)
  const summaryTotal  = summary.reduce((t, [, v]) => t + v.weight, 0) || 1
  const summaryPieces = summary.reduce((t, [, v]) => t + v.pieces, 0)

  const summaryRows = summary.map(([name, v], i) => `
      <tr class="${i % 2 === 0 ? 'even' : 'odd'}">
        <td><span class="swatch" style="background:${PIE_COLORS[i % PIE_COLORS.length]}"></span>${esc(name)}</td>
        <td class="num mono">${v.weight.toFixed(2)}</td>
        <td class="num">${v.pieces}</td>
        <td class="num">${((v.weight / summaryTotal) * 100).toFixed(1)}%</td>
      </tr>`).join('')

  // Hand-drawn SVG pie (no charting dependency) — slices start at 12 o'clock.
  const cx = 150, cy = 150, r = 130
  let angle = -Math.PI / 2
  let slices = ''
  let labels = ''
  summary.forEach(([, v], i) => {
    const frac  = v.weight / summaryTotal
    const start = angle
    const end   = angle + frac * Math.PI * 2
    angle = end
    const color = PIE_COLORS[i % PIE_COLORS.length]
    if (summary.length === 1) {
      slices += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`
    } else {
      const large = end - start > Math.PI ? 1 : 0
      const x1 = cx + r * Math.cos(start), y1 = cy + r * Math.sin(start)
      const x2 = cx + r * Math.cos(end),   y2 = cy + r * Math.sin(end)
      slices += `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" stroke="#fff" stroke-width="1.5"/>`
    }
    if (frac >= 0.03) {
      const mid = (start + end) / 2
      const lx  = cx + r * 0.62 * Math.cos(mid)
      const ly  = cy + r * 0.62 * Math.sin(mid)
      labels += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="12" font-weight="bold" fill="#fff">${(frac * 100).toFixed(0)}%</text>`
    }
  })
  const pieSvg = `<svg width="300" height="300" viewBox="0 0 300 300" xmlns="http://www.w3.org/2000/svg">${slices}${labels}</svg>`

  // Hanging weight + yield under the summary total. Pieces still in cure
  // aren't in a box yet, so the yield says so rather than reading short.
  const inCure = cureTags.filter(t => t.status !== 'done').length
  const yieldBlock = carcass ? `
  <table class="yield-table">
    <tbody>
      <tr><td>Hanging Weight</td><td class="num mono">${carcass.hangingLbs.toFixed(2)} lbs</td></tr>
      <tr><td>Packed Weight</td><td class="num mono">${grandLbs.toFixed(2)} lbs</td></tr>
      <tr class="total-row"><td>Yield</td><td class="num mono">${carcass.shared ? '—' : `${((grandLbs / carcass.hangingLbs) * 100).toFixed(1)}%`}</td></tr>
    </tbody>
  </table>
  <div class="yield-note">${carcass.shared
    ? 'Carcass shared with another order — yield is not shown for one share.'
    : `Packed weight ÷ hanging weight.${inCure ? ` Does not include ${inCure} piece${inCure === 1 ? '' : 's'} still in cure.` : ''}`}</div>` : ''

  // ── Cured & Smoked — seal-tagged pieces riding through the cure cooler ──
  // On the slip so the customer's cutout tells the whole story: what's still
  // in cure isn't missing, it's coming.
  const cureSection = cureTags.length ? `
  <div class="cure-head">Cured &amp; Smoked — seal-tagged pieces</div>
  <table>
    <thead><tr><th>Product</th><th class="num">Seal #</th><th class="num">Weight In (lbs)</th><th>Status</th></tr></thead>
    <tbody>${cureTags.map((t, i) => `
      <tr class="${i % 2 === 0 ? 'even' : 'odd'}">
        <td>${esc(t.product)}</td>
        <td class="num mono">${esc(t.tag_number)}</td>
        <td class="num mono">${t.weight_lbs != null ? Number(t.weight_lbs).toFixed(2) : '—'}</td>
        <td>${t.status === 'done'
          ? `✓ Done${t.completed_at ? ` — ${fmtDue(t.completed_at.slice(0, 10))}` : ''}`
          : `🧂 In cure since ${fmtDue(t.session_date ?? t.created_at.slice(0, 10))}`}</td>
      </tr>`).join('')}
    </tbody>
  </table>` : ''

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>CMC Packout — ${esc(customer)} — ${dateISO}</title>
<style>
  @page { size: letter portrait; margin: 0.75in }
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body { font-family: Arial, sans-serif; color: #000; font-size: 10pt }
  .page { page-break-after: always }
  .page:last-child { page-break-after: auto }
  .hdr { text-align: center; margin-bottom: 14px }
  .company { font-size: 16pt; font-weight: bold; letter-spacing: 0.06em; text-transform: uppercase }
  .sub { font-size: 10pt; color: #555; margin-top: 1px }
  .title { font-size: 13pt; font-weight: bold; letter-spacing: 0.14em; text-transform: uppercase; margin-top: 8px; border-top: 2pt solid #000; border-bottom: 2pt solid #000; padding: 5px 0 }
  .cust { display: flex; justify-content: space-between; margin: 10px 0 12px; font-size: 10.5pt }
  table { width: 100%; border-collapse: collapse; font-size: 9.5pt }
  th { font-size: 8pt; text-transform: uppercase; letter-spacing: 0.08em; border-bottom: 1.5pt solid #000; padding: 5px 6px; text-align: left }
  th.num, td.num { text-align: right }
  td { padding: 3.5px 6px }
  tr.even { background: #fff }
  tr.odd  { background: #f7f7f7 }
  .mono { font-family: 'Courier New', monospace }
  .total-row td { border-top: 1.5pt solid #000; font-weight: bold; padding: 5px 6px; font-size: 10.5pt }
  .box-line { margin-top: 8px; font-size: 9.5pt; color: #444 }
  .ack { margin-top: 28px; border-top: 1px solid #ccc; padding-top: 12px }
  .ack-title { font-weight: bold; font-size: 10pt; margin-bottom: 10px }
  .sig-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px 30px; margin-top: 6px }
  .sig-line { border-bottom: 1px solid #000; padding-top: 22px; font-size: 9pt; color: #555 }
  .section-title { font-size: 12pt; font-weight: bold; letter-spacing: 0.1em; text-transform: uppercase }
  .box-block { margin-bottom: 16px; page-break-inside: avoid }
  .box-head { font-size: 10.5pt; font-weight: bold; margin-bottom: 4px }
  tr.subtotal td { border-top: 1pt solid #999; font-weight: bold }
  .swatch { display: inline-block; width: 9px; height: 9px; margin-right: 6px; border: 0.5pt solid #999; vertical-align: middle }
  .summary-wrap { display: flex; gap: 24px; align-items: flex-start; margin-top: 12px }
  .cure-head { font-size: 10.5pt; font-weight: bold; letter-spacing: 0.06em; text-transform: uppercase; margin: 16px 0 4px; border-top: 1px solid #ccc; padding-top: 12px }
  .pie-box { flex-shrink: 0; text-align: center }
  .pie-cap { font-size: 9.5pt; font-weight: bold; margin-bottom: 6px }
  .summary-table { flex: 1 }
  .yield-table { margin-top: 18px; font-size: 10.5pt }
  .yield-table td { padding: 4px 6px }
  .yield-note { margin-top: 4px; font-size: 8.5pt; color: #555 }
</style></head><body>

<div class="page">
  <div class="hdr">
    <div class="company">Cowboy Meat Company</div>
    <div class="sub">Forsyth, Montana &nbsp;·&nbsp; cowboymeats.com</div>
    <div class="title">Packout Slip</div>
  </div>
  <div class="cust">
    <span><strong>Customer:</strong> &nbsp;${esc(customer)}</span>
    <span><strong>Date:</strong> &nbsp;${dateStr}</span>
  </div>
  <table>
    <thead><tr><th class="num">#</th><th>Item Name</th><th class="num">PLU</th><th class="num">Weight (lbs)</th><th class="num">Box #</th></tr></thead>
    <tbody>${lineRows}
      <tr class="total-row"><td colspan="3">TOTAL &nbsp;—&nbsp; ${grandPkgs} item${grandPkgs !== 1 ? 's' : ''}</td><td class="num mono">${grandLbs.toFixed(2)}</td><td></td></tr>
    </tbody>
  </table>
  <div class="box-line">${boxCount} box${boxCount !== 1 ? 'es' : ''} total</div>
  ${cureSection}
  <div class="ack">
    <div class="ack-title">Customer Acknowledgement &nbsp;—&nbsp; I confirm receipt of all products listed above.</div>
    <div class="sig-grid">
      <div class="sig-line">Signature</div>
      <div class="sig-line">Date</div>
      <div class="sig-line">Print Name</div>
      <div class="sig-line">Phone</div>
    </div>
  </div>
</div>

<div class="page">
  <div class="hdr"><div class="company">Cowboy Meat Company</div><div class="title">By Box</div></div>
  <div class="cust"><span><strong>Customer:</strong> &nbsp;${esc(customer)}</span><span><strong>Date:</strong> &nbsp;${dateStr}</span></div>
  ${byBox}
</div>

<div class="page">
  <div class="hdr"><div class="company">Cowboy Meat Company</div><div class="title">Weight Summary</div></div>
  <div class="cust"><span><strong>Customer:</strong> &nbsp;${esc(customer)}</span><span><strong>Date:</strong> &nbsp;${dateStr}</span></div>
  <div class="summary-wrap">
    <div class="pie-box">
      <div class="pie-cap">Weight Distribution — ${esc(customer)}</div>
      ${pieSvg}
    </div>
    <div class="summary-table">
      <table>
        <thead><tr><th>Item Name</th><th class="num">Total Weight (lbs)</th><th class="num"># of Pieces</th><th class="num">%</th></tr></thead>
        <tbody>${summaryRows}
          <tr class="total-row"><td>TOTAL</td><td class="num mono">${grandLbs.toFixed(2)}</td><td class="num">${summaryPieces}</td><td class="num">100%</td></tr>
        </tbody>
      </table>
      ${yieldBlock}
    </div>
  </div>
</div>

<script>window.onload = () => window.print()</script>
</body></html>`
}

// The open smokehouse job wearing a seal, or null. Snack sticks and the like
// go into the house under the same numbered seals the cure cooler uses, so a
// seal scanned here may be a job's rather than a ham's (lib/valueAddLoads.ts).
async function smokehouseJobBySeal(tagNumber: string): Promise<ValueAddJob | null> {
  try {
    const r = await fetch(`/api/value-add?seal=${encodeURIComponent(tagNumber)}`)
    const j = await r.json()
    return j && j.id ? j as ValueAddJob : null
  } catch { return null }
}

// ── Keeping the packing computers in step ─────────────────────────────────────
// Every computer used to load its session list once and keep it, so a card moved
// on one stayed put on the others (CRG, 2026-12-29). The list and the open
// session's boxes now re-read themselves on this beat.
const SYNC_MS = 15_000

// Every save this page makes goes through here, by standing in for the global
// fetch in this file. A background refresh has to know a save is on its way: an
// answer read before the save and applied after it would put the old status, or
// a box just closed, back on the screen. Counting here covers the scans, boxes
// and moves alike, including any added later.
const saves = {
  seq: 0,                            // goes up when a save starts and again when it ends
  open: new Set<{ at: number }>(),
  // A save that never answers can't hold the refresh off for good.
  busy: () => [...saves.open].some(x => Date.now() - x.at < 30_000),
}
const fetch: typeof globalThis.fetch = async (input, init) => {
  if ((init?.method ?? 'GET').toUpperCase() === 'GET') return globalThis.fetch(input, init)
  const mine = { at: Date.now() }
  saves.seq++
  saves.open.add(mine)
  try { return await globalThis.fetch(input, init) }
  finally { saves.open.delete(mine); saves.seq++ }
}

const STATUS_NAME: Record<SessionStatus, string> = {
  scanning: 'Scanning', burger: 'Burger', value_add: 'Value Add', ready_to_invoice: 'Ready to Invoice',
  complete: 'Freezer', baker_storage: 'Baker Storage', picked_up: 'Picked Up',
}

/** What a box tab and the box bar show. Two reads that agree here are the same box. */
const boxFace = (b: BoxRecord) => JSON.stringify([
  b.id, b.box_number, !!b.is_closed, !!b.is_final, b.box_label ?? '', b.order_id ?? '',
  Number(b.total_weight_lbs) || 0, Number(b.total_cuts) || 0,
])

/** The packer is typing somewhere a refresh could disturb: a weight, a name, a date. */
function typingIn(el: Element | null, scanBar: Element | null): boolean {
  if (!el || el === scanBar) return false
  if (el.tagName === 'INPUT') return !['checkbox', 'radio', 'button'].includes((el as HTMLInputElement).type)
  return el.tagName === 'TEXTAREA'
}

export default function ScannerPage() {
  // ── PLU cache ────────────────────────────────────────────────────────────────
  const [pluMap,    setPluMap]    = useState<Record<string, string>>({})
  // Deleted PLUs still resident on the Hobart (imports merge — deletions never
  // propagate to the scale), kept so a scan resolves to a name + warning
  // instead of "Unknown Item".
  const [retiredPluMap, setRetiredPluMap] = useState<Record<string, string>>({})
  const [pluLoaded, setPluLoaded] = useState(false)
  // Names the office has already used, offered when a session is opened so the
  // floor's shorthand stops forking off the cut sheet. See CustomerPicker.
  const [custNames, setCustNames] = useState<CustomerName[]>([])
  const [custAliases, setCustAliases] = useState<{ alias: string; expands_to: string }[]>([])

  // ── Session ──────────────────────────────────────────────────────────────────
  const [customer, setCustomer] = useState('')
  // Opening an existing session overwrites this with THAT session's date, and
  // the New Session form's Pack Date reads the same value — so starting a new
  // session after looking at an old one silently inherited the old date. Three
  // CMC beef sessions cut on 8/20–8/21 were filed under 8/13 that way (Jill,
  // 2026-08-21). openNewSession() below puts it back to today.
  const [date,     setDate]     = useState(isoDate())
  const [started,  setStarted]  = useState(false)
  // Inline rename of the open session's customer (header)
  const [editingName, setEditingName] = useState(false)
  const [nameDraft,   setNameDraft]   = useState('')
  const [renameBusy,  setRenameBusy]  = useState(false)

  // ── Boxes / scans ────────────────────────────────────────────────────────────
  const [boxes,     setBoxes]     = useState<BoxRecord[]>([])
  const [activeBox, setActiveBox] = useState<BoxRecord | null>(null)
  const [scans,     setScans]     = useState<ScanLine[]>([])   // newest first

  // ── Retail orders (to tie a box back to an order) ────────────────────────────
  const [orders,          setOrders]          = useState<RetailOrderLite[]>([])
  const [showOrderPicker, setShowOrderPicker] = useState(false)
  const loadOrders = useCallback(async () => {
    try {
      const res  = await fetch('/api/orders')
      const data = await res.json()
      // Open orders only — anything not yet fulfilled can still be packed against.
      setOrders(Array.isArray(data) ? (data as RetailOrderLite[]).filter(o => o.status !== 'fulfilled') : [])
    } catch { setOrders([]) }
  }, [])

  // ── Scan input ───────────────────────────────────────────────────────────────
  const [scanValue,   setScanValue]   = useState('')
  const [flash,       setFlash]       = useState<'ok' | 'warn' | 'bad' | null>(null)
  const [lastItem,    setLastItem]    = useState('')
  const [lastKind,    setLastKind]    = useState<'ok' | 'warn' | 'bad'>('ok')   // icon/color for lastItem after the flash fades
  // A label the browser refused to open in a new tab — see openPrintWindow.
  const [labelUrl,    setLabelUrl]    = useState<string | null>(null)
  const [processing,  setProcessing]  = useState(false)
  const [labelFlags,  setLabelFlags]  = useState<LabelFlags>(DEFAULT_FLAGS)
  // Session box type — declared up front, sticky for every box in the session.
  const [boxType,     setBoxType]     = useState<BoxType>('USDA')
  // CMC — ours, going back into inventory for sale. Ownership beside the type,
  // not one of its values; sticky on the session like the type.
  const [cmc,         setCmc]         = useState(false)
  // Per-device, so it can't be read during SSR — starts at the 4in bench
  // printer and picks up this station's own setting after mount.
  const [labelRoll,   setLabelRoll]   = useState<LabelRoll>('4in')
  useEffect(() => {
    try { if (window.localStorage.getItem(ROLL_KEY) === '62mm') setLabelRoll('62mm') } catch { /* private mode */ }
  }, [])
  function pickLabelRoll(r: LabelRoll) {
    setLabelRoll(r)
    try { window.localStorage.setItem(ROLL_KEY, r) } catch { /* private mode */ }
  }

  // This station's scales + pushing the customer's name into their store-name
  // lines. The kiosk agent serves each request over the LAN (~2s); one request
  // per scale, so the agent needs no notion of a station.
  const [scaleIps,         setScaleIps]         = useState<string[]>([])
  const [scaleNameBusy,    setScaleNameBusy]    = useState(false)
  const [scaleNameStatus,  setScaleNameStatus]  = useState('')
  useEffect(() => {
    try {
      const v = JSON.parse(window.localStorage.getItem(SCALE_KEY) ?? '[]')
      if (Array.isArray(v)) setScaleIps(v.filter(ip => SCALES.some(s => s.ip === ip)))
    } catch { /* private mode / bad json */ }
  }, [])
  function toggleScale(ip: string) {
    setScaleNameStatus('')
    setScaleIps(prev => {
      const next = prev.includes(ip) ? prev.filter(x => x !== ip) : [...prev, ip]
      try { window.localStorage.setItem(SCALE_KEY, JSON.stringify(next)) } catch { /* private mode */ }
      return next
    })
  }
  async function pushStoreName(name: string) {
    if (!scaleIps.length || scaleNameBusy) return
    const upper = name.toUpperCase()
    setScaleNameBusy(true)
    setScaleNameStatus('⏳ sending…')
    try {
      const ids: string[] = []
      for (const ip of scaleIps) {
        const res = await fetch('/api/scale-push', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ kind: 'store_name', payload: { ip, store_name: upper }, requested_by: 'scanner' }),
        })
        const d = await res.json()
        if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`)
        if (d.request?.id) ids.push(d.request.id)
      }
      const pending = new Set(ids)
      for (let i = 0; i < 12 && pending.size; i++) {
        await new Promise(r => setTimeout(r, 1500))
        const rows = await fetch('/api/scale-push').then(r => r.json()).catch(() => [])
        for (const row of (Array.isArray(rows) ? rows : []) as { id: string; status?: string; result?: { scales?: { ip?: string; error?: string; asleep?: boolean }[] } }[]) {
          if (!pending.has(row.id)) continue
          if (row.status === 'done') pending.delete(row.id)
          if (row.status === 'error') {
            const s = row.result?.scales?.[0]
            const who = SCALES.find(x => x.ip === s?.ip)?.name ?? s?.ip ?? 'scale'
            setScaleNameStatus(`❌ ${who}: ${s?.asleep ? 'asleep — wake it and retry' : s?.error ?? 'failed'}`)
            setScaleNameBusy(false); return
          }
        }
      }
      setScaleNameStatus(pending.size
        ? '⚠️ no answer from the kiosk agent'
        : `✓ ${scaleIps.length > 1 ? `${scaleIps.length} scales print` : 'scale prints'} ${upper}`)
    } catch (e) {
      setScaleNameStatus(`❌ ${e instanceof Error ? e.message : 'failed'}`)
    }
    setScaleNameBusy(false)
  }

  // ── Inputs ───────────────────────────────────────────────────────────────────
  const [inputs,       setInputs]       = useState<ProcessingInput[]>([])
  const [showInputs,   setShowInputs]   = useState(false)
  const [newInputDesc,  setNewInputDesc]  = useState('')
  const [newInputWt,    setNewInputWt]    = useState('')
  const [newInputNotes, setNewInputNotes] = useState('')
  const [newInputType,  setNewInputType]  = useState<'raw' | 'premade' | 'carcass'>('raw')
  const [addingInput,   setAddingInput]   = useState(false)

  // ── Weight entry modal (box products with no embedded weight) ────────────────
  const [weightModal, setWeightModal] = useState<{ plu: string; itemName: string; labelWarn?: string | null } | null>(null)
  // Take out: while it's on, a package scanned at the open box comes OUT of it
  // instead of going in — no hunting down the line to tap × (Charlie,
  // 2026-09-27). Always for one box: it switches off when the box changes or closes.
  const [takeOut, setTakeOut] = useState(false)
  const takeOutRef = useRef(false)
  useEffect(() => { takeOutRef.current = takeOut }, [takeOut])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- a different box always starts in Add
  useEffect(() => { setTakeOut(false) }, [activeBox?.id, activeBox?.is_closed])
  const [weightEntry, setWeightEntry] = useState('')
  const weightInputRef = useRef<HTMLInputElement>(null)

  // ── Cure tag intake ──────────────────────────────────────────────────────────
  // Numbered tamper seals zip-tied to hams/bacons headed to the cure cooler.
  // A scanned seal number (7 digits, leading zero) opens the product picker;
  // the piece leaves with the customer's name riding on the tag.
  const [cureModal,   setCureModal]   = useState<{ tagNumber: string; existing: CureTag | null } | null>(null)
  const [cureProduct, setCureProduct] = useState<string | null>(null)
  // The picker leads with the card's own products; this opens the full list.
  const [cureShowAll, setCureShowAll] = useState(false)
  // Which primal a bacon came off. Asked at the gun, where the person is
  // holding the piece — a day later on the In Cure board it is a memory test
  // (Jill, 2026-09-14: six identical bacon seals on one customer).
  const [cureSource,  setCureSource]  = useState<string | null>(null)
  const [cureWeight,  setCureWeight]  = useState('')
  const [cureSaving,  setCureSaving]  = useState(false)
  // The server counted this piece against the sheet and it's one more than the
  // sheet orders (or the sheet never ordered it). The person holding the piece
  // decides — "Tag anyway" resends with force (Charlie, 2026-09-01).
  const [cureWarn,    setCureWarn]    = useState<{ product: string; expected: number; have: number; kind: string } | null>(null)
  // The cutting instruction the open session was scanned in under — set by a
  // CI-xxxxxxxx card scan, cleared whenever a session opens any other way.
  // Every cure seal saved while it's set links to that exact sheet.
  const sessionCiRef = useRef<string | null>(null)
  // Where the weight in the box came from, so the floor can see the difference
  // between a number somebody scanned and a number somebody typed.
  const [cureWeighSrc, setCureWeighSrc] = useState<'scale' | 'typed' | null>(null)
  // The modal is open — read by doScan, which otherwise sends a Hobart label
  // straight into the open box.
  const cureModalRef = useRef<{ tagNumber: string; existing: CureTag | null } | null>(null)
  useEffect(() => { cureModalRef.current = cureModal }, [cureModal])

  // A weight label read while a seal is open belongs to that seal. The gun's
  // digits land in whichever field has focus, so the same 13 digits have to be
  // caught in the weight box itself as well as on the scan path.
  function applyCureWeightInput(raw: string) {
    const digits = raw.replace(/\D/g, '')
    if (digits.length >= 13) {
      const d = decodeBarcode(digits.slice(0, 13))
      if (d) {
        setCureWeight(d.weightLbs.toFixed(2))
        setCureWeighSrc('scale')
        return
      }
    }
    setCureWeight(raw)
    setCureWeighSrc(raw ? 'typed' : null)
  }

  // ── Session management ─────────────────────────────────��──────────────────────
  const [sessions,         setSessions]         = useState<SessionWithStats[]>([])
  const [sessionsLoading,  setSessionsLoading]  = useState(true)
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null)
  const [currentStatus,    setCurrentStatus]    = useState<SessionStatus>('scanning')
  const [showNewForm,      setShowNewForm]      = useState(false)
  // The animal New Session was started from — carries its appointment and cut
  // card onto the session, so the typed name is only a label (2026-09-13).
  const [newPick,          setNewPick]          = useState<AnimalPick | null>(null)
  const [newPickCode,      setNewPickCode]      = useState<string | null>(null)
  // "Not an animal — retail / repack": the one way to start on a typed name.
  const [retailMode,       setRetailMode]       = useState(false)
  const [sessionLinked,    setSessionLinked]    = useState(false)
  const carcassHomeRef = useRef<((code: string) => void) | null>(null)
  const [showAllFreezer,   setShowAllFreezer]   = useState(false)
  const [showAllBaker,     setShowAllBaker]     = useState(false)
  const [showAllPickedUp,  setShowAllPickedUp]  = useState(false)
  const [sessionQuery,     setSessionQuery]     = useState('')
  // /pipeline sends an account here as ?q= — open with the session list searched to it.
  useEffect(() => { const v = new URLSearchParams(window.location.search).get('q'); if (v) setSessionQuery(v) }, [])
  const [statusFilter,     setStatusFilter]     = useState<SessionStatus | 'all'>('all')
  const [sharedYield,      setSharedYield]      = useState<SharedYield | null>(null)
  const [expected,     setExpected]     = useState<ExpectedCard | null>(null)
  const [sessionScans, setSessionScans] = useState<ScanLine[]>([])
  const [linkingPlu,   setLinkingPlu]   = useState<{ plu: string; name: string } | null>(null)
  const [mergeSource,      setMergeSource]      = useState<SessionWithStats | null>(null)
  const [mergeBusy,        setMergeBusy]        = useState(false)

  // A move that didn't save. Stays up until the next one that does, or ✕.
  const [notSaved,         setNotSaved]         = useState('')
  // The code of the list on screen (x-list-version); null asks for the whole list.
  const listVersion = useRef<string | null>(null)
  // List reads are numbered so a slow one can't land on top of a newer one.
  const listAsked   = useRef(0)
  const listShown   = useRef(0)
  const listDueAt   = useRef(0)
  const boxesDueAt  = useRef(0)
  // The session on screen, for answers that arrive after someone has moved on.
  const openKeyRef  = useRef('')
  const statusRef   = useRef<SessionStatus>('scanning')
  // Set when a refresh, not the packer, changed the box on screen.
  const quietBox    = useRef(false)

  // Where the crew was in the session list when they opened a session. Opening
  // one swaps the whole screen out, so coming back landed at the top and the
  // hunt for where you'd been started over (Charlie, 2026-08-06).
  const listScrollY = useRef(0)
  const restoreList = useRef(false)
  // One + Box at a time: a double-tap used to post two boxes with the same
  // number before the first had come back (Manning Roofing, 2026-08-28).
  const addBoxInFlight = useRef(false)

  // Every way into a session goes through here, so the spot in the list is
  // always taken before the screen changes.
  function enterSession() {
    listScrollY.current = window.scrollY
    boxesDueAt.current = Date.now() + SYNC_MS   // the boxes are about to be read anyway
    setStarted(true)
  }

  // ── Box reassignment (right-click a box tab) ─────────────────────────────────
  const [boxMenu,          setBoxMenu]          = useState<{ box: BoxRecord; x: number; y: number } | null>(null)
  const [reassignBox,      setReassignBox]      = useState<BoxRecord | null>(null)
  const [reassignBusy,     setReassignBusy]     = useState(false)
  const [reassignNewName,  setReassignNewName]  = useState('')
  // ── Merging one box into another (same session) ──────────────────────────────
  const [mergeBox,         setMergeBox]         = useState<BoxRecord | null>(null)
  const [boxMergeBusy,     setBoxMergeBusy]     = useState(false)

  // ── Starting a session from a box serial (New Session ▾ → Repack boxes) ──────
  const [newMenu,          setNewMenu]          = useState(false)
  const [showRepackStart,  setShowRepackStart]  = useState(false)
  const [repackSerial,     setRepackSerial]     = useState('')
  const [repackPeek,       setRepackPeek]       = useState<BoxRecord | null>(null)
  const [repackStartErr,   setRepackStartErr]   = useState('')
  const [repackStartBusy,  setRepackStartBusy]  = useState(false)

  const scanRef       = useRef<HTMLInputElement>(null)
  // Stable refs so event listeners don't go stale
  const activeBoxRef  = useRef<BoxRecord | null>(null)
  const pluMapRef     = useRef<Record<string, string>>({})
  const retiredPluRef = useRef<Record<string, string>>({})
  const processingRef = useRef(false)
  const unpackingRef  = useRef(false)
  const scansRef      = useRef<ScanLine[]>([])
  const startedRef    = useRef(false)
  const inputsRef     = useRef<ProcessingInput[]>([])
  const boxesRef      = useRef<BoxRecord[]>([])
  const unpackBoxRef  = useRef<((serial: string) => void) | null>(null)
  // A box label scanned anywhere opens Edit Box on that box (Charlie, 2026-09-27).
  const editBoxScanRef = useRef<((serial: string) => void) | null>(null)
  const takeOutScanRef = useRef<((raw: string) => Promise<void>) | null>(null)
  // The scan bar's buffer, mirrored synchronously. The gun fires faster than
  // React re-renders, so the DOM input's value can't be trusted to hold what
  // has already been typed — this ref is what the next character appends to.
  const scanValueRef  = useRef('')
  const applyScanRef  = useRef<((raw: string) => void) | null>(null)
  // Tray-seal capture when nothing is open to scan into. Digits buffer here
  // and Enter (the gun's suffix) fires the packaging jump.
  const sealBufRef      = useRef('')
  const traySealRef     = useRef<((tagNumber: string) => void) | null>(null)
  const traySealBusyRef = useRef(false)
  // Packing-slip barcode (CI-xxxxxxxx) scanned with nothing focused — same
  // ref pattern as the tray seal, same reason.
  const ciScanRef       = useRef<((raw: string) => void) | null>(null)

  activeBoxRef.current  = activeBox
  pluMapRef.current     = pluMap
  retiredPluRef.current = retiredPluMap
  processingRef.current = processing
  scansRef.current      = scans
  startedRef.current    = started
  inputsRef.current     = inputs
  boxesRef.current      = boxes
  openKeyRef.current    = started ? `${customer}|${date}` : ''
  statusRef.current     = currentStatus
  unpackBoxRef.current  = unpackBox
  editBoxScanRef.current = openEditBoxFor
  takeOutScanRef.current = takeOutScan
  applyScanRef.current  = applyScanInput
  traySealRef.current   = handleTraySeal
  ciScanRef.current     = handleCiScan

  // Every write to the scan bar goes through here so the ref and the state can
  // never disagree about what is in it.
  function setScan(v: string) {
    scanValueRef.current = v
    setScanValue(v)
  }

  // ── Load sessions list ───────────────────────────────────────────────────���───
  // A refresh keeps the list on screen. Blanking it behind "Loading sessions…"
  // collapsed a 6,000px page to a single line, and the browser clamps the scroll
  // position to fit what's left — so coming back from a session, or moving a
  // box, dumped the crew at the top of 143 sessions every time (Charlie,
  // 2026-08-06). Only the very first load has nothing worth keeping.
  //
  // `background` is the 15-second refresh: it asks whether anything has changed
  // and only downloads the list when something has.
  const loadSessions = useCallback(async (background = false) => {
    const ask = ++listAsked.current
    const seq = saves.seq
    const clean = !saves.busy()
    listDueAt.current = Date.now() + SYNC_MS
    if (!background) setSessionsLoading(true)
    try {
      const since = background ? listVersion.current : null
      const res  = await fetch(`/api/processing/sessions${since ? `?since=${since}` : ''}`, { signal: AbortSignal.timeout(20_000) })
      const data: unknown = await res.json()
      // An error keeps what's on screen — a failed refresh shouldn't empty the list.
      if (res.ok && Array.isArray(data) && ask > listShown.current) {
        if (listShown.current > 0 && (!clean || seq !== saves.seq)) {
          // Something was being saved while this was read, so it may be the
          // picture from before. Leave the screen alone and read it again.
          listVersion.current = null
          listDueAt.current = 0
        } else {
          listShown.current = ask
          listVersion.current = res.headers.get('x-list-version')
          const list = data as SessionWithStats[]
          setSessions(list)
          const open = list.find(x => `${x.customer_name}|${x.session_date}` === openKeyRef.current)
          if (open && open.status !== statusRef.current) {
            setCurrentStatus(open.status)
            setLastKind('warn')
            setLastItem(`This session was moved to ${STATUS_NAME[open.status] ?? open.status} on another computer`)
          }
        }
      }
    } catch { /* keep what's on screen — a failed refresh shouldn't empty the list */ }
    if (!background) setSessionsLoading(false)
  }, [])

  // Failing to load these leaves the field a plain text box, which is exactly
  // what it was before — never a reason to stop the crew opening a session.
  useEffect(() => {
    fetch('/api/scanner/customer-names')
      .then(r => r.json())
      .then(d => {
        setCustNames(Array.isArray(d?.names) ? d.names : [])
        setCustAliases(Array.isArray(d?.aliases) ? d.aliases : [])
      })
      .catch(() => { /* suggestions are a convenience, not a gate */ })
  }, [])

  useEffect(() => { loadSessions() }, [loadSessions])
  useEffect(() => { loadOrders() }, [loadOrders])

  // Back on the list after a session: put the crew where they left off. Runs
  // once per return — a later refresh of the list must not yank the page to an
  // old position while someone is reading it.
  useEffect(() => {
    if (started || !restoreList.current || sessions.length === 0) return
    restoreList.current = false
    window.scrollTo(0, listScrollY.current)
  }, [started, sessions.length])

  // The open session's boxes, as the database has them now. Another computer can
  // close, merge, move or delete one while it's open here. This never picks a
  // different box for the packer: a box closed elsewhere stays up as closed, one
  // that's gone leaves nothing to scan into, and the screen says which.
  const refreshBoxes = useCallback(async (cust: string, dt: string) => {
    const key    = `${cust}|${dt}`
    const before = boxesRef.current
    const active = activeBoxRef.current
    // Still showing the last session's boxes while this one opens.
    if (before.some(b => b.customer_name !== cust || b.pack_date !== dt)) return
    const seq = saves.seq
    boxesDueAt.current = Date.now() + SYNC_MS
    let fresh: BoxRecord[]
    try {
      const res = await fetch(`/api/boxes?customer_name=${encodeURIComponent(cust)}&date=${dt}`, { signal: AbortSignal.timeout(20_000) })
      const data: unknown = await res.json()
      if (!res.ok || !Array.isArray(data)) return
      fresh = (data as BoxRecord[]).sort((a, b) => a.box_number - b.box_number)
    } catch { return }
    // The packer scanned, switched, saved or left while this was being read.
    if (openKeyRef.current !== key) return
    if (seq !== saves.seq || saves.busy() || pumpingRef.current || processingRef.current || scanValueRef.current
      || boxesRef.current !== before || activeBoxRef.current !== active
      || typingIn(document.activeElement, scanRef.current)) { boxesDueAt.current = 0; return }

    const faces = (list: BoxRecord[]) => list.map(boxFace).sort().join()
    if (faces(fresh) !== faces(before)) setBoxes(fresh)
    if (!active) return
    const now = fresh.find(b => b.id === active.id)
    if (now && boxFace(now) === boxFace(active)) return
    quietBox.current = true
    const tell = (msg: string) => {
      setLastKind('warn'); setLastItem(msg)
      setFlash('warn'); setTimeout(() => setFlash(null), 6000)
    }
    if (!now) {
      setActiveBox(null)
      setScans([])
      tell(fresh.length
        ? `Box ${active.box_number} was merged, moved or removed on another computer — pick or add a box`
        : `This session was merged, renamed or emptied on another computer — go back to Sessions`)
      return
    }
    setActiveBox(now)
    if (now.is_closed === active.is_closed && now.total_cuts === active.total_cuts) return
    if (now.is_closed && !active.is_closed) tell(`Box ${now.box_number} was closed on another computer — pick or add a box to keep scanning`)
    if (!now.is_closed && active.is_closed) tell(`Box ${now.box_number} was reopened on another computer`)
    const scanList: unknown = await fetch(`/api/boxes/scans?box_id=${now.id}`).then(r => r.json()).catch(() => null)
    if (Array.isArray(scanList) && activeBoxRef.current?.id === now.id && seq === saves.seq) setScans(([...scanList] as ScanLine[]).reverse())
  }, [])

  // The beat. It looks every 3 seconds but only reads when 15 have passed, so a
  // refresh put off by a scan or a save catches up as soon as the bench is quiet.
  // Coming back to the tab reads straight away.
  useEffect(() => {
    let running = false
    async function beat() {
      if (running || document.visibilityState !== 'visible') return
      if (saves.busy() || pumpingRef.current || processingRef.current || addBoxInFlight.current || unpackingRef.current) return
      running = true
      try {
        const el = document.activeElement as HTMLInputElement | null
        // A half-typed pickup date is the one thing on the list a redraw can lose.
        if (Date.now() >= listDueAt.current && el?.type !== 'date') await loadSessions(true)
        if (started && customer && date && Date.now() >= boxesDueAt.current
          && !scanValueRef.current && !typingIn(document.activeElement, scanRef.current)) await refreshBoxes(customer, date)
      } finally { running = false }
    }
    const back = () => { if (document.visibilityState === 'visible') { listDueAt.current = 0; boxesDueAt.current = 0; beat() } }
    const iv = setInterval(beat, 3000)
    document.addEventListener('visibilitychange', back)
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', back) }
  }, [started, customer, date, loadSessions, refreshBoxes])

  // ── Quarter-aware yield ───────────────────────────────────────────────────────
  // When a carcass half in this session's inputs is also scanned in another
  // session (two customers splitting a half into quarters), the per-session
  // yield double-counts the half. This pulls the pool so we can judge the
  // half against everything pulling from it.
  const loadSharedYield = useCallback(async (cust: string, dt: string) => {
    try {
      const res = await fetch(`/api/processing/yield?customer_name=${encodeURIComponent(cust)}&session_date=${dt}`)
      const d   = await res.json()
      setSharedYield(d?.shared ? d as SharedYield : null)
    } catch { setSharedYield(null) }
  }, [])

  // ── Still to pack ─────────────────────────────────────────────────────────
  // The cutting instruction says what this animal owes; the scale says what has
  // been packed. The two only meet through a PLU that somebody has linked to a
  // line on the card — a guess here would tick off a cut that never got packed,
  // which is the one thing this list exists to catch (Charlie, 2026-08-18).
  const loadExpected = useCallback(async (cust: string, dt: string) => {
    try {
      const res = await fetch(`/api/processing/expected?customer_name=${encodeURIComponent(cust)}&date=${dt}`)
      const d   = await res.json()
      setExpected(d?.found ? d as ExpectedCard : null)
    } catch { setExpected(null) }
  }, [])

  // Every scan in the session, not just the open box — half of what the card
  // owes is usually sitting in boxes that were closed and taped an hour ago.
  const loadSessionScans = useCallback(async (cust: string, dt: string) => {
    try {
      const res = await fetch(`/api/boxes/scans?customer_name=${encodeURIComponent(cust)}&date=${dt}`)
      const d   = await res.json()
      setSessionScans(Array.isArray(d) ? d as ScanLine[] : [])
    } catch { setSessionScans([]) }
  }, [])

  useEffect(() => {
    if (!started || !customer || !date) { setExpected(null); setLinkingPlu(null); return }
    loadExpected(customer, date)
  }, [started, customer, date, loadExpected])

  // Single scans keep the tally up to date as they land; anything that moves a
  // whole box — closing one, deleting one, repacking one — re-reads it. The
  // slow poll is for the other bench: two stations pack one animal, and a list
  // of what is still missing is worth nothing if it only knows about this
  // screen's own scans.
  useEffect(() => {
    if (!started || !customer || !date) { setSessionScans([]); return }
    loadSessionScans(customer, date)
    const iv = setInterval(() => {
      if (document.visibilityState === 'visible') loadSessionScans(customer, date)
    }, 20000)
    return () => clearInterval(iv)
  }, [started, customer, date, boxes.length, activeBox?.id, loadSessionScans])

  // PLU → the cut lines it has been linked to. A PLU can serve more than one
  // line (one "GROUND BEEF 1LB" answers both halves of a split order) and a
  // line can be served by more than one PLU (1 lb and 2 lb packs of the same
  // thing), so this is a list either way.
  const keysForPlu = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const l of expected?.links ?? []) {
      const arr = m.get(l.plu_number) ?? []
      arr.push(l.cut_key)
      m.set(l.plu_number, arr)
    }
    return m
  }, [expected])

  // The reverse: cut line → the PLU(s) linked to it. What the call-up tap
  // sends to the scale.
  const plusForKey = useMemo(() => {
    const m = new Map<string, { plu: string; name: string }[]>()
    for (const l of expected?.links ?? []) {
      const arr = m.get(l.cut_key) ?? []
      if (!arr.some(x => x.plu === l.plu_number)) arr.push({ plu: l.plu_number, name: l.item_name ?? '' })
      m.set(l.cut_key, arr)
    }
    return m
  }, [expected])

  const packedByKey = useMemo(() => {
    const m = new Map<string, { pkgs: number; lbs: number }>()
    for (const sc of sessionScans) {
      for (const key of keysForPlu.get(sc.plu_number) ?? []) {
        const cur = m.get(key) ?? { pkgs: 0, lbs: 0 }
        cur.pkgs += 1
        cur.lbs  += Number(sc.weight_lbs) || 0
        m.set(key, cur)
      }
    }
    return m
  }, [sessionScans, keysForPlu])

  // Everything that has come over the scale this session, by product. The ones
  // no line has claimed sort to the top, because those are the ones asking a
  // question — but a PLU stays tappable after it is linked, since one product
  // can answer two lines (the same cubed steak comes off the top round and the
  // bottom round both).
  const scanTally = useMemo(() => {
    const m = new Map<string, { plu: string; name: string; pkgs: number; lbs: number; keys: string[] }>()
    for (const sc of sessionScans) {
      const cur = m.get(sc.plu_number)
        ?? { plu: sc.plu_number, name: sc.item_name, pkgs: 0, lbs: 0, keys: keysForPlu.get(sc.plu_number) ?? [] }
      cur.pkgs += 1
      cur.lbs  += Number(sc.weight_lbs) || 0
      m.set(sc.plu_number, cur)
    }
    return [...m.values()].sort((a, b) =>
      (a.keys.length ? 1 : 0) - (b.keys.length ? 1 : 0) || b.pkgs - a.pkgs)
  }, [sessionScans, keysForPlu])
  const unclaimedCount = scanTally.filter(t => !t.keys.length).length

  const keyTotals = useMemo(() => {
    const m = new Map<string, number>()
    for (const l of expected?.lines ?? []) m.set(l.key, (m.get(l.key) ?? 0) + 1)
    return m
  }, [expected])

  const expectedKeys   = useMemo(() => [...new Set((expected?.lines ?? []).map(l => l.key))], [expected])
  // Done means every line that asked for this cut is covered, not just the
  // first one - otherwise the tally calls the rib finished while two rib rows
  // are still standing in the list underneath it.
  const packedKeyCount = expectedKeys.filter(k =>
    (packedByKey.get(k)?.pkgs ?? 0) >= (keyTotals.get(k) ?? 1)).length

  // What is still owed, when two lines share one cut key.
  //
  // Two ways that happens. A customer with two animals on one session owes the
  // ribeye twice, once per card - forty names in the book hold more than one
  // live card (Charlie, 2026-09-16). And a single card can split a primal:
  // Amber Essex asked for her rib as a Prime Rib Half AND as 1" steaks, two
  // real jobs both keyed `rib`.
  //
  // "Packed" was read off the cut key alone, so ONE rib over the scale struck
  // out BOTH rows - and the second job left the list without anybody packing
  // it. That is the quiet half of this bug: not a doubled list, a job that
  // disappears.
  //
  // So a row in a shared-key group stays up until the WHOLE group is covered,
  // wearing an n/m chip meanwhile. Clearing them one at a time in list order
  // would be a guess - a package on the scale carries no animal identity and
  // no spec, so nothing here can say whether that rib was the roast or the
  // steaks. It reports how many of the group are accounted for and lets the
  // packer read the specs. A key only one line wants behaves exactly as it
  // always has: packed, gone. A session started off a carcass tag pins one
  // card and removes the two-animal half of this entirely; see AnimalStart.
  const remainingLines = useMemo(() => stillToPack(expected, sessionScans), [expected, sessionScans])

  // ── A scan the card never asked for ───────────────────────────────────────
  // A PLU that has been linked to a line, none of whose lines are on THIS
  // card, is a package headed into the wrong customer's box — a fresh side in
  // a Manning Roofing box when Manning Roofing ordered none (Jill, 2026-09-04).
  // The scan is already saved by the time this fires, so the pop-up offers to
  // pull it back out. A PLU nobody has linked yet says nothing either way and
  // stays on the quiet "not on the list" tally instead.
  const [offCard, setOffCard] = useState<{ scanId: string; plu: string; name: string; keys: string[] } | null>(null)
  const offCardRef = useRef<{ keysForPlu: Map<string, string[]>; expectedKeys: Set<string>; hasCard: boolean }>({ keysForPlu: new Map(), expectedKeys: new Set(), hasCard: false })
  useEffect(() => {
    offCardRef.current = { keysForPlu, expectedKeys: new Set(expectedKeys), hasCard: !!expected }
  }, [keysForPlu, expectedKeys, expected])
  // "It's right — keep it" is an answer for the whole session, not one
  // package: a packer who has checked the card and kept the first flank steak
  // doesn't need to be asked about the next thirty (NN and AE, 2026-09-30,
  // packing Bullseye Ranch — the card said grind, the bench cut steaks). Keyed
  // on the resolved house PLU, forgotten when the session changes; "Take it
  // out" records nothing, so a wrong PLU still asks every time.
  const offCardOkRef = useRef<Set<string>>(new Set())
  useEffect(() => { offCardOkRef.current = new Set() }, [customer, date])

  // ── Producer label sets ───────────────────────────────────────────────────
  // A producer who sells under their own label has their own PLUs — copies of
  // house items on the producer's label format — loaded on the scale while
  // their animals are packed (/producer-labels, Charlie 2026-09-23). A package
  // off one of those is recorded under the house PLU it copies, so boxes,
  // yields and the still-to-pack list never need to know; what the gun checks
  // is that the label matches the session. The scale can't be told which label
  // to use, so this is where a wrong one gets caught — before it's in a box.
  const [producerSets, setProducerSets] = useState<ScannerProducerSet[]>([])
  const producerRef = useRef<{
    byPlu: Record<string, { house_plu: string; key: string; name: string }>
    byKey: Record<string, { name: string; houseToPlu: Record<string, string>; noBarcode: boolean }>
  }>({ byPlu: {}, byKey: {} })
  const sessionLabelKeysRef = useRef<string[]>([])
  useEffect(() => {
    fetch('/api/producer-labels?scanner=1').then(r => r.json()).then((j: { sets?: ScannerProducerSet[] }) => {
      const sets = Array.isArray(j?.sets) ? j.sets : []
      const byPlu: typeof producerRef.current.byPlu = {}
      const byKey: typeof producerRef.current.byKey = {}
      for (const st of sets) {
        const houseToPlu: Record<string, string> = {}
        for (const it of st.items) {
          byPlu[it.plu_number] = { house_plu: it.house_plu, key: st.key, name: st.name }
          houseToPlu[it.house_plu] = it.plu_number
        }
        byKey[st.key] = { name: st.name, houseToPlu, noBarcode: st.prints_barcode === false }
      }
      producerRef.current = { byPlu, byKey }
      setProducerSets(sets)
    }).catch(() => {})
  }, [])
  useEffect(() => {
    sessionLabelKeysRef.current = (expected?.scaleLabels ?? []).map(labelKey)
  }, [expected])
  // The producer this session packs for, when its card names one whose label
  // prints no barcode (producer_labels.prints_barcode). Their label can't be
  // scanned, so the card's cut list can never tick off — the panel
  // asks for one whole-box label per box instead.
  const boxOnlyProducer = useMemo(() => {
    const keys = (expected?.scaleLabels ?? []).map(labelKey)
    return producerSets.find(st => keys.includes(st.key) && st.prints_barcode === false)?.name ?? null
  }, [expected, producerSets])
  const boxOnlyRef = useRef(false)
  useEffect(() => { boxOnlyRef.current = !!boxOnlyProducer }, [boxOnlyProducer])

  // ── Call a cut up on the scale ────────────────────────────────────────────
  // A Pico wedge on each scale's USB port types a PLU into it the way its
  // barcode scanner would (scripts/pico-wedge, Charlie 2026-10-22). Tapping a
  // still-to-pack line sends that line's PLU to every scale picked at this
  // station, so the packer never keys a number in. The boards check in once a
  // second while a page like this one has their scale on screen (that is what
  // ?scales= tells the app) and slower when nobody does; the dot on each scale
  // button says whether that one is listening.
  const [wedges, setWedges]         = useState<Wedge[]>([])
  const [wedgeNow, setWedgeNow]     = useState(() => Date.now())
  const [callups, setCallups]       = useState<Record<string, string>>({})   // line key → status
  const scaleNames = scaleIps.map(ip => SCALES.find(x => x.ip === ip)?.name).filter((n): n is string => !!n).join(',')
  useEffect(() => {
    if (!scaleNames) return
    let stop = false
    const poll = () => fetch(`/api/scale-callup?wedges=1&scales=${scaleNames}`).then(r => r.json())
      .then((j: { wedges?: Wedge[] }) => { if (!stop) { setWedges(Array.isArray(j?.wedges) ? j.wedges : []); setWedgeNow(Date.now()) } })
      .catch(() => {})
    poll()
    const iv = setInterval(() => { if (document.visibilityState === 'visible') poll() }, 5000)
    return () => { stop = true; clearInterval(iv) }
  }, [scaleNames])
  const wedgeOn = (scaleName: string) => wedgeOnline(wedges.find(w => w.scale === scaleName), wedgeNow)

  async function callUp(lineKey: string, housePlu: string, itemName: string) {
    if (!scaleIps.length) return
    // The scale holds the producer's copy of a PLU while their animals are
    // packed, so that is the number to call up, not the house one.
    let plu = housePlu
    for (const k of sessionLabelKeysRef.current) {
      const theirs = producerRef.current.byKey[k]?.houseToPlu[housePlu]
      if (theirs) { plu = theirs; break }
    }
    const scales = scaleIps.map(ip => SCALES.find(x => x.ip === ip)?.name).filter((n): n is string => !!n)
    setCallups(c => ({ ...c, [lineKey]: '⏳' }))
    addBreadcrumb('click', `call-up ${plu} → scale ${scales.join(',')}`)
    try {
      const ids: { id: string; scale: string }[] = []
      for (const scale of scales) {
        const res = await fetch('/api/scale-callup', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scale, plu, item_name: itemName, requested_by: 'scanner' }),
        })
        const d = await res.json()
        if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`)
        if (d.request?.id) ids.push({ id: d.request.id, scale })
      }
      const pending = new Map(ids.map(x => [x.id, x.scale]))
      for (let i = 0; i < 12 && pending.size; i++) {
        await new Promise(r => setTimeout(r, 1000))
        const j = await fetch('/api/scale-callup?wedges=1').then(r => r.json()).catch(() => null)
        for (const row of (j?.requests ?? []) as { id: string; status: string; error?: string | null }[]) {
          const scale = pending.get(row.id)
          if (!scale) continue
          if (row.status === 'done') pending.delete(row.id)
          if (row.status === 'error' || row.status === 'expired') {
            setCallups(c => ({ ...c, [lineKey]: `✗ scale ${scale}: ${row.error ?? row.status}` }))
            return
          }
        }
      }
      setCallups(c => ({ ...c, [lineKey]: pending.size
        ? `⚠ scale ${[...pending.values()].join(', ')} hasn't typed it — is its board on?`
        : `✓ ${scales.length > 1 ? `scales ${scales.join(', ')}` : `scale ${scales[0]}`} · ${plu}` }))
    } catch (e) {
      setCallups(c => ({ ...c, [lineKey]: `✗ ${e instanceof Error ? e.message : 'failed'}` }))
    }
  }

  // The PLU a scanned package is recorded under, and what's wrong with its
  // label for this session, if anything. Refs only — doScan is a stable callback.
  function resolveProducerPlu(scanned: string): { plu: string; labelWarn: string | null } {
    const { byPlu, byKey } = producerRef.current
    const sessionKeys = sessionLabelKeysRef.current
    const theirs = byPlu[scanned]
    if (theirs) {
      return {
        plu: theirs.house_plu,
        labelWarn: sessionKeys.includes(theirs.key) ? null : `ON ${theirs.name.toUpperCase()}'S LABEL — not this session's`,
      }
    }
    for (const k of sessionKeys) {
      const set = byKey[k]
      // A label that prints no barcode can't be the one scanned, so a house
      // label is the only way in — nothing to flag.
      if (set?.noBarcode) continue
      const should = set?.houseToPlu[scanned]
      if (should) return { plu: scanned, labelWarn: `HOUSE LABEL — ${set.name} packs on PLU ${should}: reprint it` }
    }
    return { plu: scanned, labelWarn: null }
  }
  function checkOffCard(scan: ScanLine, plu: string, itemName: string): boolean {
    const ex = offCardRef.current
    // Whole-box labels in a producer session answer no line on the card.
    if (!ex.hasCard || boxOnlyRef.current) return false
    const keys = ex.keysForPlu.get(plu) ?? []
    if (!keys.length || keys.some(k => ex.expectedKeys.has(k))) return false
    if (offCardOkRef.current.has(plu)) return false
    setOffCard({ scanId: scan.id, plu, name: itemName, keys })
    return true
  }

  // Linking is the one moment a person tells the system something it could not
  // work out for itself, so it happens on the bench, in two taps: the PLU, then
  // the line it belongs to.
  async function linkPluToCut(plu: string, itemName: string, cutKey: string, species: string) {
    setLinkingPlu(null)
    await fetch('/api/processing/expected', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ species, cut_key: cutKey, plu_number: plu, item_name: itemName }),
    }).catch(() => {})
    if (customer && date) loadExpected(customer, date)
  }

  async function unlinkPlu(plu: string, cutKey: string, species: string) {
    await fetch(`/api/processing/expected?species=${encodeURIComponent(species)}&cut_key=${encodeURIComponent(cutKey)}&plu_number=${encodeURIComponent(plu)}`,
      { method: 'DELETE' }).catch(() => {})
    if (customer && date) loadExpected(customer, date)
  }

  useEffect(() => {
    fetch('/api/processing')
      .then(r => r.json())
      .then((data: unknown) => {
        if (Array.isArray(data)) {
          const map: Record<string, string> = {}
          const retired: Record<string, string> = {}
          for (const item of data as { plu_number?: string; item_name?: string; active?: boolean }[]) {
            if (!item.plu_number) continue
            if (item.active === false) retired[String(item.plu_number)] = item.item_name ?? ''
            else map[String(item.plu_number)] = item.item_name ?? ''
          }
          setPluMap(map)
          setRetiredPluMap(retired)
        }
      })
      .catch(() => {})
      .finally(() => setPluLoaded(true))
  }, [])

  // A carcass tag scanned on the sessions screen opens New Session already
  // looked up — the fastest way to start from the animal (2026-09-13).
  useEffect(() => {
    carcassHomeRef.current = (code: string) => { if (pluLoaded && !showNewForm) openNewSession(code) }
  })

  // ── Global key redirect: digits → scan input ─────────────────────────────────
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const box = activeBoxRef.current
      const target = e.target as HTMLElement
      if (!startedRef.current || !box || box.is_closed) {
        // Nothing open to scan into — the scans that mean anything here are a
        // cure seal off the slicer tray and a packing slip's CI code, each of
        // which jumps to its owner's session. Characters buffer until the gun's
        // Enter suffix; requiring the terminator means a stray EAN can never
        // fire on a 7-digit window of itself.
        if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
        if (e.ctrlKey || e.metaKey || e.altKey) return
        if (/^[\dA-Za-z-]$/.test(e.key)) { sealBufRef.current += e.key; return }
        if (e.key === 'Enter') {
          const code = sealBufRef.current
          sealBufRef.current = ''
          if (isCureTagNumber(code)) traySealRef.current?.(code)
          else if (isCarcassTag(code)) carcassHomeRef.current?.(code)
          else if (BOX_SERIAL_RE.test(code)) editBoxScanRef.current?.(code.toUpperCase())
          else ciScanRef.current?.(code)
          return
        }
        if (e.key !== 'Shift') sealBufRef.current = ''
        return
      }
      // Any other field — weight entry, notes, a modal — keeps its own keys.
      if (target !== scanRef.current && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (/^[\dA-Za-z-]$/.test(e.key)) {
        // The scan bar is fed from here even when it already has focus. Letting
        // the browser type into it instead would make the DOM value the source
        // of truth for the next character, and after a click moves focus off the
        // bar that value is a render behind — the gun's first digit lands in
        // state, the second overwrites it, and the barcode is one short of the
        // 13 that trigger a save. It then sits there silently and every later
        // scan is appended onto the wreckage. One ordered path, no lost digits.
        e.preventDefault()
        scanRef.current?.focus()
        applyScanRef.current?.(scanValueRef.current + e.key)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])  // intentionally empty — uses refs

  // ── Auto-focus scan input when box opens ─────────────────────────────────────
  useEffect(() => {
    // A refresh redrew the box: whoever has the keyboard keeps it.
    if (quietBox.current) { quietBox.current = false; return }
    if (started && activeBox && !activeBox.is_closed) {
      setTimeout(() => scanRef.current?.focus(), 80)
    }
  }, [started, activeBox])

  // ── What a scan-bar value means ──────────────────────────────────────────────
  // Shared by the input's own onChange and the global key redirect, so a code
  // is read the same way however its characters arrived.
  function applyScanInput(raw: string) {
    // CMC box identifier complete (CMC-YYYYMMDD-NNN = 16 chars)
    if (/^CMC-\d{8}-\d{3}$/.test(raw)) { addInput(raw); return }
    // Carcass tag complete (CT-{uuid} = "CT-" + 36 char UUID = 39 chars)
    if (/^CT-[0-9a-f-]{36}$/.test(raw)) { addInput(raw); return }
    // Carcass half tag complete (YYDDD-TAG-SIDE or YYMMDD-TAG-SIDE)
    if (/^\d{5,6}-\w+-[LR]$/i.test(raw)) { addInput(raw.toUpperCase()); return }
    // Cut card complete (CI-xxxxxxxx) — the crew moved on to the next animal:
    // jump to that card's session and carry its sheet for the cure seals.
    if (/^CI-?[0-9A-F]{8}$/i.test(raw)) { setScan(''); handleCiScan(raw); return }
    // Partial CMC/CT/CI prefix or carcass tag building up — don't strip
    if (/^(CMC|CT|CI)/i.test(raw) || /^\d{5,6}-[\w-]*$/.test(raw)) { setScan(raw); return }
    // Cure seal complete — the leading zero means it can't be a Hobart
    // EAN prefix mid-stream (those start '2')
    if (isCureTagNumber(raw)) { openCureModal(raw); return }
    // Hobart EAN-13: digits only — the scan-queue effect fires once 13 arrive
    setScan(raw.replace(/\D/g, ''))
  }

  // ── Process a scan ────────────────────────────────────────────────────────────
  const doScan = useCallback(async (raw: string) => {
    // A cure seal is open and waiting for its weight — a Hobart label scanned
    // now is that piece on the scale, not a package going into a box.
    if (cureModalRef.current) {
      const d = decodeBarcode(raw)
      if (d) {
        setCureWeight(d.weightLbs.toFixed(2))
        setCureWeighSrc('scale')
        setLastKind('ok')
        setLastItem(`⚖ ${d.weightLbs.toFixed(2)} lb on seal ${cureModalRef.current.tagNumber}`)
      } else {
        setLastKind('warn')
        setLastItem('That label carries no weight — key the pounds in')
      }
      return
    }

    const box = activeBoxRef.current
    if (!box || box.is_closed) return

    setFlash(null)

    if (takeOutRef.current) { await takeOutScanRef.current?.(raw); scanRef.current?.focus(); return }

    const decoded = decodeBarcode(raw)
    if (!decoded) {
      // Check if it's a Hobart-format barcode with a valid PLU but no weight (box/each product)
      const scannedPlu = decodePluFromBarcode(raw)
      if (scannedPlu) {
        const { plu, labelWarn } = resolveProducerPlu(scannedPlu)
        const itemName = pluMapRef.current[plu] ?? retiredPluRef.current[plu] ?? `PLU ${plu}`
        setWeightModal({ plu, itemName, labelWarn })
        setWeightEntry('')
        setTimeout(() => weightInputRef.current?.focus(), 80)
      } else {
        setFlash('bad')
        setLastKind('bad')
        setLastItem('Not a weight barcode')
        setTimeout(() => setFlash(null), 1800)
        scanRef.current?.focus()
      }
      return
    }

    const { weightLbs } = decoded
    // A producer PLU is saved under the house item it copies; see resolveProducerPlu.
    const { plu, labelWarn } = resolveProducerPlu(decoded.plu)
    const retiredName = retiredPluRef.current[plu]
    const itemName = pluMapRef.current[plu] ?? retiredName ?? `Unknown Item (PLU ${plu})`

    processingRef.current = true
    setProcessing(true)
    setOffCard(null)

    try {
      const res  = await fetch('/api/boxes/scans', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        // raw goes along so a weight that looks wrong later can be checked
        // against what the scale actually printed.
        body:    JSON.stringify({ box_id: box.id, plu_number: plu, item_name: itemName, weight_lbs: weightLbs, quantity: 1, barcode: raw }),
      })
      if (!res.ok) throw new Error(await res.text())
      const scan: ScanLine = await res.json()
      setScans(prev => [scan, ...prev])
      setSessionScans(prev => [...prev, scan])
      const dup = (scan as ScanLine & { duplicate_of?: { box_number: number; pack_date: string } }).duplicate_of
      if (dup) {
        // Saved, but this exact label already went to this order in an earlier
        // session — most likely the same package scanned twice.
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  ALREADY PACKED for this order (${dup.pack_date}, box ${dup.box_number}). Same package? Take it out.`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 6000)
      } else if (labelWarn) {
        // Saved — the package is in the box — but it went out on the wrong label.
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  ${labelWarn}`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 5000)
      } else if (retiredName || !pluMapRef.current[plu]) {
        // Scan is saved (the meat is in the box), but this PLU was deleted from
        // the app — the scale should no longer have it.
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  DELETED PLU ${plu}: remove it from the scale`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 4000)
      } else if (checkOffCard(scan, plu, itemName)) {
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  NOT ON THIS CARD`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 4000)
      } else {
        setLastKind('ok')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb`)
        setFlash('ok')
        setTimeout(() => setFlash(null), 2000)
      }
    } catch {
      setFlash('bad')
      setLastKind('bad')
      setLastItem('Save failed — retry')
    } finally {
      setProcessing(false)
      processingRef.current = false
      scanRef.current?.focus()
    }
  }, [])

  // ── Scan queue ─────────────────────────────────────────────────────────────────
  // Scan guns fire faster than a save round-trip. Complete barcodes are queued and
  // saved one at a time, so a scan arriving mid-save is never dropped or left
  // sitting in the scan bar.
  const scanQueueRef = useRef<string[]>([])
  const pumpingRef   = useRef(false)

  const pumpScanQueue = useCallback(async () => {
    if (pumpingRef.current) return
    pumpingRef.current = true
    try {
      while (scanQueueRef.current.length > 0) {
        const code = scanQueueRef.current.shift()!
        await doScan(code)
      }
    } finally {
      pumpingRef.current = false
    }
  }, [doScan])

  // Consume complete 13-digit barcodes from the scan bar however the digits got
  // there (typed into the input, or appended by the global key redirect while a
  // save was in flight). Anything past 13 digits stays in the bar as the start of
  // the next scan.
  useEffect(() => {
    if (!/^\d{13}/.test(scanValue)) return
    const code = scanValue.slice(0, 13)
    setScan(scanValue.slice(13))
    scanQueueRef.current.push(code)
    pumpScanQueue()
  }, [scanValue, pumpScanQueue])

  // A produced box serial in the scan bar opens Edit Box on that box. It used to
  // take the box apart on the spot, which is the wrong guess for someone who
  // scanned the label to add a package to it — so now the crew picks: edit the
  // contents, or repack the lot (Charlie, 2026-09-27). Caught here rather than
  // in onChange so it works however the characters arrived — the gun can also
  // feed the bar through the global key redirect above.
  useEffect(() => {
    if (!BOX_SERIAL_RE.test(scanValue)) return
    const code = scanValue.toUpperCase()
    setScan('')
    editBoxScanRef.current?.(code)
  }, [scanValue])

  // A gun delivers its 13 digits in well under a second, so digits still sitting
  // in the bar after that came from a scan that arrived incomplete — a misread,
  // or a label pulled away mid-beam. Drop them. Left alone they'd be treated as
  // the front of the NEXT barcode, which shifts it out of alignment and quietly
  // breaks every scan that follows until someone thinks to clear the bar.
  useEffect(() => {
    if (!/^\d{1,12}$/.test(scanValue)) return
    const t = setTimeout(() => {
      if (scanValueRef.current === scanValue) setScan('')
    }, 1200)
    return () => clearTimeout(t)
  }, [scanValue])

  // ── Session record helpers ───────────────────────────────────────────────────
  // Make sure the session has a record, and get it back as the database holds it.
  // On one that already exists this changes neither status nor notes (see POST in
  // the route). `start` is New Session or Scan this order: more is going in, so a
  // finished session goes back to Scanning.
  async function ensureSession(custName: string, sessDate: string, said: {
    start?: boolean; box_type?: BoxType; cmc?: boolean
    linked_appointment_id?: string | null; linked_cutting_instruction_id?: string | null
  } = {}): Promise<SessionWithStats | null> {
    try {
      const res  = await fetch('/api/processing/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_name: custName, session_date: sessDate, ...said }),
      })
      const data = await res.json()
      return res.ok && data?.id ? data as SessionWithStats : null
    } catch { return null }
  }

  // Save a change to a session and say whether it stuck. Every caller puts its
  // screen back when it didn't: on 2026-12-29 a dropped connection left cards
  // showing moves that were never saved.
  async function saveSession(s: { customer_name: string; session_date: string }, change: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await fetch('/api/processing/sessions', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_name: s.customer_name, session_date: s.session_date, ...change }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) throw new Error()
      setNotSaved('')
      return true
    } catch {
      // It may have landed with only the answer lost, so go and look.
      listVersion.current = null
      listDueAt.current = 0
      return false
    }
  }

  // Change the open session's box type: sticky on the record + reflected in the
  // print flags so the on-screen chips match what will print.
  async function applyBoxType(t: BoxType) {
    setBoxType(t)
    setLabelFlags(f => flagsForType(t, f))
    if (!customer) return
    await fetch('/api/processing/sessions', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_name: customer, session_date: date, box_type: t }),
    })
  }

  // Tick or untick CMC on the open session. Nothing on the label changes — it
  // is the inventory side that reads this.
  async function applyCmc(own: boolean) {
    setCmc(own)
    if (!customer) return
    await fetch('/api/processing/sessions', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_name: customer, session_date: date, cmc: own }),
    })
  }

  // ── Pack-out check before a session is called done ───────────────────────
  // Janine Golando's sheet asked for heart, liver and tongue; the still-to-pack
  // list showed all three unpacked and the session went to complete anyway,
  // because nothing looked at it on the way out (Charlie, 2026-11-13). Finishing
  // with lines still owed now takes a reason, and the reason goes on the
  // session notes so the office sees it before the customer is called. Lines
  // whose PLU nobody has linked can show here even though they were packed —
  // the reason box is where the packer says so.
  const FINISHED: SessionStatus[] = ['ready_to_invoice', 'complete']
  async function confirmPackOut(missing: string[], prevNotes: string): Promise<string | false> {
    if (missing.length === 0) return prevNotes
    const shown = missing.slice(0, 15).join('\n  • ')
    const more  = missing.length > 15 ? `\n  …and ${missing.length - 15} more` : ''
    const why = window.prompt(
      `The cutting sheet still shows ${missing.length} line${missing.length === 1 ? '' : 's'} not packed:\n  • ${shown}${more}\n\n` +
      `To complete anyway, type why (e.g. "customer declined", "packed – PLU not linked"). Cancel to keep packing.`)
    if (why === null || !why.trim()) return false
    const stamp = new Date().toLocaleString('en-US', { timeZone: 'America/Denver', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    const note  = `[${stamp}] Completed with ${missing.length} unpacked: ${missing.join(', ')}. Reason: ${why.trim()}`
    return prevNotes?.trim() ? `${prevNotes.trim()}\n${note}` : note
  }

  async function updateSessionStatus(status: SessionStatus) {
    let notes: string | undefined
    if (FINISHED.includes(status) && !FINISHED.includes(currentStatus)) {
      const missing = missingLabels(remainingLines)
      const prev = sessions.find(x => x.customer_name === customer && x.session_date === date)?.notes ?? ''
      const ok = await confirmPackOut(missing, prev)
      if (ok === false) return
      if (missing.length) notes = ok
    }
    setCurrentStatus(status)
    const key = `${customer}|${date}`
    const was = currentStatus   // as it was when the button was pressed
    const saved = await saveSession({ customer_name: customer, session_date: date }, { status, ...(notes !== undefined ? { notes } : {}) })
    if (saved) {
      setSessions(prev => prev.map(x => x.customer_name === customer && x.session_date === date
        ? { ...x, status, ...(notes !== undefined ? { notes } : {}) } : x))
      return
    }
    // Only if that session is still the one on screen.
    if (openKeyRef.current === key) setCurrentStatus(cur => cur === status ? was : cur)
    setNotSaved(`Not saved: ${customer} is still in ${STATUS_NAME[was]}. Check the connection and try again.`)
  }

  // Schedule (or clear) the customer pickup date for a finished order — shows on
  // the master calendar Pickup lane so we know who's collecting when.
  async function setPickupDate(s: SessionWithStats, pickup_date: string) {
    const next = pickup_date || null
    setSessions(prev => prev.map(x =>
      x.customer_name === s.customer_name && x.session_date === s.session_date ? { ...x, pickup_date: next } : x
    ))
    if (await saveSession(s, { pickup_date: next })) return
    setSessions(prev => prev.map(x =>
      x.customer_name === s.customer_name && x.session_date === s.session_date && (x.pickup_date ?? null) === next
        ? { ...x, pickup_date: s.pickup_date ?? null } : x
    ))
    setNotSaved(`Not saved: the pickup date for ${s.customer_name}. Check the connection and try again.`)
  }

  async function quickStatus(s: SessionWithStats, status: SessionStatus) {
    // A card with a cutting sheet behind it gets the same pack-out check as
    // the in-session ✓ Complete. It used to stop with "open the session and
    // press Complete there", which read as a dead end on the bench (AE,
    // 2026-12-18, on a Burger card; Charlie: "Change the button"). Own stock
    // and sheetless sessions still finish straight from the card.
    if (FINISHED.includes(status) && !FINISHED.includes(s.status as SessionStatus)) {
      let card: ExpectedCard | null = null
      try {
        const r = await fetch(`/api/processing/expected?customer_name=${encodeURIComponent(s.customer_name)}&date=${s.session_date}`)
        const d = await r.json()
        if (d?.found && Array.isArray(d.lines) && d.lines.length > 0) card = d as ExpectedCard
      } catch { /* the check is a safeguard, not a gate on a bad network */ }
      if (card) { await finishFromCard(s, status, card); return }
    }
    if (!await saveSession(s, { status })) {
      setNotSaved(`Not saved: ${s.customer_name} is still in ${STATUS_NAME[s.status]}. Check the connection and try again.`)
      return
    }
    setSessions(prev => prev.map(x =>
      x.customer_name === s.customer_name && x.session_date === s.session_date ? { ...x, status } : x
    ))
  }

  // The card's ✓ Complete for a session with a cutting sheet. Opens the
  // session so the packer is looking at the list the question is about, then
  // runs the pack-out check off a fresh read of the sheet and every scan in
  // the session — not the open session's lists, which may still be loading
  // and would read as "nothing owed". Cancel on the reason box leaves the
  // session open in the status it had.
  async function finishFromCard(s: SessionWithStats, status: SessionStatus, card: ExpectedCard) {
    if (pluLoaded) await startSessionFromExisting(s.customer_name, s.session_date)
    let scans: ScanLine[]
    try {
      const r = await fetch(`/api/boxes/scans?customer_name=${encodeURIComponent(s.customer_name)}&date=${s.session_date}`)
      const d: unknown = await r.json()
      if (!r.ok || !Array.isArray(d)) throw new Error('scans')
      scans = d as ScanLine[]
    } catch {
      window.alert(`Couldn't read what has been packed for ${s.customer_name}. Check the connection and press ✓ Complete again.`)
      return
    }
    const missing = missingLabels(stillToPack(card, scans))
    const ok = await confirmPackOut(missing, s.notes ?? '')
    if (ok === false) return
    const notes = missing.length ? ok : undefined
    const res = await fetch('/api/processing/sessions', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_name: s.customer_name, session_date: s.session_date, status, ...(notes !== undefined ? { notes } : {}) }),
    }).catch(() => null)
    if (!res?.ok) {
      window.alert(`Couldn't mark ${s.customer_name} complete — check the connection and try again.`)
      return
    }
    setCurrentStatus(status)
    setSessions(prev => prev.map(x =>
      x.customer_name === s.customer_name && x.session_date === s.session_date
        ? { ...x, status, ...(notes !== undefined ? { notes } : {}) } : x
    ))
  }

  // ── Merge two sessions ────────────────────────────────────────────────────────
  // Moves every box (and its scans + inputs) from src into tgt, renumbering after
  // the target's highest box, then removes the empty src session.
  async function mergeSessions(src: SessionWithStats, tgt: SessionWithStats) {
    const boxWord = src.box_count === 1 ? 'box' : 'boxes'
    const ok = window.confirm(
      `Merge "${src.customer_name}" (${src.session_date}) into "${tgt.customer_name}" (${tgt.session_date})?\n\n` +
      `Its ${src.box_count} ${boxWord} will move into the target session and be renumbered after the target's boxes. This cannot be undone.`
    )
    if (!ok) return
    setMergeBusy(true)
    try {
      const res = await fetch('/api/processing/sessions/merge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: { customer_name: src.customer_name, session_date: src.session_date },
          target: { customer_name: tgt.customer_name, session_date: tgt.session_date },
        }),
      })
      if (!res.ok) {
        const d = await res.json().catch(() => ({} as { error?: string }))
        window.alert(`Merge failed: ${d.error ?? res.statusText}`)
      }
    } catch {
      window.alert('Merge failed — network error')
    } finally {
      setMergeBusy(false)
      setMergeSource(null)
      loadSessions()
    }
  }

  async function generatePackoutForSession(s: SessionWithStats) {
    const res = await fetch(`/api/boxes?customer_name=${encodeURIComponent(s.customer_name)}&date=${s.session_date}`)
    const sessionBoxes: BoxRecord[] = await res.json().catch(() => [])
    const sortedBoxes = [...sessionBoxes].sort((a, b) => a.box_number - b.box_number)
    const allScans: (ScanLine & { boxNum: number })[] = []
    for (const box of sortedBoxes) {
      const r  = await fetch(`/api/boxes/scans?box_id=${box.id}`)
      const d  = await r.json().catch(() => [])
      if (Array.isArray(d)) for (const sc of d as ScanLine[]) allScans.push({ ...sc, boxNum: box.box_number })
    }
    const cureRes  = await fetch(`/api/cure-tags?customer=${encodeURIComponent(s.customer_name)}`)
    const cureData = await cureRes.json().catch(() => [])
    const carcass  = await loadCarcassSummary(s.customer_name, s.session_date)
    const html = buildPackoutHTML(s.customer_name, s.session_date, sortedBoxes, allScans, Array.isArray(cureData) ? cureData : [], carcass)
    const win = window.open('', '_blank')
    if (win) { win.document.write(html); win.document.close() }
  }

  // ── Start session + auto-create Box 1 ────────────────────────────────────────
  // Every route into the New Session form goes through here, so the Pack Date
  // can only ever start at today. Backdating stays possible — the field is
  // still editable, and a session genuinely packed yesterday needs it — but it
  // now has to be chosen rather than inherited.
  function openNewSession(scannedCode: string | null = null) {
    setNewPick(null)
    setNewPickCode(scannedCode)
    setRetailMode(false)
    setCustomer('')
    setBoxType('USDA')
    setCmc(false)
    setDate(isoDate())
    setShowNewForm(true)
  }

  // The animal scans pin the session; they don't stand in its way (Charlie,
  // 2026-09-16). A name and a loaded PLU list is all it takes to start —
  // what the scans buy is a session that knows which animal it is, and a red
  // banner when the card in hand belongs to a different one. Fat and pet food
  // going back to inventory have no carcass at all (Chris, 2026-09-18).
  const canStartNew = !!customer.trim() && pluLoaded

  async function startSession() {
    const cust = customer.trim()
    if (!canStartNew) return
    // Normalize the state too — a trailing space typed in the form would
    // otherwise split every later box/input onto a different session key.
    setCustomer(cust)
    enterSession()
    const res = await fetch('/api/boxes', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ customer_name: cust, pack_date: date, box_number: 1, is_final: false }),
    })
    // A customer with one open retail order is packing that order; tie Box 1
    // to it without the "Link retail order" trip (Charlie, 2026-10-28).
    const box = await autoLinkOrder(await res.json() as BoxRecord, cust)
    setBoxes([box])
    setActiveBox(box)
    setScans([])
    setCurrentStatus('scanning')
    setLabelFlags(flagsForType(boxType, DEFAULT_FLAGS))
    // The animal it was started from, if any. Clearing the card ref here too:
    // a typed session used to inherit the last scanned card's id, and its cure
    // seals linked to the previous customer's sheet.
    const pick = newPick
    setNewPick(null)
    sessionCiRef.current = pick?.ci_id ?? null
    setSessionLinked(!!pick?.appointment_id)
    const rec = await ensureSession(cust, date, { start: true, box_type: boxType, cmc, ...(pick
      ? { linked_appointment_id: pick.appointment_id, linked_cutting_instruction_id: pick.ci_id }
      : {}) })
    setCurrentSessionId(rec?.id ?? null)
    if (rec) setCurrentStatus(rec.status)
    setSharedYield(null)
    let existingInputs: ProcessingInput[] = []
    try {
      const data: unknown = await fetch(`/api/processing/inputs?customer_name=${encodeURIComponent(cust)}&session_date=${date}`).then(r => r.json())
      if (Array.isArray(data)) existingInputs = data as ProcessingInput[]
    } catch { /* the list reloads on the next scan */ }
    // Started off a carcass tag: that tag is the session's first input, so
    // nobody scans it twice (and the rail pull happens now). A carcass tapped
    // off a list because its tag wouldn't scan goes in by id and says so on
    // the record — "not scanned" — the same way the cut schedule's hand link
    // does, so a yield that looks off can be traced to it.
    const code = pick?.carcass_code ?? null
    const already = existingInputs.some(i =>
      (code && (i.box_identifier ?? '').toUpperCase() === code) ||
      (pick?.harvest_log_id && i.linked_harvest_id === pick.harvest_log_id))
    if (code && !already) {
      try {
        const body = pick?.picked && pick.harvest_log_id
          ? { session_date: date, customer_name: cust, pack_date: date, harvest_log_id: pick.harvest_log_id, notes: "Picked on New Session - tag would not scan (not scanned)" }
          : { session_date: date, customer_name: cust, pack_date: date, box_identifier: code, input_type: 'carcass', source_type: 'general' }
        const inp: ProcessingInput = await fetch('/api/processing/inputs', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).then(r => r.json())
        if (inp?.id) existingInputs = [...existingInputs, inp]
      } catch { /* scan the tag in the session instead */ }
    }
    setInputs(existingInputs)
    loadSharedYield(cust, date)
    if (pick?.ci_id) await pullCardCarcasses(pick.ci_id, cust, date)
  }

  // ── Reopen an existing session ───────────────────────────────────────────────
  // Returns the session's boxes so a caller can decide whether to stand up a
  // fresh one (the cure-packaging flow needs an open box ready to scan into).
  async function startSessionFromExisting(cust: string, dt: string): Promise<BoxRecord[]> {
    if (!pluLoaded) return []
    // A session opened any way but a card scan doesn't know its sheet.
    // handleCiScan re-sets this right after, when a card IS what opened it.
    sessionCiRef.current = null
    const existing = sessions.find(s => s.customer_name === cust && s.session_date === dt)
    const existingStatus = existing?.status ?? 'scanning'
    const existingType   = normalizeBoxType(existing?.box_type)
    setSessionLinked(!!existing?.linked_appointment_id)
    if (existing?.linked_cutting_instruction_id) sessionCiRef.current = existing.linked_cutting_instruction_id
    setCustomer(cust)
    setDate(dt)
    enterSession()
    setCurrentStatus(existingStatus)
    setBoxType(existingType)
    setCmc(existing?.cmc ?? false)
    setLabelFlags(flagsForType(existingType, DEFAULT_FLAGS))
    // A hung or failing box/scan fetch here used to leave the session screen up
    // with no boxes and nothing to scan into — dead in the water with no error
    // shown (Jill, 2026-08-19: "screen will freeze" after opening a session).
    // Time-box the loads and bail back to the session list on any failure.
    try {
      const rec = await ensureSession(cust, dt)
      setCurrentSessionId(rec?.id ?? null)
      // The list this was opened off can be behind, so go by the record itself.
      if (rec) {
        const type = normalizeBoxType(rec.box_type)
        setCurrentStatus(cur => cur === existingStatus ? rec.status : cur)   // unless a button was pressed meanwhile
        if (type !== existingType) { setBoxType(type); setLabelFlags(flagsForType(type, DEFAULT_FLAGS)) }
        setCmc(rec.cmc ?? false)
      }
      const res = await fetch(`/api/boxes?customer_name=${encodeURIComponent(cust)}&date=${dt}`, { signal: AbortSignal.timeout(15000) })
      const loadedBoxes: BoxRecord[] = await res.json().catch(() => [])
      const sorted = [...loadedBoxes].sort((a, b) => a.box_number - b.box_number)
      setBoxes(sorted)
      const openBox = sorted.find(b => !b.is_closed) ?? sorted[sorted.length - 1] ?? null
      setActiveBox(openBox)
      if (openBox) {
        const scanRes  = await fetch(`/api/boxes/scans?box_id=${openBox.id}`, { signal: AbortSignal.timeout(15000) })
        const scanData = await scanRes.json().catch(() => [])
        setScans(Array.isArray(scanData) ? ([...scanData] as ScanLine[]).reverse() : [])
      }
      setSharedYield(null)
      fetch(`/api/processing/inputs?customer_name=${encodeURIComponent(cust)}&session_date=${dt}`)
        .then(r => r.json())
        .then((d: unknown) => { if (Array.isArray(d)) setInputs(d as ProcessingInput[]) })
        .catch(() => {})
      loadSharedYield(cust, dt)
      return sorted
    } catch {
      window.alert(`Couldn't open ${cust}'s session — check the connection and try again.`)
      restoreList.current = true
      setStarted(false)
      return []
    }
  }

  // ── Cure packaging: a tray seal scanned with no open box jumps to its owner ──
  // The sliced bacon comes over with its seal on the tray. Scanning it — from
  // the sessions screen or a session whose boxes are all closed — opens that
  // customer's session, pulls the tag out of cure, and stands up a fresh box.
  // The packager just scans packages until the next tray's seal arrives.
  async function handleTraySeal(tagNumber: string) {
    if (traySealBusyRef.current) return
    traySealBusyRef.current = true
    try {
      const res = await fetch(`/api/cure-tags?tag=${encodeURIComponent(tagNumber)}`)
      const tag: CureTag | null = await res.json().catch(() => null)
      if (!tag) {
        // Not a cure seal — maybe the seal on a smokehouse job arriving at the
        // bench to be packed. That taps its whole load out of the house and
        // opens its customer's session, the way a ham seal does out of cure.
        const sealJob = await smokehouseJobBySeal(tagNumber)
        if (sealJob) {
          const inHouse = !!sealJob.smoke_in_at && !sealJob.smoke_out_at
          if (inHouse) {
            await fetch('/api/value-add', {
              method:  'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body:    JSON.stringify({ id: sealJob.id, smoke_out_at: new Date().toISOString() }),
            })
          }
          if (sealJob.customer_name) {
            const dt = isoDate()
            const sorted = await startSessionFromExisting(sealJob.customer_name, dt)
            if (!sorted.some(b => !b.is_closed)) await addBoxTo(sealJob.customer_name, dt, sorted)
          }
          setLastKind('ok')
          setLastItem(`🔥 ${sealJob.output_item_name || sealJob.description} · ${sealJob.customer_name ?? 'CMC shelf stock'}${sealJob.load?.batch_code ? ` · batch ${sealJob.load.batch_code}` : ''}${inHouse ? ' — out of the house ✓' : ''}${sealJob.customer_name ? ' · scan packages' : ''}`)
          setFlash('ok')
          setTimeout(() => setFlash(null), 3000)
          return
        }
        const msg = `Seal ${tagNumber} isn't tagged to a customer — tag it in from their session first`
        if (!startedRef.current) window.alert(msg)
        else {
          setLastKind('warn'); setLastItem(`🏷 ${msg}`)
          setFlash('warn'); setTimeout(() => setFlash(null), 4000)
        }
        return
      }
      if (tag.status === 'curing') {
        await fetch('/api/cure-tags', {
          method:  'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ id: tag.id, status: 'done' }),
        })
      }
      // A ham reaching the bench is out of the house: if its load is still
      // tapped in, tap it out — every job on the truck at once (Charlie,
      // 2026-10-26). The pack-out goes ahead either way.
      if (tag.load_id) {
        try {
          const l = await fetch(`/api/value-add/loads?id=${encodeURIComponent(tag.load_id)}`).then(r => r.json())
          const inHouse = (l?.jobs ?? []).find((j: { smoke_in_at: string | null; smoke_out_at: string | null }) => j.smoke_in_at && !j.smoke_out_at)
          if (inHouse) {
            await fetch('/api/value-add', {
              method:  'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body:    JSON.stringify({ id: inHouse.id, smoke_out_at: new Date().toISOString() }),
            })
          }
        } catch { /* the bench still packs the piece */ }
      }
      const dt = tag.session_date ?? isoDate()
      const sorted = await startSessionFromExisting(tag.customer_name, dt)
      if (!sorted.some(b => !b.is_closed)) await addBoxTo(tag.customer_name, dt, sorted)
      setLastKind('ok')
      setLastItem(`🏷 ${tag.product} · ${tag.customer_name}${tag.status === 'curing' ? ' — out of cure ✓' : ''} · scan packages`)
      setFlash('ok')
      setTimeout(() => setFlash(null), 3000)
    } finally {
      traySealBusyRef.current = false
    }
  }

  // ── Cut card / packing-slip barcode: CI-xxxxxxxx opens its session ─────────
  // The cut card and packaging sheet print a barcode carrying its instruction
  // id. One scan opens (or starts) that customer's session under the office's
  // spelling — no typing, and the card in hand IS the check that the right
  // session is open (Charlie, 2026-08-27). The session then remembers WHICH
  // sheet was scanned: cure seals tagged in it link to that instruction, so a
  // two-hog customer's pieces land on the right animal, and scanning the next
  // animal's card mid-cut moves the link with it (Charlie, 2026-09-01).
  async function handleCiScan(raw: string) {
    if (!pluLoaded) return
    const hit = resolveCiScan(raw, custNames)
    if (!hit) return
    const dt = isoDate()
    // No session for this card today yet: a session starts on the tag AND the
    // card, so open New Session with the card in and wait for the tag
    // (Charlie, 2026-09-13). Inside an open session a card still moves it.
    if (!startedRef.current && !sessions.some(s => s.customer_name === hit.name && s.session_date === dt)) {
      openNewSession(raw)
      return
    }
    const sorted = await startSessionFromExisting(hit.name, dt)
    sessionCiRef.current = hit.ciId
    // The card names the animal: keep it on the session, so the card on screen,
    // the box label and the cure seals all answer from the same place. A card
    // scanned mid-cut moves the session to that animal (Charlie, 2026-09-01).
    fetch(`/api/scanner/animal?code=${encodeURIComponent(raw)}`).then(r => r.json()).then((a: { appointment_id?: string | null }) =>
      fetch('/api/processing/sessions', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_name: hit.name, session_date: dt, linked_cutting_instruction_id: hit.ciId, ...(a.appointment_id ? { linked_appointment_id: a.appointment_id } : {}) }),
      }).then(() => { if (a.appointment_id) setSessionLinked(true) }),
    ).catch(() => {})
    if (!sorted.some(b => !b.is_closed)) await addBoxTo(hit.name, dt, sorted)
    setLastKind('ok')
    setLastItem(`📋 ${hit.name} — session open off the cut card · scan packages`)
    setFlash('ok')
    setTimeout(() => setFlash(null), 3000)
    await pullCardCarcasses(hit.ciId, hit.name, dt)
  }

  // ── A cut card's carcasses, in as inputs ─────────────────────────────────────
  // A card linked to several animals prints once, with one barcode, and scanning
  // it puts every carcass assigned to it into the session (Charlie,
  // 2026-09-28). Only whole animals: a half or a quarter doesn't say which side
  // is on the table, so those tags still get scanned. Nothing already cut or
  // already an input anywhere comes in again — the route refuses a carcass
  // linked twice, and a card that covers last week's animals must not pull them
  // into today's yield.
  async function pullCardCarcasses(ciId: string, cust: string, dt: string) {
    try {
      const card: { carcasses?: { harvest_log_id: string; code: string; portion: string; status: string | null }[]; unassigned_slots?: number } =
        await fetch(`/api/scanner/animal?card=${encodeURIComponent(ciId)}`).then(r => r.json())
      const all = card.carcasses ?? []
      if (!all.length && !card.unassigned_slots) return
      const have: ProcessingInput[] = await fetch(`/api/processing/inputs?customer_name=${encodeURIComponent(cust)}&session_date=${dt}`)
        .then(r => r.json()).then(d => (Array.isArray(d) ? d : [])).catch(() => [])
      const added: ProcessingInput[] = []
      const toScan: string[] = []
      for (const c of all) {
        if (have.some(i => i.linked_harvest_id === c.harvest_log_id)) continue
        if (c.status === 'cut') continue
        if (c.portion !== 'Whole') { toScan.push(c.code); continue }
        const res = await fetch('/api/processing/inputs', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_date: dt, customer_name: cust, pack_date: dt, harvest_log_id: c.harvest_log_id,
            notes: 'Added from the cut card scan (tag not scanned)' }),
        })
        if (res.ok) added.push(await res.json())
      }
      if (added.length) {
        setInputs(prev => [...prev, ...added.filter(a => !prev.some(p => p.id === a.id))])
        setShowInputs(true)
        loadSharedYield(cust, dt)
      }
      const parts = [
        added.length ? `${added.length} carcass${added.length === 1 ? '' : 'es'} added from the card` : '',
        toScan.length ? `scan the half/quarter tag${toScan.length === 1 ? '' : 's'}: ${toScan.join(', ')}` : '',
        card.unassigned_slots ? `⚠ ${card.unassigned_slots} animal${card.unassigned_slots === 1 ? '' : 's'} on this card have no carcass assigned` : '',
      ].filter(Boolean)
      if (parts.length) {
        setLastKind(card.unassigned_slots ? 'bad' : 'ok')
        setLastItem(`📋 ${cust} — ${parts.join(' · ')}`)
      }
    } catch { /* the tags can still be scanned by hand */ }
  }

  // ── Rename the open session's customer ───────────────────────────────────────
  // Re-keys this session's boxes/inputs/record to the new name (same date), then
  // re-points the open view at the new key. Boxes carry the name, so we reload.
  async function renameCustomer() {
    const next = nameDraft.trim()
    setEditingName(false)
    if (!next || next === customer) { setNameDraft(customer); return }
    const prev = customer
    setRenameBusy(true)
    try {
      const res = await fetch('/api/processing/sessions/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_date: date, old_name: prev, new_name: next }),
      })
      if (!res.ok) {
        const d = await res.json().catch(() => ({} as { error?: string }))
        window.alert(`Rename failed: ${d.error ?? res.statusText}`)
        setNameDraft(prev)
        return
      }
      // Re-point the open view at the new key
      setCustomer(next)
      const bRes = await fetch(`/api/boxes?customer_name=${encodeURIComponent(next)}&date=${date}`)
      const loaded: BoxRecord[] = await bRes.json().catch(() => [])
      const sorted = [...loaded].sort((a, b) => a.box_number - b.box_number)
      setBoxes(sorted)
      const openBox = sorted.find(b => b.id === activeBox?.id) ?? sorted.find(b => !b.is_closed) ?? sorted[sorted.length - 1] ?? null
      setActiveBox(openBox)
      fetch(`/api/processing/inputs?customer_name=${encodeURIComponent(next)}&session_date=${date}`)
        .then(r => r.json())
        .then((d: unknown) => { if (Array.isArray(d)) setInputs(d as ProcessingInput[]) })
        .catch(() => {})
      loadSharedYield(next, date)
    } catch {
      window.alert('Rename failed — network error')
      setNameDraft(prev)
    } finally {
      setRenameBusy(false)
    }
  }

  // ── Start a scanning session straight from an in-progress retail order ───────
  // Opens (or creates) a session for the order's customer with Box 1 pre-linked to
  // the order, so Jill's built order populates right into the scanner.
  async function startSessionFromOrder(order: RetailOrderLite) {
    if (!pluLoaded) return
    const cust = order.customer_name
    const dt   = isoDate()   // pack date = today
    const stored = sessions.find(s => s.customer_name === cust && s.session_date === dt)
    const storedType = stored?.box_type ? normalizeBoxType(stored.box_type) : undefined
    const uiType = storedType ?? 'USDA'
    setCustomer(cust)
    setDate(dt)
    enterSession()
    setCurrentStatus('scanning')
    setBoxType(uiType)
    setCmc(stored?.cmc ?? false)
    setLabelFlags(flagsForType(uiType, DEFAULT_FLAGS))
    // No type goes along — never force USDA onto a session that may already be
    // tagged Custom. What the record says comes back and is what shows.
    const rec = await ensureSession(cust, dt, { start: true })
    setCurrentSessionId(rec?.id ?? null)
    if (rec) {
      setCurrentStatus(rec.status)
      setCmc(rec.cmc ?? false)
      if (rec.box_type && normalizeBoxType(rec.box_type) !== uiType) {
        setBoxType(normalizeBoxType(rec.box_type))
        setLabelFlags(flagsForType(normalizeBoxType(rec.box_type), DEFAULT_FLAGS))
      }
    }

    // Reuse an existing session's boxes for this customer+date if any, else make Box 1.
    const res = await fetch(`/api/boxes?customer_name=${encodeURIComponent(cust)}&date=${dt}`)
    let sorted = ([...(await res.json().catch(() => []))] as BoxRecord[]).sort((a, b) => a.box_number - b.box_number)
    if (sorted.length === 0) {
      const cr = await fetch('/api/boxes', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ customer_name: cust, pack_date: dt, box_number: 1, is_final: false, order_id: order.id, box_label: cust }),
      })
      sorted = [await cr.json() as BoxRecord]
    } else if (!sorted.some(b => b.order_id === order.id)) {
      // Boxes already exist but none linked yet → link the first open one.
      const target = sorted.find(b => !b.is_closed) ?? sorted[0]
      await fetch('/api/boxes', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ id: target.id, order_id: order.id, box_label: (target.box_label?.trim() || cust) }),
      })
      sorted = sorted.map(b => b.id === target.id ? { ...b, order_id: order.id, box_label: (target.box_label?.trim() || cust) } : b)
    }
    setBoxes(sorted)
    const openBox = sorted.find(b => !b.is_closed) ?? sorted[sorted.length - 1] ?? null
    setActiveBox(openBox)
    if (openBox) {
      const scanRes  = await fetch(`/api/boxes/scans?box_id=${openBox.id}`)
      const scanData = await scanRes.json().catch(() => [])
      setScans(Array.isArray(scanData) ? ([...scanData] as ScanLine[]).reverse() : [])
    } else {
      setScans([])
    }
    loadOrders()
    setSharedYield(null)
    fetch(`/api/processing/inputs?customer_name=${encodeURIComponent(cust)}&session_date=${dt}`)
      .then(r => r.json())
      .then((d: unknown) => { if (Array.isArray(d)) setInputs(d as ProcessingInput[]) })
      .catch(() => {})
    loadSharedYield(cust, dt)
  }

  // ── Add new box ───────────────────────────────────────────────────────────────
  async function addBox(isFinal: boolean) {
    if (!customer) return
    await addBoxTo(customer, date, boxes, isFinal)
  }

  // Session and sibling boxes passed in, so a repack can open a box in the same
  // tick it sets the customer — before that state has flushed.
  async function addBoxTo(cust: string, dt: string, siblings: BoxRecord[], isFinal = false) {
    if (!cust || addBoxInFlight.current) return
    addBoxInFlight.current = true
    try {
      // The server numbers the box off the database; this is only a floor.
      const nextNum = siblings.length > 0 ? Math.max(...siblings.map(b => b.box_number)) + 1 : 1
      // Box 2 of an order is still that order. Only linked boxes count toward
      // the order's fill, so a session packing one order carries the link
      // onto every box it adds; a session whose boxes point at different
      // orders (or none) leaves the new box for the packer to link.
      //
      // Only when the session IS that customer, though. A shared session like
      // "CMC RETAIL" packs a different retail customer into every box, and box
      // 2 was coming up linked to — and labelled for — box 1's customer
      // (Annalea, 2026-11-20: "The first box scanned in will carry over to
      // next box"). There the new box starts blank for the packer to link.
      const linked = siblings.filter(b => b.order_id)
      const sameOrder = linked.length > 0 && linked.every(b => b.order_id === linked[0].order_id)
      const orderName = sameOrder
        ? (orders.find(o => o.id === linked[0].order_id)?.customer_name ?? linked[0].box_label ?? '')
        : ''
      const orderId = sameOrder && sameName(orderName, cust) ? linked[0].order_id : null
      const res = await fetch('/api/boxes', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ customer_name: cust, pack_date: dt, box_number: nextNum, is_final: isFinal, ...(orderId ? { order_id: orderId, box_label: linked[0].box_label?.trim() || cust } : {}) }),
      })
      if (!res.ok) { window.alert('Could not add a box — try again.'); return }
      const box: BoxRecord = await res.json()
      setBoxes(prev => [...prev, box])
      setScans([])
      setActiveBox(box)
    } finally {
      addBoxInFlight.current = false
    }
  }

  // ── Switch active box (loads its scans) ──────────────────────────────────────
  async function switchBox(box: BoxRecord) {
    setActiveBox(box)
    const res  = await fetch(`/api/boxes/scans?box_id=${box.id}`)
    const data = await res.json()
    setScans(Array.isArray(data) ? ([...data] as ScanLine[]).reverse() : [])
  }

  // ── Toggle is_final on active box ────────────────────────────────────────────
  async function toggleFinal() {
    const box = activeBox
    if (!box) return
    const newVal = !box.is_final
    await fetch('/api/boxes', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ id: box.id, is_final: newVal }),
    })
    const updated = { ...box, is_final: newVal }
    setBoxes(prev => prev.map(b => b.id === box.id ? updated : b))
    setActiveBox(updated)
  }

  // ── Set a per-box recipient label (for retail orders scanned under one session) ─
  async function saveBoxLabel(box: BoxRecord, value: string) {
    const trimmed = value.trim()
    const next    = trimmed || null
    if ((box.box_label ?? null) === next) return
    // Optimistic update so the field + tab reflect it immediately
    setBoxes(prev => prev.map(b => b.id === box.id ? { ...b, box_label: next } : b))
    setActiveBox(prev => prev && prev.id === box.id ? { ...prev, box_label: next } : prev)
    await fetch('/api/boxes', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ id: box.id, box_label: next }),
    })
  }

  // ── Tie a fresh box to the customer's open order, when there is exactly one ──
  // Robert Gonzales's session was typed into New Session rather than started
  // off the Ready to Pack card, so his box carried no order and nothing he
  // scanned reached the order's fill (Charlie, 2026-10-28: "should be
  // automatically attaching"). A name that matches one open order is not a
  // guess. Two open orders for the same name is, so that stays a manual link.
  async function autoLinkOrder(box: BoxRecord, cust: string): Promise<BoxRecord> {
    if (box.order_id) return box
    try {
      const res  = await fetch('/api/orders', { signal: AbortSignal.timeout(8000) })
      const data = await res.json().catch(() => [])
      const name = cust.trim().toLowerCase()
      const open = (Array.isArray(data) ? data as RetailOrderLite[] : [])
        .filter(o => o.status !== 'fulfilled' && o.customer_name.trim().toLowerCase() === name)
      if (open.length !== 1) return box
      const order = open[0]
      const nextLabel = box.box_label?.trim() || order.customer_name
      const upd = await fetch('/api/boxes', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ id: box.id, order_id: order.id, box_label: nextLabel }),
      })
      if (!upd.ok) return box
      setOrders(prev => prev.some(o => o.id === order.id) ? prev : [...prev, order])
      return { ...box, order_id: order.id, box_label: nextLabel }
    } catch {
      return box   // the manual link is still there
    }
  }

  // ── Tie a box to a retail order ──────────────────────────────────────────────
  async function linkOrder(box: BoxRecord, order: RetailOrderLite) {
    setShowOrderPicker(false)
    // Auto-fill the box recipient from the order if it's still blank — or if
    // it is only the name of the order this box was linked to before, which
    // nobody typed and which would print the wrong customer on the label.
    const prevName = box.order_id ? orders.find(o => o.id === box.order_id)?.customer_name : undefined
    const typed    = box.box_label?.trim() && !(prevName && sameName(box.box_label, prevName))
    const nextLabel = typed ? box.box_label : order.customer_name
    setBoxes(prev => prev.map(b => b.id === box.id ? { ...b, order_id: order.id, box_label: nextLabel } : b))
    setActiveBox(prev => prev && prev.id === box.id ? { ...prev, order_id: order.id, box_label: nextLabel } : prev)
    await fetch('/api/boxes', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ id: box.id, order_id: order.id, box_label: nextLabel }),
    })
  }
  async function unlinkOrder(box: BoxRecord) {
    // The label the link filled in goes with it; a name typed by hand stays.
    const orderName = orders.find(o => o.id === box.order_id)?.customer_name
    const label = orderName && box.box_label && sameName(box.box_label, orderName) ? null : (box.box_label ?? null)
    setBoxes(prev => prev.map(b => b.id === box.id ? { ...b, order_id: null, box_label: label } : b))
    setActiveBox(prev => prev && prev.id === box.id ? { ...prev, order_id: null, box_label: label } : prev)
    await fetch('/api/boxes', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ id: box.id, order_id: null, box_label: label }),
    })
  }
  const linkedOrder = activeBox?.order_id ? orders.find(o => o.id === activeBox.order_id) ?? null : null

  // ── Close box + auto-print label ─────────────────────────────────────────────
  // The totals are the server's answer, computed off the scans it holds — this
  // no longer sends its own. If the list on screen had drifted from what was
  // saved, the closed box comes back with the real numbers and the scan list is
  // refreshed to match, so the crew sees the extra package here rather than
  // finding it on the printed label (Chris, 2026-08-07).
  async function closeBox() {
    const box = activeBox
    if (!box || box.is_closed) return
    // Closing an empty box printed a 0-cut label; there's nothing to label.
    if (!scansRef.current.length) { await retireEmptyBox(box, 'Nothing is scanned into this box. '); return }
    setTakeOut(false)
    const snap = scansRef.current
    const res  = await fetch('/api/boxes', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ id: box.id, is_closed: true }),
    })
    const saved: BoxRecord | null = res.ok ? await res.json().catch(() => null) : null
    const closed: BoxRecord = saved ?? {
      ...box,
      is_closed: true,
      total_weight_lbs: snap.reduce((s, sc) => s + (Number(sc.weight_lbs) || 0), 0),
      total_cuts: snap.length,
    }
    setBoxes(prev => prev.map(b => b.id === box.id ? closed : b))
    setActiveBox(closed)
    if (closed.total_cuts !== snap.length) {
      const fresh = await fetch(`/api/boxes/scans?box_id=${box.id}`).then(r => r.json()).catch(() => null)
      if (Array.isArray(fresh)) setScans(([...fresh] as ScanLine[]).reverse())
      setLastKind('warn')
      setLastItem(
        `Box ${closed.box_number} closed at ${closed.total_cuts} cuts · ${Number(closed.total_weight_lbs).toFixed(2)} lb ` +
        `— the list on screen showed ${snap.length}. The list above is now what's saved: if a package is on it twice, ` +
        `reopen the box, remove the extra line with ×, and close it again to reprint.`
      )
      setFlash('warn')
      setTimeout(() => setFlash(null), 9000)
    }
    openPrintWindow(closed, snap, labelFlags)
  }

  // ── Box is empty: the rest was pulled without being scanned out ────────────
  // Charlie, 2026-09-28: every package he could find was taken out and the box
  // was empty, but lines were still on it. Those are written off as missing —
  // kept on record, not silently deleted — and the box is retired.
  async function writeOffEmptyBox() {
    const box = activeBox
    if (!box || box.is_closed) return
    const left = scansRef.current
    // Nothing listed and nothing in it: there's nothing missing to write off,
    // the box is just done with.
    if (!left.length) { await retireEmptyBox(box); return }
    const lbs  = left.reduce((s, sc) => s + (Number(sc.weight_lbs) || 0), 0)
    const what = left.length
      ? `${left.length} package${left.length !== 1 ? 's' : ''} · ${lbs.toFixed(2)} lb`
      : 'nothing'
    const note = window.prompt(
      `Box ${box.box_number} is physically empty?\n\n${what} still on this box will be written off as MISSING ` +
      `(pulled without scanning out) and the box retired.\n\nOptional note:`, '')
    if (note === null) return
    setTakeOut(false)
    const res  = await fetch('/api/boxes/writeoff', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ box_id: box.id, reason: 'missing', note: note.trim() || null }),
    })
    const data = await res.json().catch(() => ({} as { error?: string }))
    if (!res.ok) {
      setLastKind('bad'); setLastItem((data as { error?: string }).error ?? 'Could not write off that box')
      setFlash('bad'); setTimeout(() => setFlash(null), 4000)
      return
    }
    await dropRetiredBox(box)
    setLastKind('warn')
    setLastItem(`Box ${box.box_number} written off — ${what} recorded as missing`)
    setFlash('warn'); setTimeout(() => setFlash(null), 5000)
  }

  // Off the screen once the server has retired it, onto the next box.
  async function dropRetiredBox(box: BoxRecord) {
    const remaining = boxesRef.current.filter(b => b.id !== box.id)
    setBoxes(remaining)
    setSessionScans(prev => prev.filter(sc => sc.box_id !== box.id))
    const next = remaining[remaining.length - 1] ?? null
    if (next) await switchBox(next)
    else { setActiveBox(null); setScans([]) }
    loadSessions()
  }

  // ── An empty box: retire it ──────────────────────────────────────────────────
  // Charlie, 2026-09-28: "on the empty box just retire." A box with nothing in
  // it kept counting as a box on the session, the freezer list and Load Out,
  // and closing it printed a 0-cut label under its serial. It goes through the
  // write-off route (reason 'other', no lines) so the serial it wore is still
  // on record, and it offers itself when the last package comes out rather
  // than waiting for someone to find a button.
  async function retireEmptyBox(box: BoxRecord, why = '') {
    if (!window.confirm(
      `${why}Box ${box.box_number} is empty — retire it?\n\n` +
      `It comes off this session, the freezer list and Load Out, and its label can't be printed again. ` +
      `Cancel keeps it open to fill.`)) return false
    setTakeOut(false)
    const res = await fetch('/api/boxes/writeoff', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ box_id: box.id, reason: 'other', note: 'Empty box retired' }),
    })
    const data = await res.json().catch(() => ({} as { error?: string }))
    if (!res.ok) {
      setLastKind('bad'); setLastItem((data as { error?: string }).error ?? 'Could not retire that box')
      setFlash('bad'); setTimeout(() => setFlash(null), 4000)
      return false
    }
    await dropRetiredBox(box)
    setLastKind('ok')
    setLastItem(`Box ${box.box_number} was empty — retired`)
    setFlash('ok'); setTimeout(() => setFlash(null), 3000)
    return true
  }

  // ── Reopen a closed box ──────────────────────────────────────────────────────
  // Closing was one-way, so a box shut by mistake — or one that turns out to have
  // room left — meant a hand edit in the database. The totals stay as they are;
  // closing it again recomputes them from the scans.
  async function reopenBox(box: BoxRecord) {
    if (!box.is_closed) return
    // The label in the printer already states this box's weight and cut count.
    // Adding to it makes that label wrong, so say so before opening it back up.
    const msg = box.total_cuts
      ? `Reopen Box ${box.box_number}? It's labelled ${Number(box.total_weight_lbs ?? 0).toFixed(2)} lb / ${box.total_cuts} cuts — anything you add now means reprinting that label.`
      : `Reopen Box ${box.box_number}?`
    if (!window.confirm(msg)) return
    await fetch('/api/boxes', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ id: box.id, is_closed: false }),
    })
    const reopened = { ...box, is_closed: false }
    setBoxes(prev => prev.map(b => b.id === box.id ? reopened : b))
    // Make it the box being scanned into — reopening one and then scanning into
    // whatever was active before is how meat lands in the wrong box.
    setActiveBox(reopened)
    const res  = await fetch(`/api/boxes/scans?box_id=${box.id}`)
    const data = await res.json()
    setScans(Array.isArray(data) ? ([...data] as ScanLine[]).reverse() : [])
    setTimeout(() => scanRef.current?.focus(), 80)
  }

  // ── Print label ───────────────────────────────────────────────────────────────
  // `format` forces a layout; left off, the label route decides — a box headed
  // to value add prints the WIP tag instead of the finished box label.
  function openPrintWindow(box: BoxRecord, _labelScans: ScanLine[], flags: LabelFlags = labelFlags, format?: 'std' | 'wip' | 'pretag') {
    const p = new URLSearchParams({ box_id: box.id })
    if (!flags.usda_bug)     p.set('usda',   '0')
    if (flags.retail_exempt) p.set('exempt', '1')
    if (flags.not_for_sale)  p.set('nfs',    '1')
    if (flags.not_for_human) p.set('pet',    '1')
    if (format)              p.set('format', format)
    if (labelRoll !== '4in') p.set('roll', labelRoll)
    const url = `/api/boxes/label?${p}`
    const win = window.open(url, '_blank')
    // A pop-up blocker swallows this without a word: no tab, no dialog, no
    // error — Charlie, 2026-09-29, "Not printing a label for me", three
    // clicks on Print Label and nothing on the station. The blocker hands back
    // null, so say so on screen and leave a plain link the browser will allow.
    // The breadcrumb puts it in the feedback diagnostics next time.
    addBreadcrumb('nav', `label → ${win ? 'opened' : 'BLOCKED'} ${url}`)
    if (win) { setLabelUrl(null); return }
    setLabelUrl(url)
    setLastKind('bad')
    setLastItem('This browser blocked the label window — nothing went to the printer. Allow pop-ups for this site, or open the label with the link below.')
    setFlash('bad')
    setTimeout(() => setFlash(null), 6000)
  }

  // Mirrors the label route's auto-recognition so the scanner can say up front
  // which tag is about to come out of the printer.
  const WIP_RE = /\b(wip|work in progress|value ?add)\b/i
  const boxPrintsWIP = (box: BoxRecord | null) =>
    !!box && (WIP_RE.test(box.box_label || '') || currentStatus === 'value_add')

  // ── Remove a scan ─────────────────────────────────────────────────────────────
  async function removeScan(id: string) {
    await fetch(`/api/boxes/scans?id=${id}`, { method: 'DELETE' })
    setScans(prev => prev.filter(s => s.id !== id))
    setSessionScans(prev => prev.filter(s => s.id !== id))
  }

  // ── Delete a box (and all its scans) ─────────────────────────────────────────
  async function deleteBox(box: BoxRecord) {
    const msg = box.is_closed
      ? `Delete Box ${box.box_number}? This will permanently remove it and all ${box.total_cuts} scans.`
      : `Delete Box ${box.box_number} and all its scans?`
    if (!window.confirm(msg)) return
    await fetch(`/api/boxes?id=${box.id}`, { method: 'DELETE' })
    const remaining = boxes.filter(b => b.id !== box.id)
    setBoxes(remaining)
    if (activeBox?.id === box.id) {
      const next = remaining[remaining.length - 1] ?? null
      setActiveBox(next)
      if (next) {
        const res  = await fetch(`/api/boxes/scans?box_id=${next.id}`)
        const data = await res.json()
        setScans(Array.isArray(data) ? ([...data] as ScanLine[]).reverse() : [])
      } else {
        setScans([])
      }
    }
  }

  // ── Reassign a box to another session ────────────────────────────────────────
  // Moves the box (scans follow via box_id) to the target session, renumbered
  // after the target's boxes, then auto-prints a fresh label with the new info.
  async function reassignBoxTo(box: BoxRecord, tgtCust: string, tgtDate: string) {
    setReassignBusy(true)
    try {
      const res = await fetch('/api/boxes/reassign', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ box_id: box.id, target: { customer_name: tgtCust, session_date: tgtDate } }),
      })
      const data = await res.json().catch(() => ({} as { error?: string }))
      if (!res.ok) {
        window.alert(`Reassign failed: ${(data as { error?: string }).error ?? res.statusText}`)
        return
      }
      const moved = data as BoxRecord
      const remaining = boxes.filter(b => b.id !== box.id)
      setBoxes(remaining)
      if (activeBox?.id === box.id) {
        const next = remaining[remaining.length - 1] ?? null
        setActiveBox(next)
        if (next) {
          const r = await fetch(`/api/boxes/scans?box_id=${next.id}`)
          const d = await r.json().catch(() => [])
          setScans(Array.isArray(d) ? ([...d] as ScanLine[]).reverse() : [])
        } else {
          setScans([])
        }
      }
      setLastKind('ok')
      setLastItem(`Box moved to ${tgtCust} — now Box ${moved.box_number} · printing new label`)
      setFlash('ok')
      setTimeout(() => setFlash(null), 2500)
      openPrintWindow(moved, [], labelFlags)   // label route re-reads the box, so it prints the new session info
      loadSessions()
    } catch {
      window.alert('Reassign failed — network error')
    } finally {
      setReassignBusy(false)
      setReassignBox(null)
      setReassignNewName('')
      scanRef.current?.focus()
    }
  }

  // ── Merge one box into another ───────────────────────────────────────────────
  // Two half-full boxes become one on the pallet, so the scans move to the box
  // that holds the meat and the emptied one goes away (Jill, 2026-09-10).
  // Numbers aren't shuffled up — the other labels are already printed — so the
  // session just loses a number, same as a reassign.
  async function mergeBoxInto(source: BoxRecord, target: BoxRecord) {
    setBoxMergeBusy(true)
    try {
      const res = await fetch('/api/boxes/merge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_box_id: source.id, target_box_id: target.id }),
      })
      const data = await res.json().catch(() => ({} as { error?: string }))
      if (!res.ok) {
        window.alert(`Merge failed: ${(data as { error?: string }).error ?? res.statusText}`)
        return
      }
      const merged = (data as { box: BoxRecord }).box
      const moved  = (data as { moved_scans?: number }).moved_scans ?? 0

      setBoxes(boxes.filter(b => b.id !== source.id).map(b => (b.id === merged.id ? merged : b)))
      // Whichever box was open, the meat is in the target now — follow it.
      if (activeBox?.id === source.id || activeBox?.id === merged.id) {
        setActiveBox(merged)
        const r = await fetch(`/api/boxes/scans?box_id=${merged.id}`)
        const d = await r.json().catch(() => [])
        setScans(Array.isArray(d) ? ([...d] as ScanLine[]).reverse() : [])
      }
      setLastKind('ok')
      setLastItem(`Box ${source.box_number} tipped into Box ${merged.box_number} — ${moved} cut${moved !== 1 ? 's' : ''} moved · printing new label`)
      setFlash('ok')
      setTimeout(() => setFlash(null), 2500)
      // The old box's label is wrong now and the target's is short — reprint it.
      openPrintWindow(merged, [], labelFlags)
      loadSessions()
    } catch {
      window.alert('Merge failed — network error')
    } finally {
      setBoxMergeBusy(false)
      setMergeBox(null)
      scanRef.current?.focus()
    }
  }

  // ── Look up a box by serial so a repack can open on the right customer ──────
  async function peekRepackBox(serial: string) {
    setRepackStartErr(''); setRepackPeek(null)
    if (!BOX_SERIAL_RE.test(serial)) return
    try {
      const res  = await fetch(`/api/boxes/unpack?serial=${encodeURIComponent(serial)}`)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setRepackStartErr((data as { error?: string }).error ?? 'Box not found'); return }
      setRepackPeek(data as BoxRecord)
    } catch { setRepackStartErr('Could not look that box up') }
  }

  // Open the box's own session and immediately take the box apart into it, so
  // the repack lands back on the customer the meat already belongs to.
  async function startRepackSession() {
    const box = repackPeek
    if (!box || !pluLoaded) return
    setRepackStartBusy(true)
    try {
      const cust = box.customer_name
      const dt   = box.pack_date
      setShowRepackStart(false)
      await startSessionFromExisting(cust, dt)
      await unpackBoxInto(cust, dt, (box.serial_number ?? repackSerial).toUpperCase())
    } finally {
      setRepackStartBusy(false)
      setRepackSerial('')
      setRepackPeek(null)
    }
  }

  // ── Edit Box ──────────────────────────────────────────────────────────────────
  // A box label scanned anywhere — in a session or from the session list — opens
  // Edit Box on that box. From there it's either "edit the contents" (open the
  // box in its own session, reopened, ready to scan in or Take out) or "repack
  // entire contents" (the old serial-scan behaviour, now one deliberate button).
  function openEditBoxFor(serial: string) {
    setRepackSerial(serial)
    setRepackPeek(null)
    setRepackStartErr('')
    setShowRepackStart(true)
    peekRepackBox(serial)
  }

  async function editBoxContents() {
    const box = repackPeek
    if (!box || !pluLoaded) return
    setRepackStartBusy(true)
    try {
      setShowRepackStart(false)
      const sorted = await startSessionFromExisting(box.customer_name, box.pack_date)
      const target = sorted.find(b => b.id === box.id) ?? box
      // No "are you sure" here: choosing Edit contents on a scanned label is
      // the answer. Closing it again recomputes the totals and prints the label.
      if (target.is_closed) {
        await fetch('/api/boxes', {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: target.id, is_closed: false }),
        })
      }
      const opened = { ...target, is_closed: false }
      setBoxes(prev => prev.map(b => b.id === opened.id ? opened : b))
      setActiveBox(opened)
      const res  = await fetch(`/api/boxes/scans?box_id=${opened.id}`)
      const data = await res.json().catch(() => [])
      setScans(Array.isArray(data) ? ([...data] as ScanLine[]).reverse() : [])
      setTakeOut(false)
      setLastKind('ok')
      setLastItem(`Box ${opened.box_number} open — scan to add, or turn on Take out to remove · Close Box prints the new label`)
      setFlash('ok')
      setTimeout(() => setFlash(null), 3500)
      setTimeout(() => scanRef.current?.focus(), 80)
    } finally {
      setRepackStartBusy(false)
      setRepackSerial('')
      setRepackPeek(null)
    }
  }

  // Repack entire contents. Inside a session the box is taken apart INTO that
  // session — it may be another customer's box being repacked here, as before.
  // From the session list it lands back on the box's own customer.
  async function repackEntireBox() {
    const box = repackPeek
    if (!box || !pluLoaded) return
    if (!startedRef.current) return startRepackSession()
    setShowRepackStart(false)
    const serial = (box.serial_number ?? repackSerial).toUpperCase()
    setRepackSerial('')
    setRepackPeek(null)
    await unpackBox(serial)
  }

  // ── Take out: scan a package to remove it from the open box ──────────────────
  // Matched on the exact barcode the gun read when it went in; failing that, the
  // same PLU at the same weight. A package with no weight on its label can only
  // be matched by PLU, so that's only trusted when there's exactly one of it.
  // Refs and setters only — doScan is a stable callback.
  async function takeOutScan(raw: string) {
    const box = activeBoxRef.current
    if (!box || box.is_closed) return
    const lines = scansRef.current
    const decoded = decodeBarcode(raw)
    const pluOnly = decoded ? null : decodePluFromBarcode(raw)
    const scannedPlu = decoded?.plu ?? pluOnly
    if (!scannedPlu) {
      setFlash('bad'); setLastKind('bad'); setLastItem('Not a package barcode'); setTimeout(() => setFlash(null), 1800)
      return
    }
    const { plu } = resolveProducerPlu(scannedPlu)
    let hit = lines.find(l => l.barcode === raw)
    if (!hit && decoded) hit = lines.find(l => l.plu_number === plu && Math.abs(Number(l.weight_lbs) - decoded.weightLbs) < 0.005)
    if (!hit && !decoded) {
      const same = lines.filter(l => l.plu_number === plu)
      if (same.length === 1) hit = same[0]
    }
    if (!hit) {
      setFlash('warn'); setLastKind('warn')
      setLastItem(`${pluMapRef.current[plu] ?? `PLU ${plu}`}${decoded ? ` · ${decoded.weightLbs.toFixed(2)} lb` : ''} — not in Box ${box.box_number}. Nothing removed${decoded ? '' : '; tap × on the line instead'}.`)
      setTimeout(() => setFlash(null), 4000)
      return
    }
    await fetch(`/api/boxes/scans?id=${hit.id}`, { method: 'DELETE' })
    setScans(prev => prev.filter(x => x.id !== hit!.id))
    setSessionScans(prev => prev.filter(x => x.id !== hit!.id))
    setFlash('ok'); setLastKind('ok')
    setLastItem(`➖ Took out ${hit.item_name} · ${Number(hit.weight_lbs).toFixed(2)} lb from Box ${box.box_number}`)
    setTimeout(() => setFlash(null), 2500)
    // That was the last one out.
    if (lines.length === 1) await retireEmptyBox(box, 'That was the last package. ')
  }

  // ── Unpack a produced box for repack ─────────────────────────────────────────
  // Scanning the serial off a box we packed is the repack. The box's weight
  // moves to the input side of the ledger and the box itself goes away, so the
  // meat is counted once — then it gets scanned into new boxes like any other
  // product, and the yield reads ~100% if nothing went missing.
  async function unpackBox(serial: string) {
    return unpackBoxInto(customer, date, serial)
  }

  // Session passed in rather than read off state: starting a repack sets the
  // customer and unpacks the first box in the same tick, before state flushes.
  async function unpackBoxInto(cust: string, dt: string, serial: string) {
    if (unpackingRef.current) return
    unpackingRef.current = true
    setProcessing(true)
    try {
      const res = await fetch('/api/boxes/unpack', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serial, session: { customer_name: cust, session_date: dt } }),
      })
      const data = await res.json().catch(() => ({} as { error?: string }))
      if (!res.ok) {
        setLastKind('bad')
        setLastItem((data as { error?: string }).error ?? 'Could not unpack that box')
        setFlash('bad')
        setTimeout(() => setFlash(null), 4000)
        return
      }
      const { input, consumed } = data as {
        input: ProcessingInput
        consumed: { box_id: string; box_number: number; customer_name: string; weight_lbs: number; cuts: number; from_other_session: boolean }
      }
      setInputs(prev => [...prev, input])
      // If the box we just took apart was in this session, its tab has to go.
      setBoxes(prev => {
        const remaining = prev.filter(b => b.id !== consumed.box_id)
        if (remaining.length !== prev.length && activeBoxRef.current?.id === consumed.box_id) {
          const next = remaining[remaining.length - 1] ?? null
          setActiveBox(next)
          setScans([])
          if (next) {
            fetch(`/api/boxes/scans?box_id=${next.id}`)
              .then(r => r.json())
              .then((d: unknown) => { if (Array.isArray(d)) setScans(([...d] as ScanLine[]).reverse()) })
              .catch(() => {})
          }
        }
        return remaining
      })
      setLastKind('ok')
      setLastItem(
        `Unpacked Box ${consumed.box_number}${consumed.from_other_session ? ` (${consumed.customer_name})` : ''} — ` +
        `${consumed.cuts} cut${consumed.cuts !== 1 ? 's' : ''} · ${consumed.weight_lbs.toFixed(2)} lb now in · scan them into new boxes`
      )
      setFlash('ok')
      setTimeout(() => setFlash(null), 4000)
      // Unpacking can take away the last box in the session — including the one
      // just consumed. Put an open box up straight away so the next thing
      // scanned has somewhere to land instead of hitting a disabled scan bar.
      const left = boxesRef.current.filter(b => b.id !== consumed.box_id)
      if (!left.some(b => !b.is_closed)) await addBoxTo(cust, dt, left)
      loadSharedYield(cust, dt)
      loadSessions()
    } catch {
      setLastKind('bad')
      setLastItem('Unpack failed — network error')
      setFlash('bad')
      setTimeout(() => setFlash(null), 4000)
    } finally {
      setProcessing(false)
      unpackingRef.current = false
      scanRef.current?.focus()
    }
  }

  // ── Submit weight for a box product (no weight-embedded barcode) ─────────────
  async function submitWeightEntry() {
    if (!weightModal) return
    const box = activeBoxRef.current
    if (!box || box.is_closed) return
    const weightLbs = parseFloat(weightEntry)
    if (!weightLbs || weightLbs <= 0) return

    const { plu, itemName, labelWarn } = weightModal
    setWeightModal(null)
    setWeightEntry('')
    processingRef.current = true
    setProcessing(true)
    setOffCard(null)

    try {
      const res = await fetch('/api/boxes/scans', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ box_id: box.id, plu_number: plu, item_name: itemName, weight_lbs: weightLbs, quantity: 1 }),
      })
      if (!res.ok) throw new Error(await res.text())
      const scan: ScanLine = await res.json()
      setScans(prev => [scan, ...prev])
      setSessionScans(prev => [...prev, scan])
      if (labelWarn) {
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  ${labelWarn}`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 5000)
      } else if (!pluMapRef.current[plu]) {
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  DELETED PLU ${plu}: remove it from the scale`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 4000)
      } else if (checkOffCard(scan, plu, itemName)) {
        setLastKind('warn')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb  —  NOT ON THIS CARD`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 4000)
      } else {
        setLastKind('ok')
        setLastItem(`${itemName}  ·  ${weightLbs.toFixed(2)} lb`)
        setFlash('ok')
        setTimeout(() => setFlash(null), 2000)
      }
    } catch {
      setFlash('bad')
      setLastKind('bad')
      setLastItem('Save failed — retry')
    } finally {
      setProcessing(false)
      processingRef.current = false
      scanRef.current?.focus()
    }
  }

  // ── Cure tag: open picker / save ─────────────────────────────────────────────
  // Seals are single-use, so a rescan of a used number shows whose piece it is
  // (that's how the smokehouse identifies a tag) instead of re-recording it.
  async function openCureModal(tagNumber: string) {
    setScan('')
    setCureWeight('')
    setCureWeighSrc(null)
    setCureProduct(null)
    setCureShowAll(false)
    setCureWarn(null)
    // A seal on a smokehouse job is not a cure seal — say whose it is rather
    // than offer to tag a ham with it (lib/valueAddLoads.ts).
    const sealJob = await smokehouseJobBySeal(tagNumber)
    if (sealJob) {
      setLastKind('warn')
      setLastItem(`🔥 Seal ${tagNumber} is on a smokehouse job: ${sealJob.customer_name ?? 'CMC'} · ${sealJob.output_item_name || sealJob.description}${sealJob.load?.batch_code ? ` · batch ${sealJob.load.batch_code}` : ''}`)
      setFlash('warn'); setTimeout(() => setFlash(null), 4000)
      return
    }
    let existing: CureTag | null = null
    try {
      const res = await fetch(`/api/cure-tags?tag=${encodeURIComponent(tagNumber)}`)
      existing = await res.json()
    } catch { existing = null }
    setCureModal({ tagNumber, existing })
  }

  async function saveCureTag(product: string, force = false) {
    if (!cureModal || cureSaving) return
    setCureSaving(true)
    try {
      // The sheet this seal belongs to: the card that opened the session, or —
      // when the session was typed — the customer's only sheet, which is the
      // same fact arrived at without the card. Two sheets with no card stays
      // null; nothing can say which animal, so nothing pretends to.
      const ciId = sessionCiRef.current
        ?? (() => {
          const ids = custNames.find(n => n.name === customer)?.ids
          return ids?.length === 1 ? ids[0] : null
        })()
      const res = await fetch('/api/cure-tags', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          tag_number:    cureModal.tagNumber,
          product,
          customer_name: customer,
          session_date:  date,
          weight_lbs:    cureWeight ? parseFloat(cureWeight) : null,
          linked_cutting_instruction_id: ciId,
          source_cut:    cureSource,
          force,
        }),
      })
      if (res.status === 422) {
        // One more piece than the sheet orders. Not an error — the person
        // holding the piece knows things the sheet doesn't (a split belly, a
        // verbal add) — so the modal stays up and asks.
        const w = await res.json()
        setCureWarn({ product, expected: w.expected ?? 0, have: w.have ?? 0, kind: w.warn ?? 'over_count' })
        return
      }
      const row: CureTag = await res.json()
      if (res.status === 409) {
        setLastKind('warn')
        setLastItem(`🏷 Tag ${cureModal.tagNumber} already used — ${row.product} · ${row.customer_name}`)
        setFlash('warn')
        setTimeout(() => setFlash(null), 4000)
      } else if (!res.ok) {
        throw new Error()
      } else {
        setLastKind('ok')
        setLastItem(`🏷 Tag ${row.tag_number} · ${row.product} → Curing · ${row.customer_name}`)
        setFlash('ok')
        setTimeout(() => setFlash(null), 2500)
      }
      setCureModal(null)
      setCureWarn(null)
      setCureWeighSrc(null)
    } catch {
      setFlash('bad')
      setLastKind('bad')
      setLastItem('Cure tag save failed — rescan the seal')
    } finally {
      setCureSaving(false)
      scanRef.current?.focus()
    }
  }

  // A seal already hanging in the cooler can still be weighed. Nothing about
  // the piece has changed — the weight just wasn't taken when it went in, and
  // without a way to add it later every unweighed piece stays unweighed forever.
  async function saveCureWeight(tag: CureTag) {
    if (cureSaving || !cureWeight) return
    const lbs = parseFloat(cureWeight)
    if (!(lbs > 0)) return
    setCureSaving(true)
    try {
      const res = await fetch('/api/cure-tags', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ id: tag.id, weight_lbs: lbs }),
      })
      if (!res.ok) throw new Error()
      setLastKind('ok')
      setLastItem(`⚖ Tag ${tag.tag_number} · ${tag.product} — ${lbs.toFixed(2)} lb`)
      setFlash('ok')
      setTimeout(() => setFlash(null), 2500)
      setCureModal(null)
      setCureWeight('')
      setCureWeighSrc(null)
    } catch {
      setFlash('bad')
      setLastKind('bad')
      setLastItem('Could not save the weight — rescan the seal')
    } finally {
      setCureSaving(false)
      scanRef.current?.focus()
    }
  }

  // Out of the smokehouse: scanning the tag back in flips it to done, so the
  // crew can start scanning the finished product into the customer's boxes.
  // thenOpen jumps into the tag owner's session — the finished product packs
  // into THEIR cutout, whichever session the seal happened to be scanned in.
  async function markCureDone(tag: CureTag, thenOpen = false) {
    if (cureSaving) return
    setCureSaving(true)
    try {
      const res = await fetch('/api/cure-tags', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ id: tag.id, status: 'done' }),
      })
      if (!res.ok) throw new Error()
      setLastKind('ok')
      setLastItem(`🏷 Tag ${tag.tag_number} · ${tag.product} · ${tag.customer_name} — out of cure ✓`)
      setFlash('ok')
      setTimeout(() => setFlash(null), 2500)
      setCureModal(null)
      if (thenOpen) await openCureOwnerSession(tag)
    } catch {
      setFlash('bad')
      setLastKind('bad')
      setLastItem('Could not mark the tag done — rescan the seal')
    } finally {
      setCureSaving(false)
      scanRef.current?.focus()
    }
  }

  async function openCureOwnerSession(tag: CureTag) {
    setCureModal(null)
    await startSessionFromExisting(tag.customer_name, tag.session_date ?? date)
  }

  // ── Add input from CMC box scan or carcass tag scan ──────────────────────────
  async function addInput(identifier: string, overrideCardCheck = false) {
    const isCarcass = /^CT-/.test(identifier) || /^\d{5,6}-\w+(-[LR])?$/i.test(identifier)
    setScan('')
    setFlash('ok')
    setLastKind('ok')
    // The tag alone doesn't say what animal it is — that comes back with the
    // resolved line below. A neutral tag beats guessing a cow.
    setLastItem(isCarcass ? `🏷 Carcass tag: ${identifier}` : `📦 Box: ${identifier}`)
    setTimeout(() => setFlash(null), 2000)
    try {
      const res = await fetch('/api/processing/inputs', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          session_date:   date,
          customer_name:  customer,
          pack_date:      date,
          box_identifier: identifier,
          input_type:     isCarcass ? 'carcass' : 'raw',
          source_type:    isCarcass ? 'general' : 'received_box',
          // The session's cut card, so a carcass that isn't on it is caught
          // before it lands in the yield (the route's over-scan guard).
          card_id:        sessionCiRef.current,
          override_card_check: overrideCardCheck,
        }),
      })
      if (res.status === 409) {
        const why: { reason?: string; error?: string; card_tags?: string[] } = await res.json().catch(() => ({}))
        if (why.reason === 'not_on_card') {
          // Loud, and a deliberate yes to go on: this is the over-scan the
          // card exists to stop (Charlie, 2026-09-28).
          setFlash('bad')
          setLastKind('bad')
          setLastItem(`⚠ ${identifier} is NOT on this cut card — not added`)
          const ok = window.confirm(
            `⚠ ${identifier} is not one of the animals on this cut card.\n\n` +
            `This card's animals: ${(why.card_tags ?? []).join(', ') || '—'}\n\n` +
            `Add it to this session anyway?`)
          if (ok) await addInput(identifier, true)
          return
        }
        setFlash('bad')
        setLastKind('bad')
        setLastItem(`⚠ ${why.error ?? `${identifier} was not added`}`)
        return
      }
      if (!res.ok) throw new Error('input save failed')
      const inp: ProcessingInput = await res.json()
      setInputs(prev => [...prev, inp])
      setShowInputs(true)
      if (inp.linked_appointment_id) setSessionLinked(true)
      loadSharedYield(customer, date)
      // Show what the scan resolved to (weight, producer, cooler pull)
      const resolved = inp.description || identifier
      const wt = inp.weight_lbs != null ? `  ·  ${Number(inp.weight_lbs).toFixed(1)} lb` : ''
      setLastItem(`${isCarcass ? speciesIcon(speciesFromDescription(inp.description)) : '📦'} ${resolved}${wt}${inp.cooler_pulled ? '  ·  ✓ pulled from cooler' : ''}`)
    } catch {
      setFlash('bad')
      setLastKind('bad')
      setLastItem('Input save failed')
    } finally {
      scanRef.current?.focus()
    }
  }

  // ── Add manual input ──────────────────────────────────────────────────────────
  async function addManualInput() {
    if (!newInputDesc.trim() && !newInputWt) return
    setAddingInput(true)
    try {
      const res = await fetch('/api/processing/inputs', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          session_date:  date,
          customer_name: customer,
          pack_date:     date,
          description:   newInputDesc.trim() || 'Manual input',
          weight_lbs:    newInputWt ? parseFloat(newInputWt) : null,
          input_type:    newInputType,
          source_type:   'general',
          notes:         newInputNotes.trim() || null,
        }),
      })
      const inp: ProcessingInput = await res.json()
      setInputs(prev => [...prev, inp])
      setNewInputDesc('')
      setNewInputWt('')
      setNewInputNotes('')
      loadSharedYield(customer, date)
    } catch {}
    finally { setAddingInput(false) }
  }

  // ── Remove an input ───────────────────────────────────────────────────────────
  async function removeInput(id: string) {
    await fetch(`/api/processing/inputs?id=${id}`, { method: 'DELETE' })
    setInputs(prev => prev.filter(i => i.id !== id))
    loadSharedYield(customer, date)
  }

  // ── Split / chub tool ─────────────────────────────────────────────────────────
  const [splitModal, setSplitModal] = useState<{ scan: ScanLine } | null>(null)
  const [splitCount, setSplitCount] = useState(2)
  const [splitting,  setSplitting]  = useState(false)

  async function doSplit(scan: ScanLine, count: number) {
    if (count < 2) return
    setSplitting(true)
    const baseWeight = Math.round((scan.weight_lbs / count) * 100) / 100
    const lastWeight = Math.round((scan.weight_lbs - baseWeight * (count - 1)) * 100) / 100

    // Remove the original case scan
    await fetch(`/api/boxes/scans?id=${scan.id}`, { method: 'DELETE' })

    // Insert N individual package scans
    for (let i = 0; i < count; i++) {
      const w = i === count - 1 ? lastWeight : baseWeight
      await fetch('/api/boxes/scans', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ box_id: scan.box_id, plu_number: scan.plu_number, item_name: scan.item_name, weight_lbs: w, quantity: 1 }),
      })
    }

    // Re-fetch to get proper order from DB
    if (activeBoxRef.current) {
      const res  = await fetch(`/api/boxes/scans?box_id=${activeBoxRef.current.id}`)
      const data = await res.json().catch(() => [])
      setScans(Array.isArray(data) ? ([...data] as ScanLine[]).reverse() : [])
    }
    setLastKind('ok')
    setLastItem(`Split ${scan.item_name} into ${count} × ${baseWeight.toFixed(2)} lb`)
    setFlash('ok')
    setTimeout(() => setFlash(null), 2500)
    setSplitting(false)
    setSplitModal(null)
    setSplitCount(2)
    scanRef.current?.focus()
  }

  // ── Cut-Out Report ────────────────────────────────────────────────────────────
  const [reportLoading, setReportLoading] = useState(false)

  async function generateCutoutReport() {
    setReportLoading(true)
    // Fetch all scans for every box, in box-number order
    const sortedBoxes = [...boxes].sort((a, b) => a.box_number - b.box_number)
    const allScans: (ScanLine & { boxNum: number })[] = []
    for (const box of sortedBoxes) {
      const res  = await fetch(`/api/boxes/scans?box_id=${box.id}`)
      const data = await res.json().catch(() => [])
      if (Array.isArray(data)) {
        for (const s of data as ScanLine[]) {
          allScans.push({ ...s, boxNum: box.box_number })
        }
      }
    }

    const cureRes  = await fetch(`/api/cure-tags?customer=${encodeURIComponent(customer)}`)
    const cureData = await cureRes.json().catch(() => [])
    const carcass  = await loadCarcassSummary(customer, date)
    const html = buildPackoutHTML(customer, date, sortedBoxes, allScans, Array.isArray(cureData) ? cureData : [], carcass)
    const win = window.open('', '_blank')
    if (win) { win.document.write(html); win.document.close() }
    setReportLoading(false)
  }

  // ── Derived ───────────────────────────────────────────────────────────────────
  const totalWeight    = scans.reduce((s, sc) => s + (Number(sc.weight_lbs) || 0), 0)
  const isOpen         = activeBox && !activeBox.is_closed
  const closedWeight   = boxes.filter(b => b.is_closed).reduce((s, b) => s + (Number(b.total_weight_lbs) || 0), 0)
  const borderColor    = flash === 'ok' ? C.green : flash === 'warn' ? C.yellow : flash === 'bad' ? C.red : isOpen ? 'rgba(201,168,130,0.5)' : 'rgba(166,120,90,0.2)'
  const totalInputLbs  = inputs.reduce((s, i) => s + (Number(i.weight_lbs) || 0), 0)

  // ── The session name says one hog, the scanned tag says another ───────────
  // Three of Jason Stensvad's hogs hung together at 123, 143 and 162 lb. The
  // bench named a session "JASON STENSVAD 143#" and scanned tag 14 — the 123 lb
  // hog — into it, so the packout slip billed that customer somebody else's
  // hanging weight, and the cut card resolved off the wrong animal with it
  // (Jill, 2026-09-22). Nothing said a word: two hogs of one customer look
  // identical to every check we had.
  //
  // The weight the crew typed is the check. It is read off the inputs, not
  // remembered from the scan, so it is still standing when the session is
  // reopened tomorrow — and it only WARNS: which hog is which is a fact about
  // the rail, and the floor is who knows it.
  const carcassMismatch = useMemo(() => {
    const claimed = weightInName(customer)
    if (!claimed) return null
    const weights = inputs
      .filter(i => i.input_type === 'carcass')
      .map(i => Number(i.weight_lbs))
      .filter(w => Number.isFinite(w) && w > 0)
    if (!weights.length) return null
    const near = (w: number) => Math.abs(w - claimed) <= 2
    // A half of a whole-carcass weight is the same animal, said differently.
    if (weights.some(w => near(w) || near(w / 2))) return null
    const sum = weights.reduce((t, w) => t + w, 0)
    if (near(sum) || near(sum / 2)) return null
    return { claimed, scanned: weights }
  }, [customer, inputs])
  // A closed active box is already inside closedWeight — adding its scans
  // again would double-count it in the yield.
  const totalOutputLbs = closedWeight + (isOpen ? totalWeight : 0)
  const yieldPct       = totalInputLbs > 0 ? (totalOutputLbs / totalInputLbs) * 100 : 0
  const yieldColor     = yieldPct >= 80 ? C.green : yieldPct >= 65 ? C.yellow : C.red
  // When a half is shared across sessions (quarters), judge the pool instead:
  // all sessions' output against the deduped input weight.
  const sharedActive   = sharedYield !== null && sharedYield.pool_input_lbs > 0
  const poolYieldPct   = sharedActive ? ((totalOutputLbs + sharedYield.other_output_lbs) / sharedYield.pool_input_lbs) * 100 : 0
  const poolYieldColor = poolYieldPct >= 80 ? C.green : poolYieldPct >= 65 ? C.yellow : C.red
  const partnerNames   = sharedActive ? Array.from(new Set(sharedYield.partners.map(p => p.customer_name))).join(', ') : ''
  // More than one thing was scanned in (e.g. a CMC session with four carcass
  // sides). The yield then spans all of them — it is NOT one case's yield — so
  // it gets labelled "combined" and the per-input breakdown is shown, not hidden
  // behind the collapse (Charlie, 2026-07-29).
  const multiInput     = inputs.length > 1
  // AE asked whether the yield is per box (2026-08-07) — it never is. It's every
  // box in the session against everything scanned in, which is why it doesn't
  // move when you switch box tabs. Spell the arithmetic out on hover.
  const boxCount       = boxes.length
  const yieldTip       =
    `Whole session, not the box you're on — it won't change when you switch box tabs.\n` +
    `${totalOutputLbs.toFixed(1)} lbs packed across ${boxCount} box${boxCount === 1 ? '' : 'es'} ÷ ${totalInputLbs.toFixed(1)} lbs scanned in` +
    (multiInput ? `\nAll ${inputs.length} inputs combined — not one case on its own.` : '')
  // Live pace off the scan timestamps: pounds packed in the trailing hour over
  // the time actually worked in it. Trailing-window, so a lunch break ages out
  // instead of dragging the number down all afternoon. Needs a few scans and
  // ten minutes of history before it says anything.
  const paceLbsHr = (() => {
    const now = Date.now()
    const cutoff = now - 60 * 60 * 1000
    let lbs = 0, oldest = now, n = 0
    for (const sc of sessionScans) {
      const t = sc.created_at ? Date.parse(sc.created_at) : NaN
      if (!isFinite(t) || t < cutoff) continue
      lbs += Number(sc.weight_lbs) || 0
      if (t < oldest) oldest = t
      n++
    }
    const hrs = (now - oldest) / 3_600_000
    return n >= 3 && hrs >= 1 / 6 ? lbs / hrs : null
  })()

  const notSavedBar = notSaved && (
    <div role="alert" style={{ position: 'fixed', top: 'calc(var(--topbar-h, 0px) + 0.6rem)', left: '50%', transform: 'translateX(-50%)', zIndex: 300, maxWidth: '92vw', background: C.red, color: '#fff', borderRadius: 6, boxShadow: '0 6px 24px rgba(0,0,0,0.6)', padding: '0.8rem 1.1rem', display: 'flex', alignItems: 'center', gap: '1rem', fontSize: '1rem', fontWeight: 700 }}>
      <span>⚠ {notSaved}</span>
      <button onClick={() => setNotSaved('')} title="Dismiss" style={{ background: 'none', border: 'none', color: '#fff', fontSize: '1.3rem', lineHeight: 1, cursor: 'pointer', padding: 0 }}>×</button>
    </div>
  )

  // ══════════════════════════════════════════════════════════════════════════════
  // SETUP SCREEN
  // ══════════════════════════════════════════════════════════════════════════════
  if (!started) {
    // Look-up: match the customer, the pack date, or any carcass hanging on the
    // session ("Beef — Tag 06 (Holdbrook)"), so a producer or tag finds it too.
    const sq        = sessionQuery.trim().toLowerCase()
    const searching = sq.length > 0
    const inScope   = sessions.filter(s =>
      !sq || [s.customer_name, s.session_date, ...(s.animals ?? [])].some(v => v?.toLowerCase().includes(sq)))
    const pick = (st: SessionStatus) =>
      inScope.filter(s => s.status === st && (statusFilter === 'all' || statusFilter === st))

    const scanning  = pick('scanning')
    const burger    = pick('burger')
    const valueAdd  = pick('value_add')
    // Ready to Invoice = packed, in the freezer, waiting on the office. Oldest
    // first — the customer has been waiting on a call the longest.
    const toInvoice = pick('ready_to_invoice')
      .sort((a, b) => a.session_date.localeCompare(b.session_date))
    // Complete = boxed up and in the freezer awaiting pickup. Oldest first —
    // they've been waiting the longest.
    const freezer   = pick('complete')
      .sort((a, b) => a.session_date.localeCompare(b.session_date))
    // Baker Storage = delivered to the locker in Baker, still ours to track.
    // Oldest first — these are the ones racking up storage fees.
    const bakerStorage = pick('baker_storage')
      .sort((a, b) => a.session_date.localeCompare(b.session_date))
    const pickedUp  = pick('picked_up')
    const shownCount = scanning.length + burger.length + valueAdd.length + toInvoice.length + freezer.length + bakerStorage.length + pickedUp.length
    // Retail orders Jill marked "In Progress" — ready to pack/scan straight in.
    // A search narrows these too, so a lookup isn't buried under unrelated orders.
    const inProgressOrders = orders.filter(o =>
      o.status === 'in_progress' && (!sq || o.customer_name.toLowerCase().includes(sq)))

    const BURGER = '#D96C5A'
    const STATUS_RAIL = [
      { value: 'all' as const,           label: 'All',           dot: '',   color: C.cream },
      { value: 'scanning' as const,      label: 'Scanning',      dot: '●',  color: C.yellow },
      { value: 'burger' as const,        label: 'Burger',        dot: '🍔', color: BURGER },
      { value: 'value_add' as const,     label: 'Value Add',     dot: '◆',  color: '#E8883A' },
      { value: 'ready_to_invoice' as const, label: 'Ready to Invoice', dot: '💵', color: '#C3A6FF' },
      { value: 'complete' as const,      label: 'Freezer',       dot: '🧊', color: '#7CAFDD' },
      { value: 'baker_storage' as const, label: 'Baker Storage', dot: '🚚', color: C.tan },
      { value: 'picked_up' as const,     label: 'Picked Up',     dot: '✓',  color: C.green },
    ]
    const railCount = (v: SessionStatus | 'all') =>
      v === 'all' ? inScope.length : inScope.filter(s => s.status === v).length

    const STATUS_CFG = {
      scanning:  { label: 'Scanning',   color: C.yellow,        dot: '●' },
      burger:    { label: 'Burger',     color: BURGER,          dot: '🍔' },
      value_add: { label: 'Value Add',  color: '#E8883A',       dot: '◆' },
      ready_to_invoice: { label: 'Ready to Invoice', color: '#C3A6FF', dot: '💵' },
      complete:  { label: 'In Freezer', color: '#7CAFDD',       dot: '🧊' },
      baker_storage: { label: 'Baker Storage', color: C.tan,    dot: '🚚' },
      picked_up: { label: 'Picked Up',  color: C.green,         dot: '✓' },
    }

    // Plain functions that return JSX, NOT components. Declared inside the
    // render, a component gets a fresh identity every time state changes, so
    // React tears down all 143 cards and builds them again — the date input
    // loses focus mid-entry and the grid flickers on every keystroke. Called as
    // functions, the elements just take their place in this tree and React
    // reconciles them by key like any other list.
    function sessionCard(s: SessionWithStats) {
      const dateStr = new Date(s.session_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      const cfg = STATUS_CFG[s.status]
      // Days waiting — in our freezer, or on the shelf in Baker (where it bills monthly)
      const waitingDays = s.status === 'complete' || s.status === 'ready_to_invoice' || s.status === 'baker_storage'
        ? Math.max(0, Math.floor((Date.now() - new Date(s.session_date + 'T12:00:00').getTime()) / 86400000))
        : null
      const btnBase: React.CSSProperties = { borderRadius: 3, padding: '0.3rem 0.75rem', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer' }
      const isMergeSource = mergeSource !== null
        && mergeSource.customer_name === s.customer_name && mergeSource.session_date === s.session_date
      return (
        <div key={`${s.customer_name}|${s.session_date}`} style={{ background: 'rgba(255,255,255,0.03)', border: isMergeSource ? `1px solid ${C.yellow}` : '1px solid rgba(166,120,90,0.2)', borderRadius: 6, padding: '0.9rem 1.1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '0.25rem' }}>
            <span style={{ color: C.cream, fontWeight: 700, fontSize: '0.95rem' }}>
              {s.customer_name}
              {/* Hanging weight from the carcass scans — hidden when the office
                  already typed it into the name ("SETH KING 792#"). */}
              {(s.carcass_weight ?? 0) > 0 && !s.customer_name.includes(String(Math.round(s.carcass_weight!))) && (
                <span style={{ color: C.tan, fontWeight: 600, fontSize: '0.8rem' }}>
                  {' '}· {s.carcass_weight! % 1 === 0 ? s.carcass_weight : s.carcass_weight!.toFixed(1)} lb
                </span>
              )}
            </span>
            <span style={{ color: C.lightBrown, fontSize: '0.75rem' }}>{dateStr}</span>
          </div>
          <div style={{ color: C.lightBrown, fontSize: '0.75rem', marginBottom: (s.animals?.length ?? 0) > 0 ? '0.25rem' : '0.7rem' }}>
            {s.box_count} box{s.box_count !== 1 ? 'es' : ''}
            {s.closed_count > 0 && ` · ${s.closed_count} closed`}
            {s.total_weight > 0 && ` · ${s.total_weight.toFixed(1)} lbs`}
            {waitingDays !== null && (
              <span style={{ color: waitingDays >= 14 ? C.yellow : (s.status === 'baker_storage' ? C.tan : '#7CAFDD'), fontWeight: 600 }}>
                {s.status === 'baker_storage'
                  ? ` · 🚚 ${waitingDays === 0 ? 'today' : `${waitingDays}d in Baker`}`
                  : ` · 🧊 ${waitingDays === 0 ? 'today' : `${waitingDays}d in freezer`}`}
              </span>
            )}
          </div>
          {(s.animals?.length ?? 0) > 0 && (
            <div style={{ color: C.tan, fontSize: '0.72rem', marginBottom: '0.7rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              title={s.animals!.join('\n')}>
              {/* Each animal wears its OWN species — one leading cow put a 🐄
                  on hog sessions, and a mixed session can't have one icon. */}
              {s.animals!.map((a, i) => (
                <span key={a}>
                  {i > 0 && ' · '}
                  {speciesIcon(speciesFromDescription(a))} {a}
                </span>
              ))}
            </div>
          )}
          {mergeSource ? (
            // Merge mode: only merge-relevant buttons, so a stray tap can't open a session
            <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
              {isMergeSource ? (
                <button onClick={() => setMergeSource(null)}
                  style={{ ...btnBase, background: 'transparent', border: `1px solid ${C.yellow}`, color: C.yellow }}>
                  ✕ Cancel Merge
                </button>
              ) : (
                <button disabled={mergeBusy} onClick={() => mergeSessions(mergeSource, s)}
                  style={{ ...btnBase, background: C.tan, color: C.dark, border: 'none', opacity: mergeBusy ? 0.5 : 1 }}>
                  ⇄ Merge Into This
                </button>
              )}
            </div>
          ) : (
          <>
          {(s.status === 'complete' || s.status === 'baker_storage') && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.6rem' }}>
              <span style={{ fontSize: '0.72rem', color: s.pickup_date ? C.green : C.lightBrown, whiteSpace: 'nowrap' }}>📅 Pickup:</span>
              <input type="date" value={s.pickup_date ?? ''} onChange={e => setPickupDate(s, e.target.value)}
                style={{ background: 'rgba(255,255,255,0.05)', border: `1px solid ${s.pickup_date ? 'rgba(76,175,80,0.5)' : 'rgba(166,120,90,0.3)'}`, borderRadius: 3, padding: '0.2rem 0.4rem', color: C.cream, fontSize: '0.75rem', colorScheme: 'dark' }} />
              {s.pickup_date && <span style={{ fontSize: '0.7rem', color: C.green }}>✓ set</span>}
            </div>
          )}
          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
            {(s.status === 'scanning' || s.status === 'burger' || s.status === 'value_add') && (
              <button disabled={!pluLoaded} onClick={() => startSessionFromExisting(s.customer_name, s.session_date)}
                style={{ ...btnBase, background: C.tan, color: C.dark, border: 'none', opacity: pluLoaded ? 1 : 0.5 }}>
                → Open
              </button>
            )}
            {s.status === 'scanning' && (
              <button onClick={() => quickStatus(s, 'burger')} title="Cuts packed — the trim still has to be ground"
                style={{ ...btnBase, background: 'transparent', border: '1px solid rgba(217,108,90,0.5)', color: BURGER }}>
                🍔 Burger
              </button>
            )}
            {(s.status === 'scanning' || s.status === 'burger') && (
              <button onClick={() => quickStatus(s, 'value_add')}
                style={{ ...btnBase, background: 'transparent', border: '1px solid rgba(232,136,58,0.5)', color: '#E8883A' }}>
                → Value Add
              </button>
            )}
            {(s.status === 'scanning' || s.status === 'burger') && (
              <button onClick={() => quickStatus(s, finishedStatus(s.cmc))}
                style={{ ...btnBase, background: 'transparent', border: `1px solid rgba(76,175,80,0.5)`, color: C.green }}>
                ✓ Complete
              </button>
            )}
            {s.status === 'value_add' && (
              <button onClick={() => quickStatus(s, finishedStatus(s.cmc))}
                style={{ ...btnBase, background: 'transparent', border: `1px solid rgba(76,175,80,0.5)`, color: C.green }}>
                ✓ Complete
              </button>
            )}
            {s.status === 'ready_to_invoice' && (
              <button onClick={() => quickStatus(s, 'complete')} title="Invoice written — on to the Freezer list to call the customer"
                style={{ ...btnBase, background: '#C3A6FF', color: C.dark, border: 'none' }}>
                💵 Invoiced → Freezer / Call
              </button>
            )}
            {s.status === 'complete' && (
              <button onClick={() => quickStatus(s, 'picked_up')}
                style={{ ...btnBase, background: C.green, color: C.dark, border: 'none' }}>
                📦 Picked Up
              </button>
            )}
            {s.status === 'complete' && (
              <button onClick={() => quickStatus(s, 'baker_storage')}
                style={{ ...btnBase, background: 'transparent', border: `1px solid ${C.tan}`, color: C.tan }}>
                🚚 Baker Storage
              </button>
            )}
            {/* Reopen is offered from picked_up and baker_storage too, not just
                complete. An order marked picked up with smokehouse work still
                to come had no way back to scanning — the crew could see "Back
                to Freezer" but that only reaches complete, and there is no
                Open button on a finished session, so bacon coming out of the
                cure had nowhere to go (AE, 2026-08-04: "says bob is picked up
                and cannot scan he has bacon"). */}
            {(s.status === 'complete' || s.status === 'ready_to_invoice' || s.status === 'picked_up' || s.status === 'baker_storage') && (
              <button onClick={() => quickStatus(s, 'scanning')}
                title={s.status === 'complete' ? 'Back to scanning' : 'Back to scanning — for product still to come, like bacon out of the cure'}
                style={{ ...btnBase, background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', color: C.lightBrown }}>
                ↩ Reopen
              </button>
            )}
            {s.status === 'baker_storage' && (
              <button onClick={() => quickStatus(s, 'picked_up')}
                style={{ ...btnBase, background: C.green, color: C.dark, border: 'none' }}>
                📦 Picked Up
              </button>
            )}
            {(s.status === 'picked_up' || s.status === 'baker_storage') && (
              <button onClick={() => quickStatus(s, 'complete')}
                style={{ ...btnBase, background: 'transparent', border: '1px solid rgba(124,175,221,0.4)', color: '#7CAFDD' }}>
                🧊 Back to Freezer
              </button>
            )}
            <button onClick={() => generatePackoutForSession(s)}
              style={{ ...btnBase, background: 'transparent', border: '1px solid rgba(166,120,90,0.25)', color: C.lightBrown }}>
              📋 Packout
            </button>
            <button onClick={() => setMergeSource(s)} title="Move this session's boxes into another session"
              style={{ ...btnBase, background: 'transparent', border: '1px solid rgba(166,120,90,0.25)', color: C.lightBrown }}>
              ⇄ Merge
            </button>
          </div>
          </>
          )}
        </div>
      )
    }

    function section({ title, color, items, showAll, onToggle }: {
      title: string; color: string; items: SessionWithStats[]; showAll?: boolean; onToggle?: () => void
    }) {
      if (items.length === 0) return null
      const visible = showAll !== undefined ? (showAll ? items : items.slice(0, 6)) : items
      return (
        <div key={title} style={{ marginBottom: '1.75rem' }}>
          <div style={{ fontSize: '0.65rem', color, textTransform: 'uppercase', letterSpacing: '0.14em', fontWeight: 700, marginBottom: '0.65rem' }}>
            {title} ({items.length})
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(255px, 1fr))', gap: '0.65rem' }}>
            {visible.map(s => sessionCard(s))}
          </div>
          {onToggle && items.length > 6 && (
            <button onClick={onToggle} style={{ marginTop: '0.5rem', background: 'none', border: 'none', color: C.lightBrown, fontSize: '0.75rem', cursor: 'pointer', textDecoration: 'underline' }}>
              {showAll ? 'Show less' : `Show all ${items.length}`}
            </button>
          )}
        </div>
      )
    }

    return (
      <div style={{ minHeight: '100dvh', background: C.dark, display: 'flex', flexDirection: 'column' }}>
        {notSavedBar}
        {/* Header */}
        <div style={{ background: C.darkBrown, borderBottom: '1px solid rgba(166,120,90,0.3)', padding: '0.75rem 1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            <Link href="/processing?tab=browser" style={{ color: C.lightBrown, fontSize: '0.8rem', textDecoration: 'none' }}>← Processing Tools</Link>
            <span style={{ color: 'rgba(166,120,90,0.35)' }}>|</span>
            <span style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Processing Scanner</span>
            {/* The PLU list, one tap away in its own tab — the scanner stays
                where it was, no Back-button round trip (Charlie, 2026-09-18). */}
            <a href="/processing?tab=browser" target="_blank" rel="noopener" title="Open the PLU list in a new tab"
              style={{ fontSize: '0.72rem', color: pluLoaded ? C.green : C.yellow, fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 3 }}>
              {pluLoaded ? `✓ ${Object.keys(pluMap).length} PLUs ↗` : '⟳ Loading…'}
            </a>
          </div>
          {/* New Session — split button, because a repack starts from a box
              serial instead of a typed customer name. */}
          <div style={{ position: 'relative', display: 'flex' }}>
            <button onClick={() => openNewSession()} style={{ background: C.tan, color: C.dark, border: 'none', borderRadius: '4px 0 0 4px', padding: '0.5rem 1.1rem', fontSize: '0.85rem', fontWeight: 700, cursor: 'pointer', letterSpacing: '0.04em' }}>
              + New Session
            </button>
            <button
              onClick={() => setNewMenu(v => !v)}
              title="More ways to start"
              style={{ background: C.tan, color: C.dark, border: 'none', borderLeft: '1px solid rgba(26,10,4,0.25)', borderRadius: '0 4px 4px 0', padding: '0.5rem 0.6rem', fontSize: '0.7rem', fontWeight: 700, cursor: 'pointer' }}>
              ▾
            </button>
            {newMenu && (
              <>
                <div style={{ position: 'fixed', inset: 0, zIndex: 120 }} onClick={() => setNewMenu(false)} />
                <div style={{ position: 'absolute', top: '100%', right: 0, marginTop: 4, zIndex: 121, background: C.darkBrown, border: '1px solid rgba(166,120,90,0.45)', borderRadius: 6, boxShadow: '0 6px 24px rgba(0,0,0,0.6)', overflow: 'hidden', minWidth: 260 }}>
                  <button
                    onClick={() => { setNewMenu(false); setRepackSerial(''); setRepackPeek(null); setRepackStartErr(''); setShowRepackStart(true) }}
                    style={{ display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 'none', color: C.cream, padding: '0.75rem 1.1rem', fontSize: '0.88rem', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                    ✏️ Edit a box…
                  </button>
                  <div style={{ padding: '0 1.1rem 0.75rem', fontSize: '0.7rem', color: C.lightBrown, lineHeight: 1.4, maxWidth: 250 }}>
                    Scan a packed box&apos;s label to add to it, take from it, or repack the whole box.
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Sessions */}
        <div style={{ flex: 1, padding: '1.5rem', maxWidth: 1160, width: '100%', margin: '0 auto', boxSizing: 'border-box' }}>
          {/* Merge mode banner */}
          {mergeSource && (
            <div style={{ marginBottom: '1.25rem', background: 'rgba(217,119,6,0.1)', border: `1px solid ${C.yellow}`, borderRadius: 8, padding: '0.85rem 1.1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              <span style={{ color: C.cream, fontSize: '0.88rem' }}>
                {mergeBusy ? '⟳ Merging…' : <>⇄ Merging <strong>{mergeSource.customer_name}</strong> ({mergeSource.session_date}) — pick the session to move its boxes into</>}
              </span>
              <button onClick={() => setMergeSource(null)} disabled={mergeBusy}
                style={{ background: 'transparent', border: `1px solid ${C.yellow}`, color: C.yellow, borderRadius: 3, padding: '0.3rem 0.8rem', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer' }}>
                Cancel
              </button>
            </div>
          )}

          {/* Look up a session — customer, pack date, producer or tag */}
          <div style={{ position: 'relative', marginBottom: '1.25rem' }}>
            <span style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', fontSize: '1rem', opacity: 0.6 }}>🔍</span>
            <input
              value={sessionQuery}
              onChange={e => {
                const raw = e.target.value
                // A cure seal or packing-slip code scanned into the search box
                // is a session jump, not a search — same behavior as scanning
                // with nothing focused.
                if (isCureTagNumber(raw.trim())) { setSessionQuery(''); handleTraySeal(raw.trim()); return }
                if (resolveCiScan(raw, custNames)) { setSessionQuery(''); handleCiScan(raw.trim()); return }
                setSessionQuery(raw)
              }}
              placeholder="Find a session — customer, date, producer or tag…"
              style={{ ...INPUT, fontSize: '0.95rem', padding: '0.7rem 2.5rem' }}
            />
            {searching && (
              <button onClick={() => setSessionQuery('')} title="Clear"
                style={{ position: 'absolute', right: '0.5rem', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: C.lightBrown, fontSize: '1.1rem', cursor: 'pointer', padding: '0 0.35rem' }}>
                ✕
              </button>
            )}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1.5rem', alignItems: 'flex-start' }}>

            {/* Status rail */}
            <aside style={{ flex: '0 1 175px', minWidth: 155 }}>
              <div style={{ ...LBL, marginBottom: '0.45rem' }}>Status</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {STATUS_RAIL.map(r => {
                  const active = statusFilter === r.value
                  const n = railCount(r.value)
                  return (
                    <button key={r.value} onClick={() => setStatusFilter(r.value)}
                      style={{
                        display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem',
                        width: '100%', textAlign: 'left', padding: '0.45rem 0.6rem', borderRadius: 4,
                        border: `1px solid ${active ? 'rgba(166,120,90,0.5)' : 'transparent'}`,
                        background: active ? 'rgba(255,255,255,0.06)' : 'transparent',
                        color: active ? r.color : C.lightBrown,
                        fontWeight: active ? 700 : 400, fontSize: '0.82rem', cursor: 'pointer',
                        opacity: n === 0 && !active ? 0.4 : 1,
                      } as React.CSSProperties}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {r.dot && <span style={{ color: r.color, marginRight: '0.4rem' }}>{r.dot}</span>}{r.label}
                      </span>
                      <span style={{ fontSize: '0.72rem', color: C.lightBrown, flexShrink: 0 }}>{n}</span>
                    </button>
                  )
                })}
              </div>
            </aside>

            {/* Sessions — basis kept low so the rail stays beside the cards on a
                tablet in portrait rather than stacking on top of them */}
            <div style={{ flex: '1 1 380px', minWidth: 0 }}>
          {/* Ready to Pack — retail orders Jill marked In Progress, one click to scan */}
          {inProgressOrders.length > 0 && (
            <div style={{ marginBottom: '1.75rem', background: 'rgba(76,175,80,0.06)', border: '1px solid rgba(76,175,80,0.3)', borderRadius: 8, padding: '1rem 1.1rem' }}>
              <div style={{ fontSize: '0.65rem', color: C.green, textTransform: 'uppercase', letterSpacing: '0.14em', fontWeight: 700, marginBottom: '0.75rem' }}>
                📋 Ready to Pack — In-Progress Retail Orders ({inProgressOrders.length})
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(255px, 1fr))', gap: '0.65rem' }}>
                {inProgressOrders.map(o => {
                  const items   = o.retail_order_items ?? []
                  const preview = items.slice(0, 3).map(it => it.item_name).join(', ')
                  return (
                    <div key={o.id} style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(76,175,80,0.3)', borderRadius: 6, padding: '0.9rem 1.1rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '0.25rem' }}>
                        <span style={{ color: C.cream, fontWeight: 700, fontSize: '0.95rem' }}>{o.customer_name}</span>
                        <span style={{ color: C.lightBrown, fontSize: '0.75rem' }}>due {fmtDue(o.due_date)}</span>
                      </div>
                      <div style={{ color: C.lightBrown, fontSize: '0.75rem', marginBottom: '0.7rem', minHeight: '1rem' }}>
                        {items.length} item{items.length !== 1 ? 's' : ''}{preview ? ` · ${preview}${items.length > 3 ? '…' : ''}` : ''}
                      </div>
                      <button disabled={!pluLoaded} onClick={() => startSessionFromOrder(o)}
                        style={{ background: C.green, color: C.dark, border: 'none', borderRadius: 3, padding: '0.4rem 0.9rem', fontSize: '0.8rem', fontWeight: 700, cursor: pluLoaded ? 'pointer' : 'not-allowed', opacity: pluLoaded ? 1 : 0.5 }}>
                        → Scan this order
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
          {sessionsLoading && sessions.length === 0 ? (
            <div style={{ textAlign: 'center', color: C.lightBrown, padding: '3rem', fontSize: '0.9rem' }}>Loading sessions…</div>
          ) : sessions.length === 0 ? (
            inProgressOrders.length > 0 ? null : (
            <div style={{ textAlign: 'center', color: C.lightBrown, padding: '4rem 2rem' }}>
              <div style={{ fontSize: '2.5rem', marginBottom: '0.75rem' }}>🔍</div>
              <div style={{ fontSize: '0.95rem', marginBottom: '1.25rem' }}>No sessions yet</div>
              <button onClick={() => openNewSession()} style={{ background: C.tan, color: C.dark, border: 'none', borderRadius: 4, padding: '0.65rem 1.5rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer' }}>
                Start First Session
              </button>
            </div>
            )
          ) : shownCount === 0 ? (
            <div style={{ textAlign: 'center', color: C.lightBrown, padding: '3rem 2rem' }}>
              <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>🔍</div>
              <div style={{ fontSize: '0.9rem' }}>
                No session matches{searching && <> “<span style={{ color: C.cream }}>{sessionQuery.trim()}</span>”</>}
                {statusFilter !== 'all' && ' in this status'}.
              </div>
              <button onClick={() => { setSessionQuery(''); setStatusFilter('all') }}
                style={{ marginTop: '1rem', background: 'transparent', border: `1px solid ${C.tan}`, color: C.tan, borderRadius: 4, padding: '0.45rem 1.1rem', fontSize: '0.82rem', cursor: 'pointer' }}>
                Clear search &amp; filters
              </button>
            </div>
          ) : (
            <>
              {/* A search should surface every hit, not hide one behind "Show all 46" */}
              {section({ title: '● Scanning',        color: C.yellow, items: scanning })}
              {section({ title: '🍔 Burger Queue',    color: BURGER,   items: burger })}
              {section({ title: '◆ Value Add Queue', color: '#E8883A', items: valueAdd })}
              {section({ title: '💵 Ready to Invoice', color: '#C3A6FF', items: toInvoice })}
              {section({ title: '🧊 Freezer — Ready for Pickup', color: '#7CAFDD', items: freezer, showAll: showAllFreezer || searching, onToggle: () => setShowAllFreezer(p => !p) })}
              {section({ title: '🚚 Baker Storage',  color: C.tan,    items: bakerStorage, showAll: showAllBaker || searching, onToggle: () => setShowAllBaker(p => !p) })}
              {section({ title: '✓ Picked Up',       color: C.green,  items: pickedUp, showAll: showAllPickedUp || searching, onToggle: () => setShowAllPickedUp(p => !p) })}
            </>
          )}

            </div>
          </div>
        </div>

        {/* Edit Box — the box serial picks the session, not a typed name. Opened
            from the menu or by scanning a box label anywhere (Charlie, 2026-09-27). */}
        {showRepackStart && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: '1rem' }}
            onClick={() => { if (!repackStartBusy) setShowRepackStart(false) }}>
            <div onClick={e => e.stopPropagation()} style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.35)', borderRadius: 8, padding: '2rem', width: '100%', maxWidth: 420 }}>
              <h2 style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1.1rem', textTransform: 'uppercase', letterSpacing: '0.08em', margin: '0 0 0.4rem' }}>Edit Box</h2>
              <p style={{ color: C.lightBrown, fontSize: '0.78rem', lineHeight: 1.5, margin: '0 0 1.25rem' }}>
                Scan the label on the box. <strong style={{ color: C.cream }}>Edit contents</strong> opens it
                so you can scan packages in or take them out — closing it prints the new label.
                <strong style={{ color: C.cream }}> Repack entire contents</strong> takes the whole box apart
                so its packages can go into new boxes.
              </p>
              <label style={LBL}>Box serial</label>
              <input
                autoFocus
                style={{ ...INPUT, fontFamily: 'monospace', letterSpacing: '0.12em', textTransform: 'uppercase' }}
                value={repackSerial}
                placeholder="CMC260801A1B2"
                onChange={e => { const v = e.target.value.toUpperCase(); setRepackSerial(v); peekRepackBox(v) }}
                onKeyDown={e => { if (e.key === 'Enter' && repackPeek) editBoxContents() }}
              />
              {repackStartErr && (
                <div style={{ color: C.red, fontSize: '0.8rem', marginTop: '0.6rem' }}>{repackStartErr}</div>
              )}
              {repackPeek && (
                <div style={{ background: 'rgba(255,255,255,0.05)', borderRadius: 4, padding: '0.75rem 0.9rem', marginTop: '0.85rem', fontSize: '0.85rem', color: C.cream, lineHeight: 1.6 }}>
                  <strong style={{ color: C.tan }}>Box {repackPeek.box_number}</strong> · {repackPeek.customer_name}<br />
                  <span style={{ color: C.lightBrown, fontFamily: 'monospace', fontSize: '0.8rem' }}>
                    {repackPeek.pack_date} · {Number(repackPeek.total_weight_lbs ?? 0).toFixed(2)} lb · {repackPeek.total_cuts ?? 0} cuts
                  </span>
                </div>
              )}
              <button onClick={editBoxContents} disabled={!repackPeek || repackStartBusy || !pluLoaded}
                style={{ width: '100%', marginTop: '1.5rem', background: repackPeek ? C.tan : C.medBrown, color: C.dark, border: 'none', borderRadius: 4, padding: '0.8rem', fontSize: '0.95rem', fontWeight: 700, cursor: repackPeek ? 'pointer' : 'not-allowed', opacity: repackStartBusy ? 0.7 : 1 }}>
                {repackStartBusy ? '⟳ Opening…' : '✏️ Edit contents'}
              </button>
              <div style={{ display: 'flex', gap: '0.6rem', marginTop: '0.6rem' }}>
                <button onClick={() => setShowRepackStart(false)} disabled={repackStartBusy}
                  style={{ flex: 1, background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', color: C.lightBrown, borderRadius: 4, padding: '0.7rem', fontSize: '0.88rem', cursor: 'pointer' }}>
                  Cancel
                </button>
                {/* Taking the whole box apart. Inside a session it lands in that
                    session — say whose, since it may not be the box's own. */}
                <button onClick={repackEntireBox} disabled={!repackPeek || repackStartBusy || !pluLoaded}
                  title={started && repackPeek && repackPeek.customer_name !== customer
                    ? `The box is ${repackPeek.customer_name}'s — its packages come into ${customer}'s session`
                    : 'The box goes away and its weight comes back in as an input, so nothing is counted twice'}
                  style={{ flex: 2, background: 'transparent', border: '1px solid rgba(166,120,90,0.45)', color: repackPeek ? C.tan : C.lightBrown, borderRadius: 4, padding: '0.7rem', fontSize: '0.88rem', fontWeight: 600, cursor: repackPeek ? 'pointer' : 'not-allowed' }}>
                  ♻ Repack entire contents{started && repackPeek && repackPeek.customer_name !== customer ? ` into ${customer}` : ''}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* New Session modal */}
        {showNewForm && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
            <div style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.35)', borderRadius: 8, padding: '2rem', width: '100%', maxWidth: 360, maxHeight: '94vh', overflowY: 'auto' }}>
              <h2 style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1.1rem', textTransform: 'uppercase', letterSpacing: '0.08em', margin: '0 0 1.5rem' }}>New Session</h2>
              <AnimalStart
                date={date}
                initialCode={newPickCode}
                retail={retailMode}
                onRetail={on => { setRetailMode(on); if (on) setNewPick(null) }}
                onPick={p => { setNewPick(p); if (p?.customer_name) setCustomer(p.customer_name) }}
              />
              <div style={{ marginBottom: '1rem' }}>
                <label style={LBL}>Customer{retailMode ? '' : ' — from the cut card; add the weight if you like'}</label>
                <CustomerPicker
                  value={customer}
                  onChange={setCustomer}
                  onEnter={() => { if (canStartNew) { setShowNewForm(false); startSession() } }}
                  names={custNames}
                  aliases={custAliases}
                />
              </div>
              <div style={{ marginBottom: '1rem' }}>
                <label style={LBL}>Box Type</label>
                <div style={{ display: 'flex', gap: '0.4rem' }}>
                  {BOX_TYPES.map(t => (
                    <button key={t} type="button" onClick={() => setBoxType(t)}
                      style={{
                        flex: 1, padding: '0.6rem 0.4rem', borderRadius: 4, cursor: 'pointer',
                        background: boxType === t ? C.tan : 'rgba(255,255,255,0.05)',
                        border: `1px solid ${boxType === t ? C.tan : 'rgba(166,120,90,0.35)'}`,
                        color: boxType === t ? C.dark : C.lightBrown,
                        fontSize: '0.85rem', fontWeight: boxType === t ? 700 : 500,
                      }}>
                      {t}
                    </button>
                  ))}
                </div>
                <div style={{ fontSize: '0.66rem', color: C.lightBrown, marginTop: '0.4rem', lineHeight: 1.35 }}>
                  {BOX_TYPE_HELP[boxType]}
                </div>
                {/* Ownership, beside the type rather than in it: our own product
                    can be USDA or retail exempt, and the inventory page reads this. */}
                <label
                  title={CMC_HELP}
                  style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', marginTop: '0.7rem', cursor: 'pointer', color: cmc ? C.cream : C.lightBrown, fontSize: '0.85rem', fontWeight: cmc ? 700 : 500 }}
                >
                  <input type="checkbox" checked={cmc} onChange={e => setCmc(e.target.checked)}
                    style={{ width: 18, height: 18, accentColor: C.tan, cursor: 'pointer' }} />
                  CMC — back into our inventory for sale
                </label>
              </div>
              <div style={{ marginBottom: '1.5rem' }}>
                <label style={LBL}>Pack Date</label>
                <input type="date" style={{ ...INPUT, fontSize: '1rem' }} value={date} onChange={e => setDate(e.target.value)} />
                {/* Says so out loud rather than letting a wrong date ride: the
                    date decides which day's yield, boxes and labels this work
                    lands on, and nobody re-reads a field that looks filled in. */}
                {date !== isoDate() && (
                  <div style={{ marginTop: '0.4rem', color: C.yellow, fontSize: '0.78rem', fontWeight: 600 }}>
                    ⚠ Not today — this session will be filed under{' '}
                    {new Date(date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}.
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: '0.6rem' }}>
                <button onClick={() => setShowNewForm(false)} style={{ flex: 1, background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', color: C.lightBrown, borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', cursor: 'pointer' }}>
                  Cancel
                </button>
                {/* The warning rides the button itself. A banner three fields up
                    is a banner nobody reads on the way to the only control that
                    matters. */}
                <button onClick={() => { setShowNewForm(false); startSession() }} disabled={!canStartNew}
                  title={canStartNew ? '' : 'A customer name is needed first'}
                  style={{ flex: 2, background: !canStartNew ? C.medBrown : newPick?.warn === 'mismatch' ? C.yellow : C.tan, color: newPick?.warn === 'mismatch' ? C.cream : C.dark, border: 'none', borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', fontWeight: 700, cursor: canStartNew ? 'pointer' : 'not-allowed', opacity: canStartNew ? 1 : 0.6 }}>
                  {newPick?.warn === 'mismatch' ? '⚠ Start with that card anyway' : 'Start Scanning'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // SCANNER SCREEN
  // ══════════════════════════════════════════════════════════════════════════════
  return (
    <div style={{ height: 'calc(100dvh - var(--topbar-h, 0px))', background: C.dark, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {notSavedBar}

      {/* ── Header ── */}
      <div style={{
        background: C.darkBrown, borderBottom: '1px solid rgba(166,120,90,0.3)',
        padding: '0.6rem 1.25rem', display: 'flex', alignItems: 'center',
        justifyContent: 'space-between', flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <button onClick={() => { restoreList.current = true; setStarted(false); loadSessions() }} style={{ background: 'none', border: 'none', color: C.lightBrown, fontSize: '0.8rem', cursor: 'pointer', padding: 0 }}>
            ← Sessions
          </button>
          <span style={{ color: 'rgba(166,120,90,0.35)' }}>|</span>
          {editingName ? (
            <input
              autoFocus
              value={nameDraft}
              onChange={e => setNameDraft(e.target.value)}
              onBlur={renameCustomer}
              onKeyDown={e => {
                if (e.key === 'Enter') renameCustomer()
                else if (e.key === 'Escape') { setEditingName(false); setNameDraft(customer) }
              }}
              style={{ background: C.dark, color: C.cream, fontWeight: 700, fontSize: '1rem', border: `1px solid ${C.tan}`, borderRadius: 4, padding: '0.15rem 0.4rem', width: `${Math.max(8, nameDraft.length + 1)}ch`, outline: 'none' }}
            />
          ) : (
            <button
              onClick={() => { setNameDraft(customer); setEditingName(true) }}
              title="Click to rename this session's customer"
              disabled={renameBusy}
              style={{ background: 'none', border: 'none', color: C.cream, fontWeight: 700, fontSize: '1rem', cursor: 'pointer', padding: 0, display: 'inline-flex', alignItems: 'center', gap: '0.3rem', opacity: renameBusy ? 0.5 : 1 }}
            >
              {customer}
              <span style={{ color: C.lightBrown, fontSize: '0.7rem', fontWeight: 400 }}>{renameBusy ? '⟳' : '✎'}</span>
            </button>
          )}
          <span style={{ color: C.lightBrown, fontSize: '0.82rem' }}>{date}</span>
          {sessionLinked
            ? <span title="Tied to its animal — the cut card, box labels and cure seals follow the animal, not the name" style={{ color: C.green, fontSize: '0.72rem', fontWeight: 700 }}>🔗 animal</span>
            : <span title="No animal on this session — scan its carcass tag to link it (fine to leave for retail or repack)" style={{ color: C.lightBrown, fontSize: '0.72rem' }}>no animal linked</span>}
          {/* Status badge + quick-change */}
          {currentStatus === 'scanning' && (
            <button onClick={() => updateSessionStatus('burger')} title="Cuts packed — the trim still has to be ground"
              style={{ background: 'transparent', border: '1px solid rgba(217,108,90,0.4)', color: '#D96C5A', borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
              🍔 Burger
            </button>
          )}
          {(currentStatus === 'scanning' || currentStatus === 'burger') && (
            <button onClick={() => updateSessionStatus('value_add')}
              style={{ background: 'transparent', border: '1px solid rgba(232,136,58,0.4)', color: '#E8883A', borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
              → Value Add
            </button>
          )}
          {currentStatus === 'burger' && (
            <>
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#D96C5A', background: 'rgba(217,108,90,0.12)', borderRadius: 99, padding: '2px 8px' }}>🍔 Burger</span>
              <button onClick={() => updateSessionStatus(finishedStatus(cmc))}
                style={{ background: 'transparent', border: `1px solid rgba(76,175,80,0.4)`, color: C.green, borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
                ✓ Complete
              </button>
            </>
          )}
          {currentStatus === 'value_add' && (
            <>
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#E8883A', background: 'rgba(232,136,58,0.12)', borderRadius: 99, padding: '2px 8px' }}>◆ Value Add</span>
              <button onClick={() => updateSessionStatus(finishedStatus(cmc))}
                style={{ background: 'transparent', border: `1px solid rgba(76,175,80,0.4)`, color: C.green, borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
                ✓ Complete
              </button>
            </>
          )}
          {currentStatus === 'ready_to_invoice' && (
            <>
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#C3A6FF', background: 'rgba(195,166,255,0.12)', borderRadius: 99, padding: '2px 8px' }}>💵 Ready to Invoice</span>
              <button onClick={() => updateSessionStatus('complete')}
                style={{ background: 'transparent', border: '1px solid rgba(195,166,255,0.5)', color: '#C3A6FF', borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
                💵 Invoiced → Freezer
              </button>
            </>
          )}
          {currentStatus === 'complete' && (
            <>
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#7CAFDD', background: 'rgba(124,175,221,0.12)', borderRadius: 99, padding: '2px 8px' }}>🧊 In Freezer</span>
              <button onClick={() => updateSessionStatus('picked_up')}
                style={{ background: 'transparent', border: `1px solid rgba(76,175,80,0.4)`, color: C.green, borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
                📦 Picked Up
              </button>
              <button onClick={() => updateSessionStatus('baker_storage')}
                style={{ background: 'transparent', border: `1px solid ${C.tan}`, color: C.tan, borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
                🚚 Baker Storage
              </button>
            </>
          )}
          {currentStatus === 'baker_storage' && (
            <>
              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: C.tan, background: 'rgba(201,168,130,0.12)', borderRadius: 99, padding: '2px 8px' }}>🚚 Baker Storage</span>
              <button onClick={() => updateSessionStatus('picked_up')}
                style={{ background: 'transparent', border: `1px solid rgba(76,175,80,0.4)`, color: C.green, borderRadius: 3, padding: '0.2rem 0.6rem', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 600 }}>
                📦 Picked Up
              </button>
            </>
          )}
          {currentStatus === 'picked_up' && (
            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: C.green, background: 'rgba(76,175,80,0.1)', borderRadius: 99, padding: '2px 8px' }}>✓ Picked Up</span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          {sharedActive ? (
            <span title={`Combined across sessions sharing this carcass: ${partnerNames}`}
              style={{ fontSize: '0.78rem', fontWeight: 700, color: poolYieldColor, fontFamily: 'monospace' }}>
              ⋈ {poolYieldPct.toFixed(1)}% combined yield
            </span>
          ) : totalInputLbs > 0 && totalOutputLbs > 0 && (
            <span title={yieldTip} style={{ fontSize: '0.78rem', fontWeight: 700, color: yieldColor, fontFamily: 'monospace' }}>
              {yieldPct.toFixed(1)}% {multiInput ? `combined (${inputs.length} in)` : 'session yield'}
            </span>
          )}
          {paceLbsHr !== null && (
            <span title="Pounds packed over the trailing hour of this session's scans — every station on it, not just this one."
              style={{ fontSize: '0.78rem', fontWeight: 700, color: C.tan, fontFamily: 'monospace' }}>
              ⚡ {Math.round(paceLbsHr)} lb/hr
            </span>
          )}
          <a href="/processing?tab=browser" target="_blank" rel="noopener" title="Open the PLU list in a new tab"
            style={{ fontSize: '0.72rem', color: C.lightBrown, textDecoration: 'underline', textUnderlineOffset: 3 }}>
            {Object.keys(pluMap).length} PLUs ↗
          </a>
          {boxes.length > 0 && (
            <button
              onClick={generateCutoutReport}
              disabled={reportLoading}
              style={{
                background: 'rgba(201,168,130,0.15)', border: '1px solid rgba(201,168,130,0.35)',
                borderRadius: 3, padding: '0.3rem 0.75rem', color: C.tan,
                fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
              }}
            >
              {reportLoading ? '⟳ Building…' : '📋 Packout Slip'}
            </button>
          )}
          <Link href="/processing?tab=browser" style={{ color: C.lightBrown, fontSize: '0.75rem', textDecoration: 'none', opacity: 0.6 }}>PLU Browser ›</Link>
        </div>
      </div>

      {/* ── Producer scale label ──
          The office set a producer's own label on this card (Blegen Galloway
          and the like), and the scale defaults to the house one. It bands the
          whole screen, not a chip, because by the time a wrong label is on a
          package it has already been printed (Charlie, 2026-09-23). Read off
          the session's resolved card, so it shows however the session opened. */}
      {(expected?.scaleLabels?.length ?? 0) > 0 && (
        <div style={{
          background: C.tan, color: C.dark, padding: '0.5rem 1.25rem', flexShrink: 0,
          fontSize: '0.95rem', fontWeight: 800, letterSpacing: '0.04em',
          display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap',
        }}>
          <span>🏷 SCALE LABEL: {expected!.scaleLabels!.join(' / ').toUpperCase()}</span>
          {expected!.scaleLabels!.map(l => {
            // Whether this label has a PLU set, and whether it's on the scales.
            const set = producerSets.find(ps => ps.key === labelKey(l))
            const nums = set?.items.map(i => Number(i.plu_number)).filter(Number.isFinite) ?? []
            return (
              <span key={l} style={{ fontSize: '0.75rem', fontWeight: 600, letterSpacing: 0 }}>
                {/* Blegen's and Hollenbeck's formats print no barcode, and this
                    line used to send the crew to exactly those labels (AE,
                    2026-09-29: "Blegens has no scan code on label"). Both whole-
                    box labels count the same (Charlie: assorted cuts is treated
                    like the meat box). */}
                {set && !set.prints_barcode
                  ? `⚠ ${set.name} labels print with NO barcode — nothing off them will scan. Weigh the finished box on the HOUSE label as MEAT BOX (PLU 1)${!expected?.species?.length || expected.species.some(sp => /beef/i.test(sp)) ? ' or BEEF ASSORTED CUTS (PLU 207)' : ''} and scan that.`
                : !set
                  ? 'Switch the scale to this label — not the house label.'
                  : !set.loaded_at
                    ? `⚠ ${set.name}'s PLUs aren't marked as on the scales — load them (Producer Labels) before packing.`
                    : `Key ${set.name}'s PLUs${nums.length ? ` (${Math.min(...nums)}–${Math.max(...nums)})` : ''}, not the house ones — a house label gets flagged.`}
              </span>
            )
          })}
        </div>
      )}

      {/* ── Box tabs ── */}
      <div style={{
        background: 'rgba(0,0,0,0.3)', borderBottom: '1px solid rgba(166,120,90,0.2)',
        padding: '0.45rem 1.25rem', display: 'flex', alignItems: 'center',
        gap: '0.4rem', flexShrink: 0, overflowX: 'auto',
      }}>
        {boxes.map(box => (
          <button
            key={box.id}
            onClick={() => switchBox(box)}
            onContextMenu={e => { e.preventDefault(); setBoxMenu({ box, x: e.clientX, y: e.clientY }) }}
            title={box.is_closed ? 'Right-click to reopen it or reassign it to another session' : 'Right-click to reassign to another session'}
            style={{
              padding: '0.35rem 0.9rem', borderRadius: 3, cursor: 'pointer',
              fontSize: '0.85rem', fontWeight: 700, whiteSpace: 'nowrap',
              border: activeBox?.id === box.id ? 'none' : '1px solid rgba(166,120,90,0.25)',
              background: activeBox?.id === box.id ? C.tan : 'transparent',
              color: activeBox?.id === box.id ? C.dark : (box.is_closed ? C.green : C.tan),
            }}
          >
            Box {box.box_number}{box.is_final ? ' ★' : ''}{box.box_label ? ` · ${box.box_label}` : ''} {box.is_closed ? '✓' : '●'}
          </button>
        ))}
        <div style={{ width: 1, height: 18, background: 'rgba(166,120,90,0.25)', margin: '0 0.3rem', flexShrink: 0 }} />
        <button onClick={() => addBox(false)} style={{ padding: '0.35rem 0.85rem', border: `1px solid ${C.tan}`, borderRadius: 3, background: 'transparent', color: C.tan, fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
          + Box
        </button>
        <button onClick={() => addBox(true)} style={{ padding: '0.35rem 0.85rem', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, background: 'transparent', color: C.lightBrown, fontSize: '0.78rem', cursor: 'pointer', whiteSpace: 'nowrap' }} title="Add final box (prints ★ on label)">
          + Final ★
        </button>
      </div>

      {/* ── Main content ── */}
      {/* The scan feed no longer runs the full width of the monitor: the
          weights land near the middle and the customer's outstanding cuts
          take the right-hand side (Charlie, 2026-08-18). */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden', minHeight: 0 }}>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '1rem 1.5rem', gap: '0.85rem', overflow: 'hidden', minHeight: 0, minWidth: 0 }}>

        {/* Scan input */}
        <div
          onClick={() => scanRef.current?.focus()}
          style={{
            flexShrink: 0, background: 'rgba(255,255,255,0.04)',
            border: `2px solid ${takeOut && !flash ? '#E8883A' : borderColor}`, borderRadius: 6,
            padding: '0.85rem 1.25rem', display: 'flex', alignItems: 'center',
            gap: '1rem', cursor: 'text', transition: 'border-color 0.25s',
          }}
        >
          <span style={{ fontSize: '1.6rem', flexShrink: 0, lineHeight: 1 }}>
            {flash === 'ok' ? '✓' : flash === 'warn' || flash === 'bad' ? '⚠' : processing ? '⟳' : '🔍'}
          </span>
          <input
            ref={scanRef}
            value={scanValue}
            // Backspace, paste and the like still land here; the gun's digits
            // come through the global key redirect above.
            onChange={e => applyScanInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && scanValue.length > 0 && scanValue.length < 13) {
                if (/^CMC-\d{8}-\d{3}$/.test(scanValue)) addInput(scanValue)
                else if (/^CT-[0-9a-f-]{36}$/.test(scanValue)) addInput(scanValue)
                else if (/^\d{5,6}-\w+(-[LR])?$/i.test(scanValue)) addInput(scanValue.toUpperCase())
                else if (isCureTagNumber(scanValue)) openCureModal(scanValue)
                else { const v = scanValue; setScan(''); doScan(v) }
              }
            }}
            disabled={!isOpen}
            placeholder={
              !activeBox            ? 'Select or create a box above'
              : activeBox.is_closed ? 'Box closed — add a new box to continue'
              : takeOut             ? `TAKE OUT — scan a package to remove it from Box ${activeBox.box_number}`
              : 'Scan barcode…'
            }
            style={{
              flex: 1, background: 'transparent', border: 'none', outline: 'none',
              color: C.cream, fontSize: '1.55rem', fontFamily: 'monospace', letterSpacing: '0.15em',
            }}
          />
          {scanValue && (
            <button onClick={e => { e.stopPropagation(); setScan('') }} style={{ background: 'none', border: 'none', color: C.lightBrown, cursor: 'pointer', fontSize: '1.3rem', lineHeight: 1 }}>×</button>
          )}
          {/* Add ↔ Take out. Lives in the scan bar because it changes what the
              next scan does; switches itself back to Add when the box changes. */}
          {isOpen && (
            <button
              onClick={e => { e.stopPropagation(); setTakeOut(t => !t); setTimeout(() => scanRef.current?.focus(), 50) }}
              title={takeOut ? 'Back to adding packages' : 'Scan packages to take them OUT of this box'}
              style={{
                flexShrink: 0, borderRadius: 4, padding: '0.45rem 0.8rem', fontSize: '0.85rem', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
                background: takeOut ? '#E8883A' : 'transparent', color: takeOut ? C.dark : C.lightBrown,
                border: `1px solid ${takeOut ? '#E8883A' : 'rgba(166,120,90,0.4)'}`,
              }}>
              {takeOut ? '➕ Back to adding' : '➖ Take out'}
            </button>
          )}
        </div>

        {/* Feedback line */}
        <div style={{ flexShrink: 0, minHeight: '1.9rem', textAlign: 'center' }}>
          {lastItem && (
            <span style={{ fontSize: '1.05rem', fontWeight: 700, color: lastKind === 'bad' ? C.red : lastKind === 'warn' ? C.yellow : C.green }}>
              {lastKind === 'ok' ? '✓ ' : '⚠ '}{lastItem}
            </span>
          )}
          {labelUrl && (
            <div style={{ marginTop: '0.3rem' }}>
              {/* A link the user clicks is a navigation the blocker allows,
                  where a window.open from a script is not. */}
              <a href={labelUrl} target="_blank" rel="noopener" onClick={() => setLabelUrl(null)}
                style={{ display: 'inline-block', padding: '0.4rem 1rem', borderRadius: 3, background: 'rgba(201,168,130,0.2)', border: `1px solid ${C.tan}`, color: C.cream, fontWeight: 700, fontSize: '0.9rem', textDecoration: 'none' }}>
                🖨 Open the label in a new tab
              </a>
            </div>
          )}
        </div>

        {/* Box bar */}
        {activeBox && (
          <div style={{ flexShrink: 0 }}>
            {/* Top row: box info + actions */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                <span style={{ color: C.cream, fontWeight: 700, fontSize: '1.05rem' }}>
                  Box {activeBox.box_number}{activeBox.is_final ? ' ★' : ''}
                </span>
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: activeBox.is_closed ? C.green : C.tan }}>
                  {activeBox.is_closed ? '✓ Closed' : 'Open'}
                </span>
                <span style={{ fontSize: '0.82rem', color: C.lightBrown }}>
                  {scans.length} item{scans.length !== 1 ? 's' : ''} · {totalWeight.toFixed(2)} lbs
                </span>
                {/* Final toggle */}
                <button
                  onClick={toggleFinal}
                  title={activeBox.is_final ? 'Remove final marker' : 'Mark as final box'}
                  style={{
                    background: activeBox.is_final ? 'rgba(201,168,130,0.2)' : 'transparent',
                    border: `1px solid ${activeBox.is_final ? 'rgba(201,168,130,0.5)' : 'rgba(166,120,90,0.25)'}`,
                    borderRadius: 3, padding: '0.2rem 0.6rem',
                    color: activeBox.is_final ? C.tan : C.lightBrown,
                    fontSize: '0.75rem', cursor: 'pointer', fontWeight: activeBox.is_final ? 700 : 400,
                  }}
                >
                  {activeBox.is_final ? '★ Final' : '☆ Final'}
                </button>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button
                  onClick={() => deleteBox(activeBox)}
                  title="Delete this box and all its scans"
                  style={{ background: 'rgba(180,40,40,0.12)', border: '1px solid rgba(180,40,40,0.4)', borderRadius: 3, padding: '0.4rem 0.75rem', color: '#e05555', fontSize: '0.78rem', cursor: 'pointer' }}
                >
                  🗑 Delete
                </button>
                {/* Printed BEFORE the box is filled and stuck inside the lid, so
                    several open boxes on the bench aren't anonymous. */}
                {!activeBox.is_closed && (
                  <button
                    onClick={() => openPrintWindow(activeBox, scans, labelFlags, 'pretag')}
                    title="Print a box-number sticker for the inside of the lid"
                    style={{ background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, padding: '0.4rem 0.75rem', color: C.lightBrown, fontSize: '0.78rem', cursor: 'pointer' }}
                  >
                    🔖 Box Tag
                  </button>
                )}
                <button
                  onClick={() => openPrintWindow(activeBox, scans)}
                  title={boxPrintsWIP(activeBox)
                    ? 'This box is headed to value add — prints the WIP tag'
                    : 'Prints the finished box label'}
                  style={{ background: 'transparent', border: `1px solid ${C.tan}`, borderRadius: 3, padding: '0.4rem 0.9rem', color: C.tan, fontSize: '0.82rem', cursor: 'pointer', fontWeight: 600 }}
                >
                  {boxPrintsWIP(activeBox) ? '🏷 Print WIP Tag' : '🖨 Print Label'}
                </button>
                {/* Auto-recognition is a guess about intent — always leave a way
                    to print the other one without renaming the box. */}
                <button
                  onClick={() => openPrintWindow(activeBox, scans, labelFlags, boxPrintsWIP(activeBox) ? 'std' : 'wip')}
                  title={boxPrintsWIP(activeBox)
                    ? 'Print the finished box label instead'
                    : 'Print this box as a WIP tag for value add'}
                  style={{ background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, padding: '0.4rem 0.75rem', color: C.lightBrown, fontSize: '0.78rem', cursor: 'pointer' }}
                >
                  {boxPrintsWIP(activeBox) ? '🖨 Box label' : '🏷 WIP'}
                </button>
                {isOpen && (
                  <button
                    onClick={writeOffEmptyBox}
                    title="The box is physically empty but packages are still listed — write the rest off as missing"
                    style={{ background: 'transparent', border: `1px solid ${C.red}`, borderRadius: 3, padding: '0.4rem 0.75rem', color: C.red, fontSize: '0.78rem', cursor: 'pointer', fontWeight: 700 }}
                  >
                    ∅ Box is empty
                  </button>
                )}
                {isOpen && (
                  <button
                    onClick={closeBox}
                    style={{ background: C.green, border: 'none', borderRadius: 3, padding: '0.4rem 1.1rem', color: C.dark, fontSize: '0.85rem', cursor: 'pointer', fontWeight: 700 }}
                  >
                    ✓ Close Box
                  </button>
                )}
              </div>
            </div>
            {/* Per-box recipient name + retail-order link */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.65rem', color: 'rgba(166,120,90,0.5)', textTransform: 'uppercase', letterSpacing: '0.1em', flexShrink: 0 }}>For:</span>
              <input
                // The label is in the key so one typed on another computer shows
                // here, instead of this field's old copy saving back over it.
                key={`${activeBox.id}|${activeBox.box_label ?? ''}`}
                defaultValue={activeBox.box_label ?? ''}
                onBlur={e => saveBoxLabel(activeBox, e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { (e.target as HTMLInputElement).blur() } }}
                placeholder="Box recipient / retail customer (optional) — prints on label"
                style={{ flex: 1, minWidth: 200, maxWidth: 380, background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 3, padding: '0.3rem 0.55rem', color: C.cream, fontSize: '0.82rem', outline: 'none' }}
              />
              {linkedOrder ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', background: 'rgba(76,175,80,0.12)', border: '1px solid rgba(76,175,80,0.4)', borderRadius: 3, padding: '0.25rem 0.5rem' }}>
                  <span style={{ color: C.green, fontSize: '0.8rem', fontWeight: 700 }}>📋 {linkedOrder.customer_name}</span>
                  <span style={{ color: C.lightBrown, fontSize: '0.72rem' }}>due {fmtDue(linkedOrder.due_date)}</span>
                  <button onClick={() => unlinkOrder(activeBox)} title="Unlink order" style={{ background: 'none', border: 'none', color: C.lightBrown, cursor: 'pointer', fontSize: '0.95rem', lineHeight: 1, padding: 0 }}>✕</button>
                </div>
              ) : (
                <button onClick={() => { loadOrders(); setShowOrderPicker(true) }} style={{ background: 'rgba(201,168,130,0.12)', border: '1px solid rgba(201,168,130,0.4)', borderRadius: 3, padding: '0.3rem 0.7rem', color: C.tan, fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}>📋 Link retail order</button>
              )}
            </div>
            {/* What the linked customer ordered — a packing reference */}
            {linkedOrder && (linkedOrder.retail_order_items?.length ?? 0) > 0 && (
              <div style={{ marginBottom: '0.5rem', background: 'rgba(76,175,80,0.06)', border: '1px solid rgba(76,175,80,0.2)', borderRadius: 4, padding: '0.4rem 0.6rem' }}>
                <div style={{ fontSize: '0.64rem', color: C.green, textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700, marginBottom: '0.3rem' }}>📋 {linkedOrder.customer_name} ordered</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem 0.9rem' }}>
                  {linkedOrder.retail_order_items!.map(it => (
                    <span key={it.id} style={{ fontSize: '0.78rem', color: C.cream }}>
                      <strong style={{ color: C.tan }}>{it.qty_ordered}{it.unit === 'LB' ? ' lb' : '×'}</strong> {it.item_name}
                      {it.notes ? <span style={{ color: C.lightBrown }}> ({it.notes})</span> : null}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {/* Box type + label flags row */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.65rem', color: 'rgba(166,120,90,0.5)', textTransform: 'uppercase', letterSpacing: '0.1em', marginRight: '0.2rem' }}>Type:</span>
              {/* Box type — sticky per session, drives the compliance mark on every box */}
              {BOX_TYPES.map(t => (
                <button
                  key={t}
                  onClick={() => applyBoxType(t)}
                  title={BOX_TYPE_HELP[t]}
                  style={{
                    background: boxType === t ? 'rgba(201,168,130,0.28)' : 'rgba(255,255,255,0.03)',
                    border: `1px solid ${boxType === t ? 'rgba(201,168,130,0.6)' : 'rgba(166,120,90,0.2)'}`,
                    borderRadius: 3, padding: '0.2rem 0.7rem',
                    color: boxType === t ? C.cream : C.lightBrown,
                    fontSize: '0.72rem', cursor: 'pointer', fontWeight: boxType === t ? 700 : 400,
                  }}
                >
                  {boxType === t ? '✓ ' : ''}{t}
                </button>
              ))}
              {/* CMC — ownership, not a mark. Any type above can be ours. */}
              <button
                title={CMC_HELP}
                onClick={() => applyCmc(!cmc)}
                style={{
                  background: cmc ? 'rgba(201,168,130,0.2)' : 'rgba(255,255,255,0.03)',
                  border: `1px solid ${cmc ? 'rgba(201,168,130,0.45)' : 'rgba(166,120,90,0.2)'}`,
                  borderRadius: 3, padding: '0.2rem 0.6rem', marginLeft: '0.5rem',
                  color: cmc ? C.cream : C.lightBrown,
                  fontSize: '0.72rem', cursor: 'pointer', fontWeight: cmc ? 700 : 400,
                }}
              >
                {cmc ? '☑' : '☐'} CMC
              </button>
              {/* Printer width — this station's setting, not this session's, so
                  it stays put when the next customer's boxes start. */}
              <span style={{ fontSize: '0.65rem', color: 'rgba(166,120,90,0.5)', textTransform: 'uppercase', letterSpacing: '0.1em', marginLeft: '0.6rem' }}>Printer:</span>
              {(['4in', '62mm'] as LabelRoll[]).map(r => (
                <button
                  key={r}
                  onClick={() => pickLabelRoll(r)}
                  title={r === '4in'
                    ? 'The 4x6 thermal label printer at the packing bench.'
                    : 'A Brother QL on the 62mm continuous roll — same label, reflowed 2.4in wide and longer. Remembered on this computer.'}
                  style={{
                    background: labelRoll === r ? 'rgba(201,168,130,0.28)' : 'rgba(255,255,255,0.03)',
                    border: `1px solid ${labelRoll === r ? 'rgba(201,168,130,0.6)' : 'rgba(166,120,90,0.2)'}`,
                    borderRadius: 3, padding: '0.2rem 0.7rem',
                    color: labelRoll === r ? C.cream : C.lightBrown,
                    fontSize: '0.72rem', cursor: 'pointer', fontWeight: labelRoll === r ? 700 : 400,
                  }}
                >
                  {labelRoll === r ? '✓ ' : ''}{ROLL_LABEL[r]}
                </button>
              ))}
              {/* Scales at this station — a station setting, like the printer.
                  Multi-pick, because a station can run a box scale and a packaging
                  scale at once; one tap swaps every picked scale's store-name line
                  (what its labels print as the store) to this customer, and back. */}
              <span style={{ fontSize: '0.65rem', color: 'rgba(166,120,90,0.5)', textTransform: 'uppercase', letterSpacing: '0.1em', marginLeft: '0.6rem' }}>Scales:</span>
              {SCALES.map(sc => {
                const on = scaleIps.includes(sc.ip)
                return (
                  <button
                    key={sc.ip}
                    onClick={() => toggleScale(sc.ip)}
                    title={`Hobart scale at ${sc.ip}${wedgeOn(sc.name) ? ' — its call-up board is online' : wedges.some(w => w.scale === sc.name) ? ' — its call-up board is not checking in' : ''}. Pick every scale this station is working; tap again to unset.`}
                    style={{
                      background: on ? 'rgba(201,168,130,0.28)' : 'rgba(255,255,255,0.03)',
                      border: `1px solid ${on ? 'rgba(201,168,130,0.6)' : 'rgba(166,120,90,0.2)'}`,
                      borderRadius: 3, padding: '0.2rem 0.7rem',
                      color: on ? C.cream : C.lightBrown,
                      fontSize: '0.72rem', cursor: 'pointer', fontWeight: on ? 700 : 400,
                    }}
                  >
                    {on ? '✓ ' : ''}{sc.name}
                    {on && (
                      <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: 3, marginLeft: '0.35rem', verticalAlign: 'middle',
                        background: wedgeOn(sc.name) ? C.green : wedges.some(w => w.scale === sc.name) ? C.red : 'rgba(166,120,90,0.35)' }} />
                    )}
                  </button>
                )
              })}
              {scaleIps.length > 0 && (
                <>
                  <button
                    disabled={scaleNameBusy || !customer}
                    onClick={() => pushStoreName(customer)}
                    title="Put this customer's name on the scale — its labels print the name where the store name goes."
                    style={{
                      background: 'rgba(76,175,80,0.15)', border: '1px solid rgba(76,175,80,0.4)',
                      borderRadius: 3, padding: '0.2rem 0.7rem', marginLeft: '0.5rem',
                      color: C.green, fontSize: '0.72rem', cursor: 'pointer', fontWeight: 700,
                      opacity: scaleNameBusy || !customer ? 0.5 : 1,
                    }}
                  >
                    🏷 Name → scale
                  </button>
                  <button
                    disabled={scaleNameBusy}
                    onClick={() => pushStoreName(SCALE_DEFAULT_NAME)}
                    title={`Put the scale back to ${SCALE_DEFAULT_NAME}.`}
                    style={{
                      background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(166,120,90,0.3)',
                      borderRadius: 3, padding: '0.2rem 0.7rem',
                      color: C.lightBrown, fontSize: '0.72rem', cursor: 'pointer',
                      opacity: scaleNameBusy ? 0.5 : 1,
                    }}
                  >
                    ↩ CMC
                  </button>
                  {scaleNameStatus && (
                    <span style={{ fontSize: '0.72rem', color: scaleNameStatus.startsWith('✓') ? C.green : scaleNameStatus.startsWith('⏳') ? C.lightBrown : C.yellow }}>
                      {scaleNameStatus}
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* ── Inputs panel ── */}
        <div style={{ flexShrink: 0 }}>
          {carcassMismatch && (
            <div style={{
              display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.35rem',
              padding: '0.4rem 0.7rem', borderRadius: 4,
              background: 'rgba(217,119,6,0.15)', border: `1px solid ${C.yellow}`,
            }}>
              <span style={{ fontSize: '0.95rem', flexShrink: 0 }}>⚠</span>
              <span style={{ fontSize: '0.78rem', color: C.cream, lineHeight: 1.35 }}>
                This session is named <strong>{carcassMismatch.claimed} lb</strong>, but the carcass scanned into it
                weighs <strong>{carcassMismatch.scanned.map(w => w.toFixed(1)).join(' + ')} lb</strong>.
                {' '}If that&rsquo;s the wrong animal, pull it out below and scan the right tag — the cut card and the
                packout slip both come off it.
              </span>
            </div>
          )}
          <div
            onClick={() => setShowInputs(p => !p)}
            style={{
              display: 'flex', alignItems: 'center', gap: '0.6rem',
              padding: '0.4rem 0.75rem', borderRadius: showInputs ? '4px 4px 0 0' : 4,
              cursor: 'pointer', userSelect: 'none',
              background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(166,120,90,0.18)',
            }}
          >
            <span style={{ fontSize: '0.75rem', color: C.lightBrown, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', flexShrink: 0 }}>
              📦 Inputs
            </span>
            <span style={{ fontSize: '0.78rem', color: C.cream }}>
              {inputs.length} item{inputs.length !== 1 ? 's' : ''}
              {totalInputLbs > 0 && <> · {totalInputLbs.toFixed(2)} lbs in</>}
            </span>
            {totalInputLbs > 0 && totalOutputLbs > 0 && (
              <>
                <span style={{ fontSize: '0.68rem', color: 'rgba(166,120,90,0.35)' }}>→</span>
                <span style={{ fontSize: '0.78rem', color: C.cream }}>{totalOutputLbs.toFixed(2)} lbs out</span>
                {!sharedActive && (
                  <span title={yieldTip} style={{
                    fontSize: '0.74rem', fontWeight: 700, borderRadius: 3, padding: '0.1rem 0.45rem', flexShrink: 0,
                    background: yieldPct >= 80 ? 'rgba(76,175,80,0.18)' : yieldPct >= 65 ? 'rgba(217,119,6,0.18)' : 'rgba(229,62,62,0.18)',
                    color: yieldColor,
                  }}>
                    {yieldPct.toFixed(1)}% {multiInput ? 'combined' : 'yield'}
                  </span>
                )}
              </>
            )}
            {sharedActive && (
              <>
                <span title={`Half shared with ${partnerNames} — yield is judged against everything pulling from it:\n(${totalOutputLbs.toFixed(1)} + ${sharedYield.other_output_lbs.toFixed(1)} lbs out) ÷ ${sharedYield.pool_input_lbs.toFixed(1)} lbs in`}
                  style={{
                    fontSize: '0.74rem', fontWeight: 700, borderRadius: 3, padding: '0.1rem 0.45rem', flexShrink: 0,
                    background: poolYieldPct >= 80 ? 'rgba(76,175,80,0.18)' : poolYieldPct >= 65 ? 'rgba(217,119,6,0.18)' : 'rgba(229,62,62,0.18)',
                    color: poolYieldColor,
                  }}>
                  ⋈ {poolYieldPct.toFixed(1)}% combined
                </span>
                <span style={{ fontSize: '0.7rem', color: C.lightBrown, flexShrink: 0 }}>
                  shared w/ {partnerNames}
                </span>
              </>
            )}
            <span style={{ marginLeft: 'auto', fontSize: '0.68rem', color: C.lightBrown }}>{showInputs ? '▲' : '▼'}</span>
          </div>

          {/* When several things were scanned in, list them right under the header
              even while collapsed, so it's plain that the yield above is those N
              inputs combined — not the one case (Charlie, 2026-07-29). */}
          {!showInputs && multiInput && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem', padding: '0.35rem 0.2rem 0.1rem' }}>
              {inputs.map(inp => (
                <span key={inp.id} style={{
                  fontSize: '0.7rem', color: C.tan, background: 'rgba(0,0,0,0.25)',
                  border: '1px solid rgba(166,120,90,0.18)', borderRadius: 3, padding: '0.12rem 0.4rem',
                }}>
                  {inp.input_type === 'premade' ? '📦' : inp.input_type === 'carcass' ? speciesIcon(speciesFromDescription(inp.description)) : '🥩'}{' '}
                  {inp.box_identifier || inp.description || '—'}
                  {inp.weight_lbs != null && <span style={{ color: C.lightBrown, fontFamily: 'monospace' }}> · {Number(inp.weight_lbs).toFixed(1)}lb</span>}
                </span>
              ))}
            </div>
          )}

          {showInputs && (
            <div style={{ background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(166,120,90,0.18)', borderTop: 'none', borderRadius: '0 0 4px 4px', padding: '0.55rem 0.65rem' }}>

              {/* Quick-add form */}
              <div style={{ marginBottom: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                {/* Row 1: desc + weight + type */}
                <div style={{ display: 'flex', gap: '0.35rem' }}>
                  <input
                    placeholder="Description (or scan a barcode)"
                    value={newInputDesc}
                    onChange={e => setNewInputDesc(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') addManualInput() }}
                    style={{ flex: 2, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, padding: '0.32rem 0.5rem', color: C.cream, fontSize: '0.82rem', outline: 'none' }}
                  />
                  <input
                    type="number"
                    placeholder="Lbs"
                    value={newInputWt}
                    onChange={e => setNewInputWt(e.target.value)}
                    style={{ width: 68, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, padding: '0.32rem 0.4rem', color: C.cream, fontSize: '0.82rem', outline: 'none' }}
                  />
                  <select
                    value={newInputType}
                    onChange={e => setNewInputType(e.target.value as 'raw' | 'premade' | 'carcass')}
                    style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, padding: '0.32rem 0.35rem', color: C.cream, fontSize: '0.78rem', outline: 'none' }}
                  >
                    <option value="raw">Raw</option>
                    <option value="premade">Premade</option>
                    <option value="carcass">Carcass</option>
                  </select>
                </div>
                {/* Row 2: notes + add button */}
                <div style={{ display: 'flex', gap: '0.35rem' }}>
                  <input
                    placeholder="Notes — e.g. grind coarse, keep roasts separate, mix with pork…"
                    value={newInputNotes}
                    onChange={e => setNewInputNotes(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') addManualInput() }}
                    style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, padding: '0.32rem 0.5rem', color: C.cream, fontSize: '0.82rem', outline: 'none' }}
                  />
                  <button
                    onClick={addManualInput}
                    disabled={addingInput || (!newInputDesc.trim() && !newInputWt)}
                    style={{ background: (!newInputDesc.trim() && !newInputWt) ? C.medBrown : C.tan, border: 'none', borderRadius: 3, padding: '0.32rem 0.85rem', color: C.dark, fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer', opacity: addingInput ? 0.6 : 1, flexShrink: 0 }}
                  >
                    + Add
                  </button>
                </div>
              </div>

              {/* Input list */}
              <div style={{ maxHeight: 200, overflowY: 'auto' }}>
                {inputs.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'rgba(166,120,90,0.4)', fontSize: '0.78rem', padding: '0.65rem', fontStyle: 'italic' }}>
                    No inputs yet — scan a carcass tag or CMC box label, or add manually
                  </div>
                ) : inputs.map((inp, idx) => (
                  <div key={inp.id} style={{ padding: '0.4rem 0.2rem', borderBottom: '1px solid rgba(166,120,90,0.08)' }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem' }}>
                      {/* # + emoji */}
                      <span style={{ fontSize: '0.7rem', color: C.lightBrown, flexShrink: 0, minWidth: 18 }}>
                        {idx + 1}.
                      </span>
                      <span style={{ fontSize: '0.78rem', flexShrink: 0 }}>
                        {inp.input_type === 'premade' ? '📦' : inp.input_type === 'carcass' ? speciesIcon(speciesFromDescription(inp.description)) : '🥩'}
                      </span>
                      {/* Description */}
                      <span style={{ flex: 1, color: C.cream, fontSize: '0.84rem', fontWeight: 600 }}>
                        {inp.description || inp.box_identifier || '—'}
                      </span>
                      {/* Weight */}
                      {inp.weight_lbs != null && (
                        <span style={{ color: C.tan, fontSize: '0.82rem', fontFamily: 'monospace', flexShrink: 0 }}>
                          {Number(inp.weight_lbs).toFixed(1)} lb
                        </span>
                      )}
                      {/* Remove */}
                      <button
                        onClick={() => removeInput(inp.id)}
                        style={{ background: 'none', border: 'none', color: 'rgba(166,120,90,0.35)', cursor: 'pointer', fontSize: '0.95rem', lineHeight: 1, padding: '0 0.1rem', flexShrink: 0 }}
                      >×</button>
                    </div>
                    {/* Notes line */}
                    {inp.notes && (
                      <div style={{ marginLeft: 36, marginTop: '0.15rem', fontSize: '0.76rem', color: C.lightBrown, fontStyle: 'italic' }}>
                        {inp.notes}
                      </div>
                    )}
                    {/* Barcode identifier (small, secondary) */}
                    {inp.box_identifier && (
                      <div style={{ marginLeft: 36, marginTop: '0.1rem', fontSize: '0.66rem', color: 'rgba(166,120,90,0.45)', fontFamily: 'monospace' }}>
                        {inp.box_identifier}
                        {(sharedYield?.shared_identifiers[inp.box_identifier]?.length ?? 0) > 0 && (
                          <span style={{ color: '#7CAFDD', marginLeft: 8, fontFamily: 'inherit' }}>
                            ⋈ shared w/ {sharedYield!.shared_identifiers[inp.box_identifier].join(', ')}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Scan list */}
        <div style={{ flex: 1, overflowY: 'auto', background: 'rgba(0,0,0,0.2)', border: '1px solid rgba(166,120,90,0.12)', borderRadius: 4, minHeight: 0 }}>
          {scans.length === 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: C.lightBrown, fontSize: '0.88rem', fontStyle: 'italic', padding: '2rem', textAlign: 'center' }}>
              {activeBox?.is_closed ? 'Box is closed' : isOpen ? 'Ready — start scanning' : 'Select a box above'}
            </div>
          ) : scans.map((scan, i) => (
            <div
              key={scan.id}
              style={{
                padding: '0.75rem 1.25rem', borderBottom: '1px solid rgba(166,120,90,0.08)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                background: i === 0 && flash === 'ok' ? 'rgba(76,175,80,0.07)' : 'transparent',
                transition: 'background 0.5s',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', minWidth: 0 }}>
                <span style={{ color: 'rgba(166,120,90,0.4)', fontSize: '0.72rem', fontFamily: 'monospace', flexShrink: 0, minWidth: 24, textAlign: 'right' }}>
                  {scans.length - i}
                </span>
                <span style={{ color: C.cream, fontSize: '0.95rem', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {scan.item_name || `PLU ${scan.plu_number}`}
                </span>
                <span style={{ color: C.lightBrown, fontSize: '0.75rem', fontFamily: 'monospace', flexShrink: 0 }}>
                  PLU {scan.plu_number}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexShrink: 0 }}>
                <span style={{ color: C.tan, fontWeight: 700, fontFamily: 'monospace', fontSize: '0.95rem' }}>
                  {Number(scan.weight_lbs).toFixed(2)} lb
                </span>
                {!activeBox?.is_closed && (
                  <>
                    <button
                      onClick={() => { setSplitModal({ scan }); setSplitCount(2) }}
                      title="Split into packages"
                      style={{ background: 'none', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 3, color: C.lightBrown, cursor: 'pointer', fontSize: '0.78rem', lineHeight: 1, padding: '0.15rem 0.4rem', fontWeight: 700 }}
                    >÷</button>
                    <button
                      onClick={() => {
                        if (window.confirm(`Remove ${scan.item_name} (${Number(scan.weight_lbs).toFixed(2)} lb)?`)) {
                          removeScan(scan.id)
                        }
                      }}
                      style={{ background: 'rgba(180,40,40,0.15)', border: '1px solid rgba(180,40,40,0.5)', borderRadius: 4, color: '#e05555', cursor: 'pointer', fontSize: '1rem', lineHeight: 1, padding: '0.25rem 0.55rem', fontWeight: 700 }}
                      title="Remove this scan"
                    >×</button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ color: C.lightBrown, fontSize: '0.8rem' }}>
            {boxes.filter(b => b.is_closed).length} box{boxes.filter(b => b.is_closed).length !== 1 ? 'es' : ''} closed · {closedWeight.toFixed(2)} lbs sealed
          </span>
          <span style={{ color: C.cream, fontWeight: 700, fontSize: '1.15rem', fontFamily: 'monospace' }}>
            {totalWeight.toFixed(2)} lbs
          </span>
        </div>

      </div>
      {/* ── Still to pack ─────────────────────────────────────────────────
          The customer's packaging sheet, live. A line only crosses itself off
          when a PLU that has been linked to it comes over the scale, so what
          is left standing is genuinely what is left to pack. */}
      {/* ── Producer session: packed by the box ──
          The producer's label prints no barcode, so the cut list below could
          never tick off. One whole-box label per box goes over the gun
          instead, and every pound of it counts toward the yield. */}
      {expected && boxOnlyProducer && (() => {
        const beef    = !expected.species.length || expected.species.some(sp => /beef/i.test(sp))
        const packed  = sessionScans.filter(sc => WHOLE_BOX_PLUS.has(sc.plu_number))
        const lbs     = packed.reduce((t, sc) => t + (Number(sc.weight_lbs) || 0), 0)
        return (
          <div style={{
            width: 400, flexShrink: 0, display: 'flex', flexDirection: 'column',
            borderLeft: '1px solid rgba(166,120,90,0.25)', background: 'rgba(0,0,0,0.18)',
            padding: '1rem 1rem 0.75rem', gap: '0.7rem', minHeight: 0,
          }}>
            <span style={{ color: C.tan, fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.12em' }}>
              PACK BY THE BOX · {boxOnlyProducer.toUpperCase()}
            </span>
            <div style={{ color: C.cream, fontSize: '0.95rem', lineHeight: 1.45 }}>
              {boxOnlyProducer}&apos;s labels print no barcode. Weigh each finished box on the house label as
              {' '}<strong>MEAT BOX</strong> (PLU 1){beef && <> or <strong>BEEF ASSORTED CUTS</strong> (PLU 207)</>} and scan that.
            </div>
            <div style={{ color: C.lightBrown, fontSize: '0.8rem', lineHeight: 1.45 }}>
              Every pound goes toward the yield. Which cuts are in each box isn&apos;t tracked for this producer.
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: C.cream, fontFamily: 'monospace', fontSize: '0.9rem', fontWeight: 700, borderTop: '1px solid rgba(166,120,90,0.25)', paddingTop: '0.5rem' }}>
              <span>{packed.length} box{packed.length === 1 ? '' : 'es'} scanned</span>
              <span>{lbs.toFixed(2)} lbs</span>
            </div>
          </div>
        )
      })()}
      {expected && !boxOnlyProducer && (
        <div style={{
          width: 400, flexShrink: 0, display: 'flex', flexDirection: 'column',
          borderLeft: '1px solid rgba(166,120,90,0.25)', background: 'rgba(0,0,0,0.18)',
          padding: '1rem 1rem 0.75rem', gap: '0.6rem', minHeight: 0,
        }}>
          <div style={{ flexShrink: 0 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
              <span style={{ color: C.tan, fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.12em' }}>
                STILL TO PACK
              </span>
              <span style={{ color: packedKeyCount === expectedKeys.length ? C.green : C.cream, fontSize: '0.9rem', fontWeight: 700, fontFamily: 'monospace' }}>
                {packedKeyCount}/{expectedKeys.length}
              </span>
            </div>
            {/* A name match is a guess the crew should be able to see, the same
                way the WIP tag prints how it matched. */}
            <div style={{ color: C.lightBrown, fontSize: '0.68rem', marginTop: '0.15rem' }}>
              {expected.name}{expected.cards > 1 ? ` · ${expected.cards} cards` : ''} · matched on {expected.via}
            </div>
          </div>

          {linkingPlu && (
            <div style={{ flexShrink: 0, background: 'rgba(201,168,130,0.14)', border: '1px solid rgba(201,168,130,0.5)', borderRadius: 4, padding: '0.5rem 0.6rem' }}>
              <div style={{ color: C.tan, fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.06em' }}>
                TAP THE LINE {linkingPlu.name} BELONGS TO
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.25rem' }}>
                <span style={{ color: C.lightBrown, fontSize: '0.72rem' }}>PLU {linkingPlu.plu} — remembered for every card after this one</span>
                <button onClick={() => setLinkingPlu(null)}
                  style={{ background: 'transparent', border: '1px solid rgba(166,120,90,0.4)', borderRadius: 3, color: C.lightBrown, fontSize: '0.7rem', padding: '0.15rem 0.5rem', cursor: 'pointer' }}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
            {(() => {
              // Packed lines drop off the list entirely rather than just
              // greying out — what's left standing is what's still owed, with
              // nothing to read past to find it (Charlie, 2026-08-18).
              let section = ''
              let card = -1
              return remainingLines.map(({ line: l, of, done }, i) => {
                // A beef card and a hog card on one bench read as one list
                // without a banner between them — "roasts" under which
                // animal? (Jill, 2026-09-04). One card needs no banner.
                const cardHead = expected.cards > 1 && l.card !== card ? (card = l.card, section = '', true) : false
                const head = l.section !== section ? (section = l.section) : null
                return (
                  <div key={`${l.card}-${l.key}-${i}`}>
                    {cardHead && (
                      <div style={{ color: C.cream, fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.16em', margin: `${i === 0 ? '0.3rem' : '1.1rem'} 0 0.1rem`, padding: '0.3rem 0.4rem', background: 'rgba(201,168,130,0.16)', border: '1px solid rgba(201,168,130,0.45)', borderRadius: 4 }}>
                        {PACK_SPECIES_BANNER[l.species] ?? `🏷 ${l.species.toUpperCase()}`}
                        {/* Two beef cards on one session banner identically,
                            which reads as the same list printed twice - the
                            "double beef cut card deal" (Chris, 2026-09-16). */}
                        {expected.lines.some(o => o.species === l.species && o.card !== l.card) && (
                          <span style={{ marginLeft: '0.4rem', color: C.tan, fontWeight: 700 }}>
                            {l.card + 1} OF {new Set(expected.lines.filter(o => o.species === l.species).map(o => o.card)).size}
                          </span>
                        )}
                      </div>
                    )}
                    {head && (
                      <div style={{ color: C.tan, fontSize: '0.64rem', fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', margin: '0.7rem 0 0.25rem', borderBottom: '1px solid rgba(166,120,90,0.2)', paddingBottom: '0.15rem' }}>
                        {head}
                      </div>
                    )}
                    <div
                      // The line's own species, not the session's first — a
                      // beef card and a pork card on one bench each own their
                      // links.
                      onClick={() => { if (linkingPlu) linkPluToCut(linkingPlu.plu, linkingPlu.name, l.key, l.species || expected.species[0] || 'beef') }}
                      style={{
                        display: 'flex', alignItems: 'baseline', gap: '0.4rem', padding: '0.22rem 0.35rem',
                        borderRadius: 3, cursor: linkingPlu ? 'pointer' : 'default',
                        background: linkingPlu ? 'rgba(201,168,130,0.08)' : 'transparent',
                      }}
                    >
                      <span style={{ width: 14, flexShrink: 0, color: C.lightBrown, fontSize: '0.8rem' }}>
                        ☐
                      </span>
                      <span style={{ color: C.cream, fontSize: '0.86rem', fontWeight: 600 }}>
                        {l.label || l.cut}
                      </span>
                      {of > 1 && (
                        <span
                          title={`${of} lines on this session ask for this cut and ${done} are packed so far. A package on the scale carries no spec, so read both lines and pack both.`}
                          style={{ flexShrink: 0, color: done ? C.yellow : C.lightBrown, fontSize: '0.68rem', fontWeight: 700, fontFamily: 'monospace', border: `1px solid ${done ? 'rgba(217,119,6,0.45)' : 'rgba(166,120,90,0.35)'}`, borderRadius: 2, padding: '0 3px' }}>
                          {done}/{of}
                        </span>
                      )}
                      <span style={{ color: C.lightBrown, fontSize: '0.72rem', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {l.spec}
                      </span>
                      {/* Call this line's PLU up on the station's scales. Only
                          a linked line has a PLU to send; a line with two (1 lb
                          and 2 lb packs) gets a tap per PLU. */}
                      {scaleIps.length > 0 && (plusForKey.get(l.key) ?? []).map(p => (
                        <button
                          key={p.plu}
                          onClick={e => { e.stopPropagation(); callUp(l.key, p.plu, p.name) }}
                          disabled={callups[l.key] === '⏳'}
                          title={`Call ${p.name || `PLU ${p.plu}`} up on ${scaleIps.length > 1 ? 'the picked scales' : 'the scale'} — the board types ${p.plu} into it like a scan.`}
                          style={{
                            flexShrink: 0, background: 'rgba(76,175,80,0.12)', border: '1px solid rgba(76,175,80,0.4)',
                            borderRadius: 3, padding: '0.05rem 0.45rem', color: C.green, fontSize: '0.7rem', fontWeight: 700,
                            fontFamily: 'monospace', cursor: 'pointer', opacity: callups[l.key] === '⏳' ? 0.5 : 1,
                          }}
                        >
                          ⚖ {(plusForKey.get(l.key)?.length ?? 0) > 1 ? p.plu : ''}
                        </button>
                      ))}
                      {callups[l.key] && (
                        <span style={{ flexShrink: 0, fontSize: '0.68rem', color: callups[l.key].startsWith('✓') ? C.green : callups[l.key].startsWith('⏳') ? C.lightBrown : C.yellow, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          title={callups[l.key]}>
                          {callups[l.key]}
                        </span>
                      )}
                    </div>
                  </div>
                )
              })
            })()}

            {/* What the scale has actually seen. Tap one to put it on a line —
                two taps, once, and every card after this checks itself off. */}
            {scanTally.length > 0 && (
              <>
                <div style={{ color: unclaimedCount ? C.yellow : C.lightBrown, fontSize: '0.64rem', fontWeight: 700, letterSpacing: '0.14em', margin: '0.9rem 0 0.25rem', borderBottom: `1px solid ${unclaimedCount ? 'rgba(217,119,6,0.3)' : 'rgba(166,120,90,0.2)'}`, paddingBottom: '0.15rem' }}>
                  SCANNED{unclaimedCount ? ` · ${unclaimedCount} NOT ON THE LIST` : ''}
                </div>
                {scanTally.map(u => (
                  <div key={u.plu}
                    onClick={() => setLinkingPlu(linkingPlu?.plu === u.plu ? null : { plu: u.plu, name: u.name })}
                    title={u.keys.length ? `Linked to ${u.keys.join(', ')} — tap to link it to another line too` : 'Tap, then tap the cut this is'}
                    style={{
                      display: 'flex', alignItems: 'baseline', gap: '0.4rem', padding: '0.22rem 0.35rem',
                      borderRadius: 3, cursor: 'pointer',
                      background: linkingPlu?.plu === u.plu ? 'rgba(201,168,130,0.2)' : 'transparent',
                      opacity: u.keys.length ? 0.55 : 1,
                    }}>
                    <span style={{ width: 14, flexShrink: 0, color: u.keys.length ? C.green : C.yellow, fontSize: '0.8rem' }}>
                      {u.keys.length ? '✓' : '⚯'}
                    </span>
                    <span style={{ color: C.cream, fontSize: '0.82rem', fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {u.name}
                    </span>
                    <span style={{ color: C.lightBrown, fontSize: '0.7rem', fontFamily: 'monospace', flexShrink: 0 }}>
                      {u.pkgs}×{u.lbs.toFixed(1)}
                    </span>
                  </div>
                ))}
              </>
            )}
          </div>

          {/* Undo a link made on the wrong line, without leaving the bench. */}
          {(expected.links ?? []).length > 0 && (
            <details style={{ flexShrink: 0 }}>
              <summary style={{ color: C.lightBrown, fontSize: '0.68rem', cursor: 'pointer', listStyle: 'none' }}>
                ⚯ {expected.links.length} PLU link{expected.links.length === 1 ? '' : 's'} learned
              </summary>
              <div style={{ maxHeight: 150, overflowY: 'auto', marginTop: '0.35rem' }}>
                {expected.links.map(l => (
                  <div key={`${l.species}-${l.cut_key}-${l.plu_number}`} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.7rem', color: C.lightBrown, padding: '0.12rem 0' }}>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {l.item_name ?? `PLU ${l.plu_number}`} → {l.cut_key}
                    </span>
                    <button onClick={() => unlinkPlu(l.plu_number, l.cut_key, l.species)}
                      style={{ background: 'transparent', border: 'none', color: '#e05555', fontSize: '0.72rem', cursor: 'pointer' }}>×</button>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
      </div>

      {/* ── Box right-click menu ── */}
      {boxMenu && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 250 }}
          onClick={() => setBoxMenu(null)}
          onContextMenu={e => { e.preventDefault(); setBoxMenu(null) }}>
          <div style={{ position: 'fixed', top: Math.min(boxMenu.y, window.innerHeight - 60), left: Math.min(boxMenu.x, window.innerWidth - 240), background: C.darkBrown, border: '1px solid rgba(166,120,90,0.45)', borderRadius: 6, boxShadow: '0 6px 24px rgba(0,0,0,0.6)', overflow: 'hidden' }}>
            <button
              onClick={e => { e.stopPropagation(); const b = boxMenu.box; setBoxMenu(null); setReassignBox(b); setReassignNewName(''); loadSessions() }}
              style={{ display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 'none', color: C.cream, padding: '0.7rem 1.1rem', fontSize: '0.88rem', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}>
              ⇄ Reassign Box {boxMenu.box.box_number} to another session…
            </button>
            {boxes.length > 1 && (
              <button
                onClick={e => { e.stopPropagation(); const b = boxMenu.box; setBoxMenu(null); setMergeBox(b) }}
                style={{ display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 'none', borderTop: '1px solid rgba(166,120,90,0.25)', color: C.cream, padding: '0.7rem 1.1rem', fontSize: '0.88rem', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                ⇉ Merge Box {boxMenu.box.box_number} into another box…
              </button>
            )}
            {boxMenu.box.is_closed && (
              <button
                onClick={e => { e.stopPropagation(); const b = boxMenu.box; setBoxMenu(null); reopenBox(b) }}
                style={{ display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 'none', borderTop: '1px solid rgba(166,120,90,0.25)', color: C.cream, padding: '0.7rem 1.1rem', fontSize: '0.88rem', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                ↩ Reopen Box {boxMenu.box.box_number}
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── Merge box modal ── */}
      {mergeBox && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: '1rem' }}
          onClick={() => { if (!boxMergeBusy) setMergeBox(null) }}>
          <div onClick={e => e.stopPropagation()} style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.4)', borderRadius: 8, padding: '1.5rem', width: '100%', maxWidth: 470, maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}>
            <div style={{ color: C.cream, fontWeight: 700, fontSize: '1.05rem', marginBottom: '0.35rem' }}>
              Merge Box {mergeBox.box_number} into…
            </div>
            <div style={{ color: C.lightBrown, fontSize: '0.78rem', lineHeight: 1.5, marginBottom: '1rem' }}>
              Everything scanned into Box {mergeBox.box_number} moves to the box you pick, and Box {mergeBox.box_number} goes
              away. The other boxes keep their numbers — their labels are already printed — so this session will skip
              number {mergeBox.box_number} from here on. The box you pick reprints its label with the new weight.
            </div>
            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
              {boxes.filter(b => b.id !== mergeBox.id).map(b => (
                <button
                  key={b.id}
                  disabled={boxMergeBusy}
                  onClick={() => mergeBoxInto(mergeBox, b)}
                  style={{
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem',
                    background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 5,
                    color: C.cream, padding: '0.7rem 0.95rem', fontSize: '0.9rem', cursor: boxMergeBusy ? 'wait' : 'pointer',
                    textAlign: 'left', opacity: boxMergeBusy ? 0.5 : 1,
                  }}>
                  <span style={{ fontWeight: 700 }}>Box {b.box_number}{b.is_closed ? ' ✓' : ''}</span>
                  <span style={{ color: C.lightBrown, fontSize: '0.78rem' }}>
                    {(Number(b.total_weight_lbs) || 0).toFixed(1)} lb
                    {b.box_label ? ` · ${b.box_label}` : ''}
                  </span>
                </button>
              ))}
            </div>
            <button
              onClick={() => setMergeBox(null)}
              disabled={boxMergeBusy}
              style={{ marginTop: '1rem', background: 'transparent', border: '1px solid rgba(166,120,90,0.35)', borderRadius: 5, color: C.lightBrown, padding: '0.55rem', fontSize: '0.85rem', cursor: 'pointer' }}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ── Reassign box modal ── */}
      {reassignBox && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: '1rem' }}
          onClick={() => { if (!reassignBusy) { setReassignBox(null); setReassignNewName('') } }}>
          <div onClick={e => e.stopPropagation()} style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.4)', borderRadius: 8, padding: '1.5rem', width: '100%', maxWidth: 470, maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
              <div style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                Reassign Box {reassignBox.box_number}
              </div>
              <button onClick={() => { setReassignBox(null); setReassignNewName('') }} disabled={reassignBusy}
                style={{ background: 'none', border: 'none', color: C.lightBrown, fontSize: '1.4rem', cursor: 'pointer', lineHeight: 1 }}>×</button>
            </div>
            <div style={{ color: C.lightBrown, fontSize: '0.8rem', marginBottom: '1rem' }}>
              {reassignBusy ? '⟳ Moving box…' : 'Its scans move with it, and a new label prints with the new session info.'}
            </div>

            {/* New session — who is this case for? */}
            <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '1rem' }}>
              <input
                value={reassignNewName}
                onChange={e => setReassignNewName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && reassignNewName.trim() && !reassignBusy) reassignBoxTo(reassignBox, reassignNewName.trim(), date) }}
                placeholder="New session — who is this case for?"
                disabled={reassignBusy}
                style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 4, padding: '0.55rem 0.7rem', color: C.cream, fontSize: '0.9rem', outline: 'none' }}
              />
              <button
                onClick={() => reassignBoxTo(reassignBox, reassignNewName.trim(), date)}
                disabled={reassignBusy || !reassignNewName.trim()}
                style={{ background: reassignNewName.trim() ? C.tan : C.medBrown, color: C.dark, border: 'none', borderRadius: 4, padding: '0.55rem 1rem', fontSize: '0.85rem', fontWeight: 700, cursor: 'pointer', opacity: reassignBusy ? 0.6 : 1, flexShrink: 0 }}>
                + New
              </button>
            </div>

            {/* Existing open sessions */}
            <div style={{ fontSize: '0.65rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.12em', marginBottom: '0.5rem' }}>
              Or pick an open session
            </div>
            {(() => {
              const open = sessions.filter(s =>
                s.status !== 'complete' && s.status !== 'ready_to_invoice' && !(s.customer_name === customer && s.session_date === date))
              return open.length === 0 ? (
                <div style={{ color: C.lightBrown, fontSize: '0.85rem', textAlign: 'center', padding: '1.5rem 1rem', fontStyle: 'italic' }}>
                  No other open sessions — type a name above to start one.
                </div>
              ) : (
                <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                  {open.map(s => (
                    <button key={`${s.customer_name}|${s.session_date}`}
                      onClick={() => reassignBoxTo(reassignBox, s.customer_name, s.session_date)}
                      disabled={reassignBusy}
                      style={{ textAlign: 'left', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 6, padding: '0.65rem 0.9rem', cursor: 'pointer', opacity: reassignBusy ? 0.5 : 1 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem' }}>
                        <span style={{ color: C.cream, fontWeight: 700, fontSize: '0.92rem' }}>{s.customer_name}</span>
                        <span style={{ color: C.lightBrown, fontSize: '0.74rem', flexShrink: 0 }}>{s.session_date}</span>
                      </div>
                      <div style={{ color: C.lightBrown, fontSize: '0.74rem', marginTop: '0.15rem' }}>
                        {s.status === 'value_add' ? '◆ Value Add · ' : s.status === 'burger' ? '🍔 Burger · ' : ''}{s.box_count} box{s.box_count !== 1 ? 'es' : ''}
                        {s.total_weight > 0 && ` · ${s.total_weight.toFixed(1)} lbs`}
                      </div>
                    </button>
                  ))}
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {/* ── Retail order picker ── */}
      {showOrderPicker && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: '1rem' }} onClick={() => setShowOrderPicker(false)}>
          <div onClick={e => e.stopPropagation()} style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.4)', borderRadius: 8, padding: '1.5rem', width: '100%', maxWidth: 470, maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <div style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                Tie Box {activeBox?.box_number} to a retail order
              </div>
              <button onClick={() => setShowOrderPicker(false)} style={{ background: 'none', border: 'none', color: C.lightBrown, fontSize: '1.4rem', cursor: 'pointer', lineHeight: 1 }}>×</button>
            </div>
            {orders.length === 0 ? (
              <div style={{ color: C.lightBrown, fontSize: '0.85rem', textAlign: 'center', padding: '2rem 1rem', lineHeight: 1.6 }}>
                No open retail orders.<br />Create one on the <Link href="/orders" style={{ color: C.tan }}>Orders page</Link> first.
              </div>
            ) : (
              <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {orders.map(o => {
                  const items = o.retail_order_items ?? []
                  const preview = items.slice(0, 3).map(it => it.item_name).join(', ')
                  return (
                    <button key={o.id} onClick={() => activeBox && linkOrder(activeBox, o)}
                      style={{ textAlign: 'left', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 6, padding: '0.7rem 0.9rem', cursor: 'pointer' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem' }}>
                        <span style={{ color: C.cream, fontWeight: 700, fontSize: '0.95rem' }}>{o.customer_name}</span>
                        <span style={{ color: C.lightBrown, fontSize: '0.74rem', flexShrink: 0 }}>due {fmtDue(o.due_date)}</span>
                      </div>
                      <div style={{ color: C.lightBrown, fontSize: '0.76rem', marginTop: '0.2rem' }}>
                        {items.length} item{items.length !== 1 ? 's' : ''}{preview ? ` · ${preview}${items.length > 3 ? '…' : ''}` : ''}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Weight entry modal (box / each products) ── */}
      {weightModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200 }}>
          <div style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.4)', borderRadius: 8, padding: '2rem', width: '100%', maxWidth: 340 }}>
            <div style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '1.25rem' }}>
              Enter Box Weight
            </div>
            <div style={{ color: C.cream, fontWeight: 700, fontSize: '1rem', marginBottom: '0.3rem' }}>
              {weightModal.itemName}
            </div>
            <div style={{ color: C.lightBrown, fontSize: '0.82rem', marginBottom: '1.5rem', fontFamily: 'monospace' }}>
              PLU {weightModal.plu}
            </div>
            {weightModal.labelWarn && (
              <div style={{ color: C.yellow, fontSize: '0.85rem', fontWeight: 700, marginTop: '-1rem', marginBottom: '1.25rem' }}>
                ⚠ {weightModal.labelWarn}
              </div>
            )}
            <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.65rem' }}>
              Weight (lbs)
            </div>
            <input
              ref={weightInputRef}
              type="number"
              step="0.01"
              min="0.01"
              value={weightEntry}
              onChange={e => setWeightEntry(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') submitWeightEntry() }}
              style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(166,120,90,0.4)', borderRadius: 4, padding: '0.75rem', color: C.cream, fontSize: '1.6rem', fontFamily: 'monospace', outline: 'none', marginBottom: '1.5rem', boxSizing: 'border-box' }}
              autoFocus
            />
            <div style={{ display: 'flex', gap: '0.6rem' }}>
              <button
                onClick={() => { setWeightModal(null); setWeightEntry(''); scanRef.current?.focus() }}
                style={{ flex: 1, background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', color: C.lightBrown, borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', cursor: 'pointer' }}
              >
                Cancel
              </button>
              <button
                onClick={submitWeightEntry}
                disabled={!weightEntry || parseFloat(weightEntry) <= 0}
                style={{ flex: 2, background: C.tan, color: C.dark, border: 'none', borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer' }}
              >
                ✓ Record
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Cure tag modal (seal scanned — pick what the tag is riding on) ── */}
      {/* ── A package the card never ordered ──
          The scan is already in the box; the packer holding it decides whether
          it stays. Scanning the next label closes this on its own. */}
      {offCard && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200 }}>
          <div style={{ background: C.darkBrown, border: `2px solid ${C.yellow}`, borderRadius: 8, padding: '2rem', width: '100%', maxWidth: 420 }}>
            <div style={{ color: C.yellow, fontFamily: 'Georgia, serif', fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.6rem' }}>
              ⚠ Not on this card
            </div>
            <div style={{ color: C.cream, fontWeight: 700, fontSize: '1.2rem', marginBottom: '0.4rem' }}>
              {offCard.name}
            </div>
            <div style={{ color: C.lightBrown, fontSize: '0.85rem', lineHeight: 1.5, marginBottom: '1.4rem' }}>
              This PLU packs <strong style={{ color: C.cream }}>{offCard.keys.join(', ')}</strong> and{' '}
              <strong style={{ color: C.cream }}>{customer}</strong>&apos;s cut card doesn&apos;t order it.
              Check the package against the card before it goes in the box.
              Keep it and this PLU won&apos;t ask again this session.
            </div>
            <div style={{ display: 'flex', gap: '0.6rem' }}>
              <button
                onClick={() => { const id = offCard.scanId; setOffCard(null); removeScan(id); scanRef.current?.focus() }}
                style={{ flex: 1, background: 'transparent', border: `1px solid #e05555`, color: '#e05555', borderRadius: 4, padding: '0.85rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer' }}
              >
                Take it out of the box
              </button>
              <button
                onClick={() => { offCardOkRef.current.add(offCard.plu); setOffCard(null); scanRef.current?.focus() }}
                style={{ flex: 1, background: C.tan, color: C.dark, border: 'none', borderRadius: 4, padding: '0.85rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer' }}
              >
                It&apos;s right — keep it
              </button>
            </div>
          </div>
        </div>
      )}

      {cureModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200 }}>
          <div style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.4)', borderRadius: 8, padding: '2rem', width: '100%', maxWidth: 380 }}>
            <div style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.5rem' }}>
              🏷 Cure Tag {cureModal.tagNumber}
            </div>

            {cureModal.existing ? (
              // Seal already in use — identify it. Scanning a tag back in after
              // the smokehouse is how the finished piece gets marked done.
              <>
                <div style={{ color: C.yellow, fontWeight: 700, fontSize: '0.85rem', marginBottom: '1rem' }}>
                  Already tagged — this seal is in use
                </div>
                <div style={{ color: C.cream, fontWeight: 700, fontSize: '1.15rem', marginBottom: '0.3rem' }}>
                  {cureModal.existing.product} · {cureModal.existing.customer_name}
                </div>
                <div style={{ color: C.lightBrown, fontSize: '0.85rem', marginBottom: '1.5rem' }}>
                  Tagged {cureModal.existing.session_date ?? cureModal.existing.created_at.slice(0, 10)}
                  {cureModal.existing.weight_lbs != null ? `  ·  ${Number(cureModal.existing.weight_lbs).toFixed(2)} lb` : ''}
                  {'  ·  '}{cureModal.existing.status === 'done' ? '✓ Done' : 'In cure'}
                </div>
                {cureModal.existing.customer_name.trim().toLowerCase() !== customer.trim().toLowerCase() && (
                  <div style={{ color: C.yellow, fontSize: '0.82rem', marginBottom: '0.75rem' }}>
                    This is <strong style={{ color: C.cream }}>{cureModal.existing.customer_name}</strong>&apos;s piece — you&apos;re in {customer}&apos;s session.
                  </div>
                )}
                {/* Still in cure with no weight on it — take it now rather than
                    losing the piece from the pounds going into the house. */}
                {cureModal.existing.status === 'curing' && cureModal.existing.weight_lbs == null && (
                  <div style={{ marginBottom: '1rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.45rem' }}>
                      <span style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em' }}>
                        No weight on this seal
                      </span>
                      {cureWeighSrc === 'scale' && (
                        <span style={{ fontSize: '0.68rem', color: C.green, fontWeight: 700 }}>⚖ off the label</span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      <input
                        type="text" inputMode="decimal"
                        value={cureWeight}
                        onChange={e => applyCureWeightInput(e.target.value)}
                        placeholder="scan the scale label, or key it in"
                        style={{ flex: 1, background: 'rgba(255,255,255,0.07)', border: `1px solid ${cureWeighSrc === 'scale' ? C.green : 'rgba(166,120,90,0.4)'}`, borderRadius: 4, padding: '0.55rem 0.7rem', color: C.cream, fontSize: '1.05rem', fontFamily: 'monospace', outline: 'none', boxSizing: 'border-box', minWidth: 0 }}
                      />
                      <button
                        onClick={() => saveCureWeight(cureModal.existing!)}
                        disabled={cureSaving || !(parseFloat(cureWeight) > 0)}
                        style={{ background: parseFloat(cureWeight) > 0 ? C.tan : C.medBrown, color: C.dark, border: 'none', borderRadius: 4, padding: '0.55rem 0.9rem', fontSize: '0.85rem', fontWeight: 700, cursor: parseFloat(cureWeight) > 0 && !cureSaving ? 'pointer' : 'default', opacity: cureSaving ? 0.5 : parseFloat(cureWeight) > 0 ? 1 : 0.6 }}
                      >
                        Save lb
                      </button>
                    </div>
                  </div>
                )}
                {cureModal.existing.status === 'curing' && (
                  cureModal.existing.customer_name.trim().toLowerCase() === customer.trim().toLowerCase() ? (
                    <button
                      onClick={() => markCureDone(cureModal.existing!)}
                      disabled={cureSaving}
                      style={{ width: '100%', background: C.green, color: C.dark, border: 'none', borderRadius: 4, padding: '0.85rem', fontSize: '0.95rem', fontWeight: 700, cursor: cureSaving ? 'default' : 'pointer', opacity: cureSaving ? 0.5 : 1, marginBottom: '0.6rem' }}
                    >
                      ✓ Out of cure — mark done
                    </button>
                  ) : (
                    <>
                      <button
                        onClick={() => markCureDone(cureModal.existing!, true)}
                        disabled={cureSaving}
                        style={{ width: '100%', background: C.green, color: C.dark, border: 'none', borderRadius: 4, padding: '0.85rem', fontSize: '0.95rem', fontWeight: 700, cursor: cureSaving ? 'default' : 'pointer', opacity: cureSaving ? 0.5 : 1, marginBottom: '0.6rem' }}
                      >
                        ✓ Done & open {cureModal.existing.customer_name}&apos;s session
                      </button>
                      <button
                        onClick={() => markCureDone(cureModal.existing!)}
                        disabled={cureSaving}
                        style={{ width: '100%', background: 'transparent', border: `1px solid ${C.green}55`, color: C.green, borderRadius: 4, padding: '0.7rem', fontSize: '0.88rem', fontWeight: 700, cursor: cureSaving ? 'default' : 'pointer', opacity: cureSaving ? 0.5 : 1, marginBottom: '0.6rem' }}
                      >
                        ✓ Mark done only
                      </button>
                    </>
                  )
                )}
                {cureModal.existing.status === 'done' && cureModal.existing.customer_name.trim().toLowerCase() !== customer.trim().toLowerCase() && (
                  <button
                    onClick={() => openCureOwnerSession(cureModal.existing!)}
                    disabled={cureSaving}
                    style={{ width: '100%', background: C.tan, color: C.dark, border: 'none', borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer', marginBottom: '0.6rem' }}
                  >
                    Open {cureModal.existing.customer_name}&apos;s session
                  </button>
                )}
                {(() => {
                  // Close is the primary action only when there's nothing else to do
                  // (a done tag scanned in its own session — pure lookup).
                  const solo = cureModal.existing.status === 'done'
                    && cureModal.existing.customer_name.trim().toLowerCase() === customer.trim().toLowerCase()
                  return (
                    <button
                      onClick={() => { setCureModal(null); scanRef.current?.focus() }}
                      style={{ width: '100%', background: solo ? C.tan : 'transparent', color: solo ? C.dark : C.lightBrown, border: solo ? 'none' : '1px solid rgba(166,120,90,0.3)', borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer' }}
                    >
                      Close
                    </button>
                  )
                })()}
              </>
            ) : (
              <>
                <div style={{ color: C.lightBrown, fontSize: '0.85rem', marginBottom: '1.25rem' }}>
                  Going to cure for <strong style={{ color: C.cream }}>{customer}</strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.65rem' }}>
                  <span style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em' }}>
                    Weight (lbs)
                  </span>
                  {cureWeighSrc === 'scale' && (
                    <span style={{ fontSize: '0.68rem', color: C.green, fontWeight: 700 }}>⚖ off the label</span>
                  )}
                </div>
                {/* Scan the piece's Hobart label straight into this box and the
                    pounds come off the barcode — the weight nobody was typing
                    in (Charlie, 2026-08-26). Typed entry still works. */}
                <input
                  type="text" inputMode="decimal"
                  value={cureWeight}
                  onChange={e => applyCureWeightInput(e.target.value)}
                  placeholder="scan the scale label, or key it in"
                  style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: `1px solid ${cureWeighSrc === 'scale' ? C.green : 'rgba(166,120,90,0.4)'}`, borderRadius: 4, padding: '0.6rem 0.75rem', color: C.cream, fontSize: '1.2rem', fontFamily: 'monospace', outline: 'none', marginBottom: '1.25rem', boxSizing: 'border-box' }}
                />
                <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.65rem' }}>
                  What&apos;s the tag on?
                </div>
                {/* Pick, then confirm — a one-tap save closed the modal before the
                    weight could go in (Charlie feedback, 2026-08-11).
                    The card's own products come first and alone; everything
                    else waits behind "Something else" so a fresh seal is
                    offered what this customer ordered, not the whole menu
                    (Jill, 2026-09-04). No card, or a card that cures
                    nothing, shows the full list as before. */}
                {(() => {
                  const onCard = expected?.cure ?? []
                  const narrow = onCard.length > 0 && !cureShowAll
                  const shown  = narrow ? onCard : CURE_PICKER_PRODUCTS
                  const btn = (p: string) => (
                    <button
                      key={p}
                      disabled={cureSaving}
                      onClick={() => { setCureProduct(p); setCureSource(null); setCureWarn(null) }}
                      style={{
                        background: cureProduct === p ? C.tan : 'rgba(255,255,255,0.06)',
                        border: `1px solid ${cureProduct === p ? C.tan : onCard.includes(p) && !narrow ? 'rgba(201,168,130,0.7)' : 'rgba(166,120,90,0.4)'}`,
                        color: cureProduct === p ? C.dark : C.cream,
                        borderRadius: 4, padding: '0.85rem 0.5rem', fontSize: '0.95rem', fontWeight: 700,
                        cursor: cureSaving ? 'default' : 'pointer', opacity: cureSaving ? 0.5 : 1,
                      }}
                    >
                      {p}
                    </button>
                  )
                  return (
                    <>
                      {onCard.length > 0 && (
                        <div style={{ color: C.lightBrown, fontSize: '0.7rem', marginBottom: '0.45rem' }}>
                          {narrow ? 'On the cut card' : 'Outlined = on the cut card'}
                        </div>
                      )}
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem', marginBottom: '1.25rem' }}>
                        {shown.map(btn)}
                        {narrow && (
                          <button
                            key="__more"
                            disabled={cureSaving}
                            onClick={() => setCureShowAll(true)}
                            style={{ background: 'transparent', border: '1px dashed rgba(166,120,90,0.5)', color: C.lightBrown, borderRadius: 4, padding: '0.85rem 0.5rem', fontSize: '0.85rem', fontWeight: 700, cursor: cureSaving ? 'default' : 'pointer' }}
                          >
                            Something else…
                          </button>
                        )}
                      </div>
                    </>
                  )
                })()}
                {/* Beef bacon is cut off the brisket or the plate — two products,
                    one word. Asked only where there's a choice: a session that is
                    plainly pork skips it, so belly bacon costs no extra tap. */}
                {(() => {
                  // One species on the session answers it; a mixed or unknown
                  // session keeps the question, since a missed beef bacon is the
                  // fact that never comes back.
                  const sp = expected?.species?.length === 1 ? expected.species[0] : null
                  const opts = cureProduct ? sourceCutOptions(cureProduct, sp) : []
                  if (!opts.length) return null
                  return (
                    <>
                      <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.65rem' }}>
                        Cut off the… <span style={{ textTransform: 'none', letterSpacing: 0, opacity: 0.7 }}>(optional)</span>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${opts.length}, 1fr)`, gap: '0.5rem', marginBottom: '1.25rem' }}>
                        {opts.map(o => (
                          <button
                            key={o}
                            disabled={cureSaving}
                            onClick={() => setCureSource(cureSource === o ? null : o)}
                            style={{
                              background: cureSource === o ? C.tan : 'rgba(255,255,255,0.06)',
                              border: `1px solid ${cureSource === o ? C.tan : 'rgba(166,120,90,0.4)'}`,
                              color: cureSource === o ? C.dark : C.cream,
                              borderRadius: 4, padding: '0.7rem 0.5rem', fontSize: '0.9rem', fontWeight: 700,
                              cursor: cureSaving ? 'default' : 'pointer', opacity: cureSaving ? 0.5 : 1,
                            }}
                          >
                            {o}
                          </button>
                        ))}
                      </div>
                    </>
                  )
                })()}
                {/* The server counted this piece against the sheet and it's one
                    more than ordered. Warn, never block: the person holding the
                    piece knows things the sheet doesn't — a belly split into
                    two pieces, a verbal add (Charlie, 2026-09-01). */}
                {cureWarn && (
                  <div style={{ background: 'rgba(232,136,58,0.12)', border: `1px solid ${C.yellow}`, borderRadius: 4, padding: '0.7rem 0.85rem', marginBottom: '1rem' }}>
                    <div style={{ color: C.yellow, fontWeight: 700, fontSize: '0.88rem', marginBottom: 3 }}>
                      {cureWarn.kind === 'not_ordered'
                        ? `⚠ The cut sheet doesn't order ${cureWarn.product} cured`
                        : `⚠ ${cureWarn.product} #${cureWarn.have + 1} — the sheet orders ${cureWarn.expected}`}
                    </div>
                    <div style={{ color: C.cream, fontSize: '0.8rem', lineHeight: 1.45 }}>
                      Check the piece and the card. A split piece or a verbal add is fine — tag it anyway if it&apos;s real.
                    </div>
                  </div>
                )}
                <div style={{ display: 'flex', gap: '0.6rem' }}>
                  <button
                    onClick={() => { setCureModal(null); setCureWarn(null); setCureSource(null); scanRef.current?.focus() }}
                    style={{ flex: 1, background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', color: C.lightBrown, borderRadius: 4, padding: '0.85rem', fontSize: '0.9rem', cursor: 'pointer' }}
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => cureProduct && saveCureTag(cureProduct, Boolean(cureWarn))}
                    disabled={!cureProduct || cureSaving}
                    style={{
                      flex: 2, background: cureWarn ? C.yellow : cureProduct ? C.green : C.medBrown, color: C.dark, border: 'none',
                      borderRadius: 4, padding: '0.85rem', fontSize: '0.95rem', fontWeight: 700,
                      cursor: cureProduct && !cureSaving ? 'pointer' : 'default', opacity: cureSaving ? 0.5 : cureProduct ? 1 : 0.6,
                    }}
                  >
                    {cureWarn ? `⚠ Tag ${cureProduct} anyway` : cureProduct ? `✓ Send ${cureSource ? `${cureSource} ` : ''}${cureProduct} to cure` : 'Pick a product'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── Split / chub modal ── */}
      {splitModal && (() => {
        const { scan } = splitModal
        const each     = splitCount > 0 ? Math.round((scan.weight_lbs / splitCount) * 100) / 100 : 0
        return (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200 }}>
            <div style={{ background: C.darkBrown, border: '1px solid rgba(166,120,90,0.4)', borderRadius: 8, padding: '2rem', width: '100%', maxWidth: 340 }}>

              {/* Title */}
              <div style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '1.25rem' }}>
                Split Into Packages
              </div>

              {/* Item info */}
              <div style={{ color: C.cream, fontWeight: 700, fontSize: '1rem', marginBottom: '0.3rem' }}>
                {scan.item_name || `PLU ${scan.plu_number}`}
              </div>
              <div style={{ color: C.lightBrown, fontSize: '0.85rem', marginBottom: '1.5rem', fontFamily: 'monospace' }}>
                Total case weight: {Number(scan.weight_lbs).toFixed(2)} lbs
              </div>

              {/* Count label */}
              <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.65rem' }}>
                Number of packages / chubs in case
              </div>

              {/* +/- counter */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '1.25rem' }}>
                <button
                  onClick={() => setSplitCount(n => Math.max(2, n - 1))}
                  style={{ width: 44, height: 44, borderRadius: 4, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.35)', color: C.cream, fontSize: '1.4rem', fontWeight: 700, cursor: 'pointer', lineHeight: 1 }}
                >−</button>
                <input
                  type="number" min={2}
                  value={splitCount}
                  onChange={e => setSplitCount(Math.max(2, parseInt(e.target.value) || 2))}
                  style={{ width: 72, textAlign: 'center', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(166,120,90,0.4)', borderRadius: 4, padding: '0.5rem', color: C.cream, fontSize: '1.3rem', fontFamily: 'monospace', outline: 'none' }}
                />
                <button
                  onClick={() => setSplitCount(n => n + 1)}
                  style={{ width: 44, height: 44, borderRadius: 4, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.35)', color: C.cream, fontSize: '1.4rem', fontWeight: 700, cursor: 'pointer', lineHeight: 1 }}
                >+</button>
              </div>

              {/* Live preview */}
              <div style={{ background: 'rgba(255,255,255,0.04)', borderRadius: 4, padding: '0.75rem 1rem', marginBottom: '1.5rem', fontFamily: 'monospace', fontSize: '1rem', fontWeight: 700, color: C.tan }}>
                → {splitCount} × {each.toFixed(2)} lbs each
              </div>

              {/* Buttons */}
              <div style={{ display: 'flex', gap: '0.6rem' }}>
                <button
                  onClick={() => { setSplitModal(null); setSplitCount(2); scanRef.current?.focus() }}
                  style={{ flex: 1, background: 'transparent', border: '1px solid rgba(166,120,90,0.3)', color: C.lightBrown, borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', cursor: 'pointer' }}
                >
                  Cancel
                </button>
                <button
                  onClick={() => doSplit(scan, splitCount)}
                  disabled={splitting || splitCount < 2}
                  style={{ flex: 2, background: splitting ? C.medBrown : C.tan, color: C.dark, border: 'none', borderRadius: 4, padding: '0.75rem', fontSize: '0.9rem', fontWeight: 700, cursor: 'pointer', opacity: splitting ? 0.7 : 1 }}
                >
                  {splitting ? '⟳ Splitting…' : `÷ Split into ${splitCount}`}
                </button>
              </div>

            </div>
          </div>
        )
      })()}

    </div>
  )
}
