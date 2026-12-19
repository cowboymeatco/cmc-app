import { NextRequest, NextResponse } from 'next/server'
import { loadAndProject, storeProjection } from '@/lib/killDateLoad'

// Nightly (vercel.json): work out every booking's projected kill date and save
// it on harvest_appointments (projected_kill_date, projected_held_by, ...), so
// a later phase can tell when a date moved. The staff pages work the dates out
// live and do not depend on this run. Guarded by CRON_SECRET, fails CLOSED.
// Needs scripts/2026-12-18_kill_date.sql applied first; until then it reports
// the missing columns and writes nothing.

export const maxDuration = 60

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret) return NextResponse.json({ error: 'CRON_SECRET is not configured — refusing to run' }, { status: 503 })
  if (req.headers.get('authorization') !== `Bearer ${secret}`) return new NextResponse('Unauthorized', { status: 401 })

  try {
    const p = await loadAndProject()
    const stored = await storeProjection(p)
    return NextResponse.json({ ok: !stored.error, bookings: p.bookings.length, ...stored })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
