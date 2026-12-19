// Server-side loader for the projected kill date model (lib/killDate.ts).
// Read-only: gathers settings, what is hanging, what is booked, and the
// measured crew / value-add pace, then runs the projection. Writing the result
// back to harvest_appointments is a separate step (storeProjection), used by
// the nightly cron so date moves can be tracked later (phase 2: producer view).
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate, addDaysISO } from '@/lib/dates'
import { OWN_PRODUCER } from '@/lib/ownership'
import {
  projectKillDates, resolveSettings,
  type BookingIn, type Measured, type Projection, type RailCarcass,
} from '@/lib/killDate'

// Smoked and cured items, by the names they carry on box scans. Same list the
// Dec 18 measurement used (about 480 lb a week Oct 26 to Dec 18).
const VA_PATTERNS = ['jerky', 'stick', 'bacon', 'ham', 'summer', 'salami', 'brat', 'hot dog', 'smk', 'smoked', 'snack']
const CLOSED_STATUSES = ['Complete', 'NoShow', 'Declined', 'Cancelled']

/** Read every row of a query past Supabase's 1,000-row page. */
async function all<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; from < 50_000; from += 1000) {
    const { data, error } = await build(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return out
}

interface ApptRow {
  id: string; harvest_date: string; species: string; head_count: number | null
  kill_only: boolean | null; rush: boolean | null; source: string | null
  created_at: string; status: string | null
  customers: { customer_name?: string | null; linked_cutting_instruction_id?: string | null }[] | null
}

export async function loadAndProject(today: string = isoDate()): Promise<Projection> {
  const from28 = addDaysISO(today, -28)
  const yesterday = addDaysISO(today, -1)

  const [settingsRes, railRows, apptRows, boxRows, vaRows, jobRows, hcwRows, blockedRows] = await Promise.all([
    supabaseAdmin.from('capacity_settings').select('*').eq('id', 1).maybeSingle(),
    all<{ species: string; harvest_date: string; hot_carcass_weight_lbs: number | null; appointment_id: string | null; producer: string | null }>(
      (f, t) => supabaseAdmin.from('harvest_log')
        .select('species, harvest_date, hot_carcass_weight_lbs, appointment_id, producer')
        .eq('status', 'chilling').range(f, t)),
    all<ApptRow>((f, t) => supabaseAdmin.from('harvest_appointments')
      .select('id, harvest_date, species, head_count, kill_only, rush, source, created_at, status, customers')
      .gte('harvest_date', today).range(f, t)),
    all<{ total_weight_lbs: number | null }>((f, t) => supabaseAdmin.from('boxes')
      .select('total_weight_lbs').gte('pack_date', from28).lte('pack_date', yesterday).range(f, t)),
    all<{ weight_lbs: number | null }>((f, t) => supabaseAdmin.from('box_scans')
      .select('weight_lbs')
      .gte('created_at', `${from28}T07:00:00Z`).lt('created_at', `${today}T07:00:00Z`)
      .or(VA_PATTERNS.map(p => `item_name.ilike.%${p}%`).join(','))
      .range(f, t)),
    supabaseAdmin.from('value_add_jobs').select('weight_in_lbs').in('status', ['pending', 'in_progress']),
    all<{ species: string; hot_carcass_weight_lbs: number | null }>((f, t) => supabaseAdmin.from('harvest_log')
      .select('species, hot_carcass_weight_lbs').gte('harvest_date', addDaysISO(today, -120))
      .not('hot_carcass_weight_lbs', 'is', null).range(f, t)),
    supabaseAdmin.from('schedule_blocked_dates').select('date, reason').gte('date', today),
  ])

  const settings = resolveSettings(settingsRes.data as Record<string, unknown> | null)

  // Measured pace.
  const packedLb = boxRows.reduce((n, b) => n + (Number(b.total_weight_lbs) || 0), 0)
  const vaLb     = vaRows.reduce((n, r) => n + (Number(r.weight_lbs) || 0), 0)
  const hcwBySp  = new Map<string, { n: number; sum: number }>()
  for (const h of hcwRows) {
    const v = Number(h.hot_carcass_weight_lbs)
    if (!(v > 0)) continue
    const e = hcwBySp.get(h.species) ?? { n: 0, sum: 0 }
    e.n++; e.sum += v
    hcwBySp.set(h.species, e)
  }
  const measured: Measured = {
    cut_hcw_lbs_per_week: Math.round(packedLb / 4 / (settings.packed_to_hcw || 0.54)),
    va_pack_lbs_per_week: Math.round(vaLb / 4),
    va_backlog_lbs:       Math.round((jobRows.data ?? []).reduce((n, j) => n + (Number(j.weight_in_lbs) || 0), 0)),
    avg_hcw: Object.fromEntries([...hcwBySp].map(([sp, e]) => [sp, Math.round(e.sum / e.n)])),
  }

  // What is hanging. Kill-only carcasses hold rail but are nobody's cut job.
  const railApptIds = Array.from(new Set(railRows.map(r => r.appointment_id).filter(Boolean))) as string[]
  const koIds = new Set<string>()
  for (let i = 0; i < railApptIds.length; i += 100) {
    const { data } = await supabaseAdmin.from('harvest_appointments')
      .select('id').in('id', railApptIds.slice(i, i + 100)).eq('kill_only', true)
    for (const a of data ?? []) koIds.add(a.id as string)
  }
  const rail: RailCarcass[] = railRows.map(r => ({
    species: r.species, harvest_date: r.harvest_date,
    hcw: r.hot_carcass_weight_lbs, kill_only: !!(r.appointment_id && koIds.has(r.appointment_id)),
    own: OWN_PRODUCER.test(r.producer ?? ''),
  }))

  // What is booked and not killed yet.
  const open = apptRows.filter(a => !CLOSED_STATUSES.includes(a.status ?? ''))
  const ids  = open.map(a => a.id)
  const killed = new Set<string>()
  const cardsByAppt = new Map<string, number>()
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100)
    const [logs, cards] = await Promise.all([
      supabaseAdmin.from('harvest_log').select('appointment_id').in('appointment_id', chunk),
      supabaseAdmin.from('cutting_instructions').select('appointment_id').in('appointment_id', chunk),
    ])
    for (const l of logs.data ?? []) killed.add(l.appointment_id as string)
    for (const c of cards.data ?? []) {
      const k = c.appointment_id as string
      cardsByAppt.set(k, (cardsByAppt.get(k) ?? 0) + 1)
    }
  }

  const bookings: BookingIn[] = open.filter(a => !killed.has(a.id)).map(a => {
    const rows  = Array.isArray(a.customers) ? a.customers : []
    const named = rows.filter(c => (c.customer_name ?? '').trim() && (c.customer_name ?? '').trim().toLowerCase() !== 'unknown')
    // Card in = every share named on the booking has its card (cutting waits on
    // the last one), or at least as many cards as shares.
    const linkedAll = named.length > 0 && named.every(c => !!c.linked_cutting_instruction_id)
    const cards = cardsByAppt.get(a.id) ?? 0
    const card_in = !!a.kill_only || linkedAll || (cards > 0 && cards >= Math.max(1, rows.length))
    return {
      id: a.id, label: a.source ?? '', requested: a.harvest_date, species: a.species,
      head: Math.max(1, Number(a.head_count) || 1),
      kill_only: !!a.kill_only, own: OWN_PRODUCER.test(a.source ?? ''),
      card_in, rush: !!a.rush, created_at: a.created_at ?? '',
    }
  })

  return projectKillDates({
    today, settings, measured, rail, bookings,
    // "FULL|..." days only stop new bookings; the projection does its own
    // capacity math. Plain closed days (holidays, plant closed) stop a kill.
    blocked: new Set((blockedRows.data ?? [])
      .filter(b => !String(b.reason ?? '').startsWith('FULL'))
      .map(b => String(b.date))),
  })
}

/** Write the projection onto harvest_appointments. Needs the columns from
 *  scripts/2026-12-18_kill_date.sql; returns an error message, not a throw, when
 *  they are missing so the cron can say so plainly. */
export async function storeProjection(p: Projection): Promise<{ updated: number; error?: string }> {
  const at = new Date().toISOString()
  let updated = 0
  for (const b of p.bookings) {
    const { error } = await supabaseAdmin.from('harvest_appointments').update({
      projected_kill_date: b.projected,
      projected_cut_date:  b.cut_date,
      projected_held_by:   b.held_by,
      projected_card_in:   b.card_in,
      projected_at:        at,
    }).eq('id', b.id)
    if (error) return { updated, error: error.message }
    updated++
  }
  return { updated }
}
