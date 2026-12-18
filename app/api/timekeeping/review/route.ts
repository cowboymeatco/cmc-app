export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { requireExec } from '@/lib/execGate'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { SHIFT_COLS, ShiftRow, jsonError, photoUrls, toShift } from '@/lib/timeclockServer'

// The "Needs review" list on Timesheets: missed punches the crew entered
// themselves at the kiosk (/api/timeclock/fix). They already count; this is
// the manager's look at them (Charlie, 2026-12-18).
//
// GET  /api/timekeeping/review — every kiosk fix not yet reviewed, oldest first,
//      with the shift as it stands now and the photo taken when it was saved.
// POST /api/timekeeping/review — { id } marks one reviewed ("OK"). Fixing the
//      shift on Timesheets marks its kiosk fixes reviewed too (shifts route).

interface HistRow {
  id: string; shift_id: string; employee_id: string; shop_date: string; action: string
  before: unknown; after: unknown; note: string; at: string
}

export async function GET(req: NextRequest) {
  const gate = await requireExec(req)
  if (!gate.ok) return gate.response
  try {
    const { data, error } = await supabaseAdmin.from('tk_shift_history')
      .select('id, shift_id, employee_id, shop_date, action, before, after, note, at')
      .eq('source', 'kiosk').is('reviewed_at', null).order('at').limit(200)
    // Before the 2026-12-18 script the columns aren't there; say so rather than fail the page.
    if (error) return NextResponse.json({ items: [], needsSetup: true, message: error.message })
    const rows = (data ?? []) as HistRow[]
    const shiftIds = [...new Set(rows.map(r => r.shift_id))]
    let shifts: ShiftRow[] = []
    if (shiftIds.length) {
      const { data: s, error: sErr } = await supabaseAdmin.from('tk_shifts').select(SHIFT_COLS).in('id', shiftIds)
      if (sErr) throw new Error(sErr.message)
      shifts = (s ?? []) as ShiftRow[]
    }
    const photos = await photoUrls(shiftIds)
    const byId = new Map(shifts.map(s => [s.id, toShift(s)]))
    const items = rows.map(r => {
      const kind = r.note.startsWith('Missed clock-in') ? 'in' : r.note.startsWith('Missed clock-out') ? 'out' : 'lunch'
      return { ...r, shift: byId.get(r.shift_id) ?? null, photo: photos[`${r.shift_id}:fix-${kind}`] ?? null }
    })
    return NextResponse.json({ items, needsSetup: false })
  } catch (e) {
    return jsonError(e)
  }
}

export async function POST(req: NextRequest) {
  const gate = await requireExec(req)
  if (!gate.ok) return gate.response
  try {
    const { id, note } = await req.json().catch(() => ({})) as { id?: string; note?: string }
    if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
    const { error } = await supabaseAdmin.from('tk_shift_history')
      .update({ reviewed_at: new Date().toISOString(), review_note: (note?.trim() || 'OK as entered').slice(0, 300) })
      .eq('id', id).eq('source', 'kiosk').is('reviewed_at', null)
    if (error) return jsonError(error.message)
    return NextResponse.json({ ok: true })
  } catch (e) {
    return jsonError(e)
  }
}
