export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { dateLabel } from '@/lib/dates'
import { SHIFT_COLS, jsonError, requireKiosk, shopNow, toShift } from '@/lib/timeclockServer'
import { MAX_SHIFT_HOURS, minutesSinceClockIn, neverClosed } from '@/lib/timekeeping'

// POST /api/timeclock/punch — { action }. Acts only on the signed-in
// employee's own shift, and the time is the server's shop clock, not the
// iPad's. Returns the updated shift and the punch name the photo is filed under.

type Action = 'in' | 'out' | 'break-start' | 'break-end' | 'lunch-start' | 'lunch-end'
const ACTIONS: Action[] = ['in', 'out', 'break-start', 'break-end', 'lunch-start', 'lunch-end']

const refuse = (message: string, status = 409) => NextResponse.json({ error: 'refused', message }, { status })

export async function POST(req: NextRequest) {
  const auth = await requireKiosk(req)
  if (!auth.ok) return auth.response
  try {
    const { action } = await req.json().catch(() => ({})) as { action?: Action }
    if (!action || !ACTIONS.includes(action)) return refuse('Unknown punch.', 400)
    const emp = auth.employee
    const now = shopNow()

    const { data: openRow } = await supabaseAdmin.from('tk_shifts').select(SHIFT_COLS)
      .eq('employee_id', emp.id).is('clock_out', null).is('voided_at', null).maybeSingle()
    const open = openRow ? toShift(openRow) : null
    // Last night's shift can still be closed this morning — night sanitation
    // clocks in at 22:00 and out at 06:30 — as long as it's inside 24 hours of
    // the clock-in; it counts on the day it started. Anything older was never
    // closed: the worker enters when they left ("I forgot to clock out",
    // /api/timeclock/fix), which flags it for a manager, then clocks in.
    if (open && neverClosed(open, now.date, now.time)) {
      return NextResponse.json({ error: 'refused', code: 'never_closed', message: `You're still clocked in from ${dateLabel(open.date, { weekday: 'long', month: 'numeric', day: 'numeric' })}. Tap "I forgot to clock out" and enter when you left, then clock in.` }, { status: 409 })
    }
    const onLunch = !!open?.lunchStart && !open.lunchEnd
    const breakIdx = open ? open.breaks.findIndex(b => !b.end) : -1
    const onBreak = breakIdx >= 0

    if (action === 'in') {
      if (open) return refuse(`You're already clocked in (since ${open.clockIn}).`)
      const { data, error } = await supabaseAdmin.from('tk_shifts')
        .insert({ employee_id: emp.id, shop_date: now.date, clock_in: now.time }).select(SHIFT_COLS).single()
      if (error) return refuse(error.code === '23505' ? 'You\'re already clocked in.' : error.message)
      return NextResponse.json({ shift: toShift(data), punch: 'in', now })
    }

    if (!open) return refuse('You\'re not clocked in.')
    let patch: Record<string, unknown>
    let punch: string
    switch (action) {
      case 'out': {
        if (onLunch) return refuse('End your lunch first.')
        if (onBreak) return refuse('End your break first.')
        // A clock-out missed one day and punched the next morning would save as
        // a ~23-hour shift. Past this, ask them when they really left instead.
        const mins = minutesSinceClockIn(open, now.date, now.time)
        if (mins > MAX_SHIFT_HOURS * 60) {
          return NextResponse.json({ error: 'refused', code: 'long_shift', message: `Clocking out now makes a ${Math.floor(mins / 60)}-hour shift. Did you forget to clock out? Tap "I forgot to clock out" and enter when you left.` }, { status: 409 })
        }
        patch = { clock_out: now.time }; punch = 'out'; break
      }
      case 'break-start':
        if (onLunch || onBreak) return refuse('You\'re already off the floor.')
        patch = { breaks: [...open.breaks, { start: now.time, end: null }] }; punch = `break-out-${open.breaks.length}`; break
      case 'break-end':
        if (!onBreak) return refuse('You\'re not on a break.')
        patch = { breaks: open.breaks.map((b, i) => i === breakIdx ? { ...b, end: now.time } : b) }; punch = `break-in-${breakIdx}`; break
      case 'lunch-start':
        if (open.lunchStart) return refuse('You\'ve already taken lunch today.')
        if (onBreak) return refuse('End your break first.')
        patch = { lunch_start: now.time }; punch = 'lunch-out'; break
      case 'lunch-end':
        if (!onLunch) return refuse('You\'re not at lunch.')
        patch = { lunch_end: now.time }; punch = 'lunch-in'; break
    }
    const { data, error } = await supabaseAdmin.from('tk_shifts')
      .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', open.id).select(SHIFT_COLS).single()
    if (error) return refuse(error.message, 500)
    return NextResponse.json({ shift: toShift(data), punch, now })
  } catch (e) {
    return jsonError(e)
  }
}
