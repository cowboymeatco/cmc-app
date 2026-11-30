import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { OWN_PRODUCER } from '@/lib/ownership'
import { addDaysISO, dayOfWeekISO, isoDate } from '@/lib/dates'

// The USDA Choice cutout on each day we harvested our own beef.
//
// Charlie, 2026-11-29/30: beef cost should follow the "Choice cutout", and
// "Only set the cost if I bought carcasses that day" … "Follow that day". So a
// beef_choice_days row is written only for a day harvest_log shows our own
// beef killed, and it holds that day's cutout. lib/sourcing.ts averages the
// last 30 days' rows, weighted by hanging lb, less the Choice discount.
//
// Source: USDA AMS Market News, report 2453 (National Daily Boxed Beef
// Cutout, afternoon), section "Current Cutout Values", field
// choice_600_900_current in $/cwt. It is out by mid-afternoon Central on
// trading days. A weekday harvest waits for its own day's report (two days at
// most, for a holiday); a weekend harvest takes Friday's.
//
// Called by /api/cron/beef-choice each evening and by the demand page's Fetch
// button. Writes beef_choice_days only.

const REPORT = 'https://mpr.datamart.ams.usda.gov/services/v1.1/reports/2453/Current%20Cutout%20Values'
/** How far back a missed harvest day is still filled in. */
const LOOKBACK_DAYS = 14

/** 11/27/2026 → 2026-11-27 (and an ISO date passes through). */
function usdaDate(v: unknown): string | null {
  const s = String(v ?? '').trim()
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}
const mdy = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`

/**
 * Every { report_date, choice } row in a Datamart answer. The service has
 * answered both as a list of report sections and as one object with
 * results[], so this walks whatever comes back rather than trusting a shape.
 */
export function parseCutout(body: unknown): Map<string, number> {
  const out = new Map<string, number>()
  const walk = (v: unknown, depth: number) => {
    if (depth > 4 || v == null) return
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return }
    if (typeof v !== 'object') return
    const o = v as Record<string, unknown>
    if ('choice_600_900_current' in o) {
      const d = usdaDate(o.report_date)
      const c = Number(String(o.choice_600_900_current ?? '').replace(/[$,\s]/g, ''))
      if (d && Number.isFinite(c) && c > 50 && c < 2000) out.set(d, c)
      return
    }
    for (const k of ['results', 'data', 'reportSections', 'sections']) if (k in o) walk(o[k], depth + 1)
  }
  walk(body, 0)
  return out
}

/** Choice cutout by report date, from `from` to `to`. Falls back to the current report if the dated ask fails. */
async function fetchCutout(from: string, to: string): Promise<Map<string, number>> {
  const get = async (url: string) => {
    const r = await fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' })
    if (!r.ok) throw new Error(`USDA report 2453 answered ${r.status}`)
    return parseCutout(await r.json())
  }
  let rows = new Map<string, number>()
  let err: unknown = null
  try { rows = await get(`${REPORT}?q=${encodeURIComponent(`report_date=${mdy(from)}:${mdy(to)}`)}`) } catch (e) { err = e }
  if (!rows.size) {
    try { rows = await get(REPORT) } catch (e) { if (!err) err = e }
  }
  if (!rows.size && err) throw err
  return rows
}

/** The report a harvest day takes, or null while it should still wait for its own day's. */
export function reportFor(harvest: string, today: string, reports: Map<string, number>): { report_date: string; choice_cwt: number } | null {
  const own = reports.get(harvest)
  if (own != null) return { report_date: harvest, choice_cwt: own }
  const dow = dayOfWeekISO(harvest) // 0 Sunday … 6 Saturday
  const weekend = dow === 0 || dow === 6
  // A weekday without its own report yet waits, unless two days have gone by (a holiday).
  if (!weekend && today <= addDaysISO(harvest, 2)) return null
  for (let back = 1; back <= 4; back++) {
    const d = addDaysISO(harvest, -back)
    const c = reports.get(d)
    if (c != null) return { report_date: d, choice_cwt: c }
  }
  return null
}

export interface FillResult {
  filled: { harvest_date: string; report_date: string; choice_cwt: number }[]
  /** Our own beef harvest days still without a cutout, and why. */
  waiting: { harvest_date: string; reason: string }[]
}

export async function fillBeefChoiceDays(today = isoDate()): Promise<FillResult> {
  const since = addDaysISO(today, -LOOKBACK_DAYS)
  const { data: kills, error } = await supabaseAdmin.from('harvest_log')
    .select('harvest_date, species, producer').gte('harvest_date', since).lte('harvest_date', today)
  if (error) throw new Error(error.message)
  const dates: string[] = [...new Set<string>((kills ?? [])
    .filter(k => /^\s*beef\s*$/i.test(String(k.species ?? '')) && OWN_PRODUCER.test(String(k.producer ?? '')))
    .map(k => String(k.harvest_date).slice(0, 10)))].sort()
  if (!dates.length) return { filled: [], waiting: [] }

  const { data: have, error: e2 } = await supabaseAdmin.from('beef_choice_days').select('harvest_date').in('harvest_date', dates)
  if (e2) throw new Error(e2.message)
  const done = new Set<string>((have ?? []).map(h => String(h.harvest_date).slice(0, 10)))
  const missing = dates.filter(d => !done.has(d))
  if (!missing.length) return { filled: [], waiting: [] }

  const reports = await fetchCutout(addDaysISO(missing[0], -4), today)
  const filled: FillResult['filled'] = []
  const waiting: FillResult['waiting'] = []
  for (const d of missing) {
    const r = reportFor(d, today, reports)
    if (r) filled.push({ harvest_date: d, ...r })
    else waiting.push({ harvest_date: d, reason: reports.size ? `No USDA report for ${d} yet` : 'USDA returned no cutout' })
  }
  if (filled.length) {
    const { error: e3 } = await supabaseAdmin.from('beef_choice_days')
      .upsert(filled.map(f => ({ ...f, fetched_at: new Date().toISOString() })), { onConflict: 'harvest_date' })
    if (e3) throw new Error(e3.message)
  }
  return { filled, waiting }
}
