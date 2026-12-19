import { NextResponse } from 'next/server'
import { loadAndProject } from '@/lib/killDateLoad'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// GET /api/kill-dates
// Projected kill date for every open booking, worked out live from what is
// hanging, what is booked, and the measured crew and value-add pace
// (lib/killDate.ts). Read-only: nothing is written here. Staff view only for
// now; the producer view is a later phase (kill-date/plan.md).
export async function GET() {
  try {
    const p = await loadAndProject()
    return NextResponse.json(p)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
