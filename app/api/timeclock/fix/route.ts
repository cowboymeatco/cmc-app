export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { dateLabel } from '@/lib/dates'
import { SHIFT_COLS, ShiftRow, jsonError, requireKiosk, shopNow, toShift } from '@/lib/timeclockServer'
import { MAX_SHIFT_HOURS, fmt12, minutesSinceClockIn, shiftTimesProblem, sinceIn, toMin } from '@/lib/timekeeping'

// POST /api/timeclock/fix — a worker enters a punch they missed, at the kiosk.
//
// Charlie, 2026-12-18 ("1a 2a 3a"): the time they enter counts right away, it
// goes on a "Needs review" list for him on Timesheets, and it covers any
// missed punch — in, out, lunch start or end. Breaks are not part of it.
//
//   { kind: 'out',   clockOut, lunchStart?, lunchEnd?, breakEnd? }
//        Close the open shift (any day — the one that blocks a clock-in when it
//        was left open). lunchEnd is needed if they're still on lunch,
//        breakEnd if they're still on a break; lunchStart + lunchEnd add a
//        lunch that was never punched.
//   { kind: 'in',    clockIn }
//        Start today's shift at a time already past. Today only: a whole day
//        that never got punched stays with a manager.
//   { kind: 'lunch', lunchStart?, lunchEnd }
//        On the open shift: the lunch end they missed, or a whole lunch.
//
// Acts only on the signed-in employee's own shift. Every time must already be
// past on the shop clock. Each fix is written to tk_shift_history with
// source 'kiosk' and reviewed_at null — that is the review list.

type Kind = 'out' | 'in' | 'lunch'
interface Body { kind?: Kind; clockIn?: string; clockOut?: string; lunchStart?: string; lunchEnd?: string; breakEnd?: string }

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const refuse = (message: string, status = 409) => NextResponse.json({ error: 'refused', message }, { status })
const okTime = (t: unknown): t is string => typeof t === 'string' && HHMM.test(t)

type Punches = Pick<ShiftRow, 'shop_date' | 'clock_in' | 'clock_out' | 'lunch_start' | 'lunch_end' | 'breaks'>
const punches = (r: Punches): Punches => ({
  shop_date: r.shop_date, clock_in: r.clock_in, clock_out: r.clock_out, lunch_start: r.lunch_start, lunch_end: r.lunch_end, breaks: r.breaks,
})

const LABEL: Record<Kind, string> = { out: 'Missed clock-out', in: 'Missed clock-in', lunch: 'Missed lunch punch' }

