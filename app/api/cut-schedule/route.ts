export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// GET /api/cut-schedule?date=YYYY-MM-DD
// GET /api/cut-schedule?latest=1 — the most recently saved plan, whatever date
// it was saved under. Both the planner and the crew view load latest and apply
// lib/cutSchedule's planIsLive() so a plan with day breaks laid out ahead
// survives the date rollover, but a plan past its last day is ignored.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  let date = searchParams.get('date')

  if (searchParams.get('latest')) {
    // One round trip: newest rows first, then keep only the newest plan's
    // date. A plan is at most a few dozen rows, so 500 always covers it.
    const { data, error } = await supabaseAdmin
      .from('cut_schedule_items')
      .select('*')
      .order('schedule_date', { ascending: false })
      .order('manual_rank', { ascending: true })
      .limit(500)
    if (error || !data?.length) return NextResponse.json([])
    return NextResponse.json(data.filter(r => r.schedule_date === data[0].schedule_date))
  }

  if (!date) return NextResponse.json({ error: 'date required' }, { status: 400 })

  const { data, error } = await supabaseAdmin
    .from('cut_schedule_items')
    .select('*')
    .eq('schedule_date', date)
    .order('manual_rank', { ascending: true })

  if (error) return NextResponse.json([], { status: 200 }) // table may not exist yet
  return NextResponse.json(data ?? [])
}

// POST /api/cut-schedule — upsert full ordered list for a date
export async function POST(req: NextRequest) {
  const body = await req.json()
  const { schedule_date, items } = body as {
    schedule_date: string
    items: Array<{
      kind?: 'carcass' | 'break' | 'future' | 'rack'
      appointment_id: string | null
      appointment_customer_id: string | null
      manual_rank: number
      locked: boolean
      notes: string
      break_date?: string | null
      // Only on 'future' rows (a booking not yet harvested). Kept apart from
      // appointment_id, which on a carcass row holds a harvest_log id.
      future_appointment_id?: string | null
      future_seq?: number | null
      // Only on 'rack' rows (a smokehouse rack slot, or the Done list).
      rack_group?: string | null
      rack_seq?: number | null
      rack_done?: string[] | null
    }>
  }

  if (!schedule_date || !Array.isArray(items)) {
    return NextResponse.json({ error: 'schedule_date and items required' }, { status: 400 })
  }

  // Delete existing entries for this date then re-insert (cleanest upsert for ordered lists)
  const { error: delError } = await supabaseAdmin
    .from('cut_schedule_items')
    .delete()
    .eq('schedule_date', schedule_date)

  if (delError) return NextResponse.json({ error: delError.message }, { status: 500 })

  if (items.length === 0) return NextResponse.json({ ok: true })

  const rows = items.map(item => {
    const kind = item.kind ?? 'carcass'
    const isFuture = kind === 'future'
    const isRack   = kind === 'rack'
    return {
      schedule_date,
      kind,
      appointment_id: item.appointment_id ?? null,
      appointment_customer_id: item.appointment_customer_id ?? null,
      manual_rank: item.manual_rank,
      locked: item.locked,
      notes: item.notes ?? '',
      break_date: item.break_date ?? null,
      // The table's future-shape CHECK requires both together on a future row
      // and neither on any other, so don't let a stray field through.
      future_appointment_id: isFuture ? (item.future_appointment_id ?? null) : null,
      future_seq:            isFuture ? (item.future_seq ?? null)            : null,
      // Same idea for racks: the table's rack-shape CHECK wants a group of
      // 'ham' or 'bacon' on a rack row and nothing on any other.
      rack_group: isRack ? (item.rack_group ?? null) : null,
      rack_seq:   isRack ? (item.rack_seq ?? null)   : null,
      rack_done:  isRack && Array.isArray(item.rack_done) ? item.rack_done.map(String) : null,
    }
  })

  // The stored rows go back so the planner knows which version is its own and
  // can tell later if somebody else has saved over it.
  const { data: stored, error: insError } = await supabaseAdmin
    .from('cut_schedule_items')
    .insert(rows)
    .select('*')

  if (insError) return NextResponse.json({ error: insError.message }, { status: 500 })
  return NextResponse.json({ ok: true, items: stored ?? [] })
}
