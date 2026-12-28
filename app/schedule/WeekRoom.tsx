'use client'
// How full the picked day's week is, and opening an extra kill day (Charlie,
// 2026-12-26: 15 units a week, Thursday first, "expand into Friday if we need
// to"). Rules: lib/killWeek.ts.
import { useState } from 'react'
import { mondayOfISO } from '@/lib/dates'
import { HOLIDAYS } from '@/lib/holidays'
import { checkDay, fmtUnits, isKillDay, roomInHead, type KillCalendar } from '@/lib/killWeek'
import { shortDay } from './MoveBooking'

export default function WeekRoom({ date, cal, cutDays, onChanged }: {
  date:      string
  cal:       KillCalendar
  /** Cutting days a week: one day's worth is the suggested size of an extra day. */
  cutDays:   number
  onChanged: () => void
}) {
  const { rules } = cal
  const [units, setUnits] = useState(String(Math.round(rules.weekly_unit_limit / Math.max(1, cutDays))))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  if (date <= cal.today) return null

  const day    = checkDay(date, 0, cal)
  const room   = roomInHead(day.room, rules)
  const opened = rules.open_kill_days[date]
  const kill   = isKillDay(date, rules)
  const marked = day.why === 'marked full' || day.why === 'marked closed'

  async function set(value: number | null) {
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/schedule/open-days', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date, units: value }) })
      const d = await res.json().catch(() => ({}))
      if (res.ok) onChanged()
      else setErr(d?.error ?? `That did not save (HTTP ${res.status}).`)
    } catch { setErr('No connection, so nothing was changed. Try again.') }
    setBusy(false)
  }

  const btn: React.CSSProperties = { background: 'rgba(76,175,80,0.15)', color: '#6dbf6d', border: '1px solid rgba(76,175,80,0.4)', borderRadius: 3, padding: '0.35rem 0.7rem', fontSize: '0.78rem', fontWeight: 600, cursor: busy ? 'wait' : 'pointer' }
  return (
    <div style={{ fontSize: '0.78rem', color: 'var(--tan)', lineHeight: 1.5, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(166,120,90,0.2)', borderRadius: 3, padding: '0.45rem 0.6rem', margin: '0.35rem 0 0.5rem' }}>
      <div>
        Week of {shortDay(mondayOfISO(date))}: <b style={{ color: 'var(--cream)' }}>{fmtUnits(day.booked)} of {fmtUnits(day.limit)} units</b>.{' '}
        {room ? <>Room for {room}.</> : 'No room left.'}
      </div>
      {marked && kill && room && (
        <div style={{ color: '#D97706' }}>You marked this day {day.why === 'marked full' ? 'Full' : 'Closed'}, so it stays that way. Mark Available lets the limit decide.</div>
      )}
      {opened !== undefined && (
        <div style={{ marginTop: '0.35rem' }}>
          You opened this day. It adds {fmtUnits(opened)} unit{opened === 1 ? '' : 's'} to the week.{' '}
          <button onClick={() => set(null)} disabled={busy} style={{ ...btn, background: 'transparent', color: 'var(--tan)', borderColor: 'rgba(166,120,90,0.4)' }}>{busy ? '…' : 'Close it again'}</button>
        </div>
      )}
      {!kill && !HOLIDAYS[date] && (
        <div style={{ marginTop: '0.35rem' }}>
          Not open for kills.
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.3rem' }}>
            <button onClick={() => set(Number(units) || 0)} disabled={busy} style={btn}>{busy ? '…' : 'Open this day'}</button>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
              for <input type="number" min={0} max={40} step={1} value={units} onChange={e => setUnits(e.target.value)} aria-label="Extra units for this day"
                style={{ width: 52, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.35)', borderRadius: 3, padding: '0.25rem 0.35rem', color: 'var(--cream)', fontSize: '0.78rem' }} /> more units
            </label>
          </div>
        </div>
      )}
      {err && <div role="alert" style={{ color: '#fca5a5', marginTop: '0.3rem' }}>{err}</div>}
    </div>
  )
}