export async function POST(req: NextRequest) {
  const auth = await requireKiosk(req)
  if (!auth.ok) return auth.response
  try {
    const b = await req.json().catch(() => ({})) as Body
    if (!b.kind || !['out', 'in', 'lunch'].includes(b.kind)) return refuse('Unknown fix.', 400)
    for (const t of [b.clockIn, b.clockOut, b.lunchStart, b.lunchEnd, b.breakEnd]) {
      if (t != null && t !== '' && !okTime(t)) return refuse('Times must look like 07:30.', 400)
    }
    // The review list lives in the change log's new columns. Without them a fix
    // would count but never reach the manager, so don't take it.
    const { error: setupErr } = await supabaseAdmin.from('tk_shift_history').select('id, source, reviewed_at').limit(1)
    if (setupErr) return refuse('Fixing punches here isn\'t set up yet. Ask a manager to fix it.', 503)

    const emp = auth.employee
    const now = shopNow()
    const note = `${LABEL[b.kind]}, entered at the kiosk by ${emp.name}`

    const { data: openRow } = await supabaseAdmin.from('tk_shifts').select(SHIFT_COLS)
      .eq('employee_id', emp.id).is('clock_out', null).is('voided_at', null).maybeSingle()
    const open = openRow as ShiftRow | null

    // ── Missed clock-in: today, already past ──
    if (b.kind === 'in') {
      if (open) return refuse('You\'re already clocked in. Use "I forgot to clock out" if that shift is wrong.')
      if (!okTime(b.clockIn)) return refuse('Enter the time you started.', 400)
      if (toMin(b.clockIn) > toMin(now.time)) return refuse(`${fmt12(b.clockIn)} hasn't happened yet today.`)
      // Not on top of a shift they already closed today.
      const { data: todays } = await supabaseAdmin.from('tk_shifts').select('clock_in, clock_out')
        .eq('employee_id', emp.id).eq('shop_date', now.date).is('voided_at', null)
      for (const s of (todays ?? []) as { clock_in: string; clock_out: string | null }[]) {
        if (s.clock_out && toMin(b.clockIn) < toMin(s.clock_out) && toMin(s.clock_out) >= toMin(s.clock_in)) {
          return refuse(`You already have a shift today until ${fmt12(s.clock_out)}. Start after that, or ask a manager.`)
        }
      }
      const { data, error } = await supabaseAdmin.from('tk_shifts').insert({
        employee_id: emp.id, shop_date: now.date, clock_in: b.clockIn,
        edited_at: new Date().toISOString(), edit_note: note,
      }).select(SHIFT_COLS).single()
      if (error) return refuse(error.code === '23505' ? 'You\'re already clocked in.' : error.message)
      const saved = data as ShiftRow
      const { error: hErr } = await supabaseAdmin.from('tk_shift_history').insert({
        shift_id: saved.id, employee_id: emp.id, shop_date: saved.shop_date, action: 'add', before: null, after: punches(saved), note, source: 'kiosk',
      })
      if (hErr) {
        // Brand-new row with no photos yet: take it back rather than leave a fix nobody gets flagged on.
        await supabaseAdmin.from('tk_shifts').delete().eq('id', saved.id)
        return refuse(`Couldn't save that: ${hErr.message}`, 500)
      }
      return NextResponse.json({ shift: toShift(saved), punch: 'fix-in', now })
    }

    // ── Out and lunch fix the open shift ──
    if (!open) return refuse('You\'re not clocked in. Use "I forgot to clock in" instead.')
    const s = toShift(open)
    const elapsed = minutesSinceClockIn(s, now.date, now.time)
    /** Minutes from clock-in to `t`, or null when `t` is still to come. */
    const past = (t: string): number | null => { const m = sinceIn(s.clockIn, t); return m <= elapsed ? m : null }
    const day = dateLabel(s.date, { weekday: 'long', month: 'numeric', day: 'numeric' })

    let after: Punches = punches(open)
    if (b.kind === 'out') {
      if (!okTime(b.clockOut)) return refuse('Enter the time you left.', 400)
      const outMin = past(b.clockOut)
      if (outMin == null) return refuse(`${fmt12(b.clockOut)} after your ${fmt12(s.clockIn)} clock-in hasn't happened yet.`)
      if (outMin > MAX_SHIFT_HOURS * 60) return refuse(`That makes a shift of more than ${MAX_SHIFT_HOURS} hours from ${fmt12(s.clockIn)} on ${day}. Ask a manager to fix it.`)
      let lunchStart = s.lunchStart, lunchEnd = s.lunchEnd
      if (lunchStart && !lunchEnd) {
        if (!okTime(b.lunchEnd)) return refuse('You were still on lunch. Enter when you came back from lunch.', 400)
        lunchEnd = b.lunchEnd
      } else if (!lunchStart && (b.lunchStart || b.lunchEnd)) {
        if (!okTime(b.lunchStart) || !okTime(b.lunchEnd)) return refuse('A lunch needs both a start and an end.', 400)
        lunchStart = b.lunchStart; lunchEnd = b.lunchEnd
      }
      const openBreak = s.breaks.findIndex(x => !x.end)
      let breaks = s.breaks
      if (openBreak >= 0) {
        if (!okTime(b.breakEnd)) return refuse('You were still on a break. Enter when you came back from it.', 400)
        breaks = s.breaks.map((x, i) => i === openBreak ? { ...x, end: b.breakEnd! } : x)
      }
      after = { ...after, clock_out: b.clockOut, lunch_start: lunchStart, lunch_end: lunchEnd, breaks }
    } else {
      if (s.lunchStart && s.lunchEnd) return refuse('You already have a lunch on this shift. Ask a manager to change it.')
      if (!okTime(b.lunchEnd)) return refuse('Enter when you came back from lunch.', 400)
      let lunchStart = s.lunchStart
      if (!lunchStart) {
        if (!okTime(b.lunchStart)) return refuse('Enter when your lunch started.', 400)
        if (s.breaks.some(x => !x.end)) return refuse('End your break first.')
        lunchStart = b.lunchStart
      }
      if (past(lunchStart) == null || past(b.lunchEnd) == null) return refuse('Both lunch times have to be ones that already happened.')
      after = { ...after, lunch_start: lunchStart, lunch_end: b.lunchEnd }
    }

    const problem = shiftTimesProblem({
      clockIn: after.clock_in, clockOut: after.clock_out, lunchStart: after.lunch_start, lunchEnd: after.lunch_end, breaks: after.breaks,
    })
    if (problem) return refuse(problem)

    // Change log first, so a fix that counts is always one the manager sees.
    const { data: hist, error: hErr } = await supabaseAdmin.from('tk_shift_history').insert({
      shift_id: open.id, employee_id: emp.id, shop_date: open.shop_date, action: 'edit', before: punches(open), after, note, source: 'kiosk',
    }).select('id').single()
    if (hErr) return refuse(`Couldn't save that: ${hErr.message}`, 500)
    const { data, error } = await supabaseAdmin.from('tk_shifts').update({
      clock_out: after.clock_out, lunch_start: after.lunch_start, lunch_end: after.lunch_end, breaks: after.breaks,
      edited_at: new Date().toISOString(), edit_note: note, updated_at: new Date().toISOString(),
    }).eq('id', open.id).is('clock_out', null).select(SHIFT_COLS).maybeSingle()
    if (error || !data) {
      await supabaseAdmin.from('tk_shift_history').delete().eq('id', (hist as { id: string }).id)
      return refuse(error?.message ?? 'That shift just changed. Sign in again and check it.', error ? 500 : 409)
    }
    return NextResponse.json({ shift: toShift(data as ShiftRow), punch: b.kind === 'out' ? 'fix-out' : 'fix-lunch', now })
  } catch (e) {
    return jsonError(e)
  }
}
