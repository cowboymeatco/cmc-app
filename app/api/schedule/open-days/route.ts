import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate } from '@/lib/dates'
import { HOLIDAYS } from '@/lib/holidays'
import { resolveKillRules } from '@/lib/killWeek'

export const dynamic = 'force-dynamic'

// POST /api/schedule/open-days  { date, units }   open a day that isn't a
//   regular kill day. `units` is what it adds to that week's limit (0 is fine).
//   A Full or Closed mark on that day comes off, since opening it says so.
// POST /api/schedule/open-days  { date, units: null }   close it again.
//   Bookings already on the day stay where they are.
// (Charlie, 2026-12-26: "Still on Thursday for harvest but expand into Friday
// if we need to.")
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })

export async function POST(req: NextRequest) {
  const body  = await req.json().catch(() => ({})) as Record<string, unknown>
  const date  = String(body.date ?? '')
  const close = body.units === null
  const units = Number(body.units)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad('date must be YYYY-MM-DD')
  if (!close && !(units >= 0 && units <= 40)) return bad('Units must be a number from 0 to 40.')
  if (!close && date <= isoDate()) return bad('That day has already passed.')
  if (!close && HOLIDAYS[date]) return bad(`That is a USDA holiday: ${HOLIDAYS[date]}.`)

  const { data: row, error } = await supabaseAdmin.from('capacity_settings').select('open_kill_days').eq('id', 1).single()
  if (error) return bad(error.message, 500)
  const open = resolveKillRules(row).open_kill_days
  if (close) delete open[date]
  else open[date] = units
  // Days gone by are no use to anyone.
  for (const d of Object.keys(open)) if (d < isoDate().slice(0, 7)) delete open[d]

  const saved = await supabaseAdmin.from('capacity_settings')
    .update({ open_kill_days: open, updated_at: new Date().toISOString() }).eq('id', 1).select('open_kill_days').single()
  if (saved.error) return bad(saved.error.message, 500)
  if (!close) {
    const mark = await supabaseAdmin.from('schedule_blocked_dates').delete().eq('date', date)
    if (mark.error) return bad(`The day is open, but its Full or Closed mark did not come off: ${mark.error.message}`, 500)
  }
  return NextResponse.json(saved.data)
}
