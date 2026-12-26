export const runtime = 'edge'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate, addDaysISO, mondayOfISO, dateLabel } from '@/lib/dates'
import { checkDay, resolveKillRules, type KillCalendar, type UnitBooking } from '@/lib/killWeek'

export const dynamic = 'force-dynamic'

// GET /api/availability
// Public endpoint: the next 12 weeks for the /book page, by the same weekly
// limit, open days and hand marks as the Harvest Calendar (lib/killWeek.ts).
// Does NOT expose any customer names or appointment details.

const weekLabel = (iso: string) => dateLabel(iso, { month: 'short', day: 'numeric' })

export async function GET() {
  const today = isoDate()
  const start = addDaysISO(mondayOfISO(today), 7)   // always start from next week

  const [settingsRes, apptRes, markRes] = await Promise.all([
    supabaseAdmin.from('capacity_settings').select('*').eq('id', 1).single(),
    supabaseAdmin
      .from('harvest_appointments')
      .select('harvest_date,species,head_count,status')
      .gte('harvest_date', start)
      .lt('harvest_date', addDaysISO(start, 84)),
    supabaseAdmin.from('schedule_blocked_dates').select('date,reason').gte('date', start),
  ])
  // Without these every week would look open. The page asks people to call.
  const failed = settingsRes.error ?? apptRes.error ?? markRes.error
  if (failed) return NextResponse.json({ error: 'Availability is not loading right now.' }, { status: 500 })

  const rules = resolveKillRules(settingsRes.data)
  const cal: KillCalendar = {
    today, rules,
    bookings: (apptRes.data ?? []) as UnitBooking[],
    marks:    Object.fromEntries((markRes.data ?? []).map(b => [String(b.date), String(b.reason ?? '')])),
  }
  const lamb = 1 / Math.max(rules.lambs_per_beef, rules.goats_per_beef)

  const weeks = Array.from({ length: 12 }, (_, i) => {
    const mon  = addDaysISO(start, i * 7)
    const fri  = addDaysISO(mon, 4)
    const days = Array.from({ length: 7 }, (_, d) => checkDay(addDaysISO(mon, d), lamb, cal))
    const open = days.find(d => !d.why)
    const room = open?.room ?? 0
    const status: 'open' | 'limited' | 'full' = !open ? 'full' : room < open.limit / 2 ? 'limited' : 'open'
    const head = (per: number) => Math.floor(room * per + 1e-6)
    return {
      week_start:      mon,
      week_end:        fri,
      label:           weekLabel(mon),
      label_end:       weekLabel(fri),
      status,
      available_beef:  head(1),
      available_hogs:  head(rules.hogs_per_beef),
      available_lambs: head(rules.lambs_per_beef),
      available_goats: head(rules.goats_per_beef),
    }
  })

  return NextResponse.json({
    weeks,
    equiv: {
      hogs_per_beef:  rules.hogs_per_beef,
      lambs_per_beef: rules.lambs_per_beef,
      goats_per_beef: rules.goats_per_beef,
    },
  })
}
