'use client'
// Ahead or behind (Charlie, 2026-12-26: "if we underperform then we roll back.
// If we are ahead we roll forward"). Lists only: the desk calls, then drags.
// The sums are in lib/cutPace.ts.
import { useState } from 'react'
import { SPECIES_CLR, SPECIES_EMOJI } from '@/lib/cutSchedule'
import { AHEAD_WEEKS, BEHIND_WEEKS, fullButRoom, lookAhead, rollBack, rollForward, suggestedLimit, type PaceNumbers } from '@/lib/cutPace'
import { addDaysISO } from '@/lib/dates'
import { bookedOn, contactFor } from '@/lib/harvestCalendar'
import { fmtUnits, roomInHead, type KillCalendar } from '@/lib/killWeek'
import type { HarvestAppointment } from '@/lib/types'
import { apptName, shortDay } from './MoveBooking'
import { Grip } from './badges'
import type { BookingDrag } from './useBookingDrag'

const wk = (n: number) => `${n.toFixed(1)} weeks`

export default function PaceCard({ all, cal, pace, drag, onOpenDay, onLimit }: {
  all:       HarvestAppointment[]
  cal:       KillCalendar
  pace:      PaceNumbers
  drag:      BookingDrag
  onOpenDay: (date: string) => void
  /** Saves the new weekly limit; resolves to an error message or ''. */
  onLimit:   (n: number) => Promise<string>
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  if (!(pace.pace_lbs > 0)) return null

  const weeks   = lookAhead(all, pace, cal.today)
  const back    = rollBack(all, weeks, pace, cal)
  const forward = rollForward(all, weeks, cal)
  const limit   = cal.rules.weekly_unit_limit
  const raise   = suggestedLimit(pace, limit)
  const spare   = fullButRoom(cal, addDaysISO(cal.today, 120))
  const now     = pace.waiting_lbs / pace.pace_lbs
  const clr     = back ? '#EF4444' : forward ? '#60A5FA' : '#4CAF50'
  const peak    = weeks.reduce((m, w) => w.weeks > m.weeks ? w : m, weeks[0])

  const link: React.CSSProperties = { background: 'none', border: 'none', padding: 0, color: 'var(--cream)', textDecoration: 'underline', cursor: 'pointer', font: 'inherit' }
  const row = (a: HarvestAppointment, to: string | null, note: string, strong: boolean) => {
    const phone = contactFor(a)
    return (
      <div key={a.id} style={{ display: 'flex', background: `${SPECIES_CLR[a.species] ?? '#9CA3AF'}11`, border: `1px solid ${strong ? clr : 'rgba(166,120,90,0.3)'}`, borderRadius: 4, overflow: 'hidden', opacity: drag.dragging?.id === a.id ? 0.45 : 1 }}>
        <Grip source={drag.source(a, { grip: true })} label={apptName(a)} />
        <div style={{ flex: 1, minWidth: 0, padding: '0.5rem 0.65rem', fontSize: '0.78rem', color: 'var(--tan)', lineHeight: 1.5 }}>
          <div style={{ color: 'var(--cream)', fontWeight: 700, fontSize: '0.85rem' }}>{SPECIES_EMOJI[a.species] ?? ''} {apptName(a)} · {a.head_count} {a.species}</div>
          <div>On <button onClick={() => onOpenDay(a.harvest_date)} style={link}>{shortDay(a.harvest_date)}</button> · booked {shortDay(bookedOn(a))}</div>
          <div>{to ? <>{note} <button onClick={() => onOpenDay(to)} style={link}>{shortDay(to)}</button></> : 'No open day found'}{phone ? <span style={{ color: 'var(--off-white)' }}> · 📞 {phone}</span> : null}</div>
        </div>
      </div>
    )
  }
  const grid: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '0.5rem', marginTop: '0.6rem' }
  const line: React.CSSProperties = { fontSize: '0.84rem', color: 'var(--cream)', lineHeight: 1.5, marginTop: '0.55rem' }

  return (
    <div style={{ background: 'var(--dark)', border: `1px solid ${clr}66`, borderRadius: 4, padding: '0.8rem 1rem', marginBottom: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.9rem', flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--cream)', fontWeight: 700, fontSize: '0.85rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>🔪 Cutting pace</span>
        <span style={{ color: clr, fontWeight: 700, fontSize: '0.86rem' }}>{back ? 'Behind: roll back' : forward ? 'Room to roll forward' : 'On pace'}</span>
        <span style={{ color: 'var(--tan)', fontSize: '0.8rem' }}>
          {wk(now)} of cutting waiting now ({pace.waiting_lbs.toLocaleString()} lb hanging, {pace.pace_lbs.toLocaleString()} lb cut a week).
          {' '}Highest ahead: {wk(peak.weeks)}, week of {shortDay(peak.monday)}.
        </span>
        <span style={{ marginLeft: 'auto', color: 'var(--tan)', fontSize: '0.78rem' }}>Limit {fmtUnits(limit)} units a week</span>
      </div>

      {back && (
        <>
          <div style={line}>
            The week of {shortDay(back.week.monday)} ends up at {wk(back.week.weeks)} of cutting, over {BEHIND_WEEKS} weeks.
            Move back about {fmtUnits(back.units)} units. These were booked last, and moving them is enough.
          </div>
          <div style={grid}>{back.rows.filter(r => r.needed).map(r => row(r.appt, r.to, 'Next room', true))}</div>
          {back.rows.some(r => !r.needed) && (
            <details style={{ marginTop: '0.6rem' }}>
              <summary style={{ cursor: 'pointer', color: 'var(--tan)', fontSize: '0.8rem' }}>The rest of that week, last booked first</summary>
              <div style={grid}>{back.rows.filter(r => !r.needed).map(r => row(r.appt, r.to, 'Next room', false))}</div>
            </details>
          )}
        </>
      )}

      {forward && (
        <>
          <div style={line}>
            The week of {shortDay(forward.week.monday)} ends up at {wk(forward.week.weeks)} of cutting, under {AHEAD_WEEKS} week.{' '}
            {forward.marked && <><button onClick={() => onOpenDay(forward.marked!)} style={link}>{shortDay(forward.marked)}</button> is marked Full by hand. </>}
            {forward.expand && <>It is booked to its limit, so opening <button onClick={() => onOpenDay(forward.expand!)} style={link}>{shortDay(forward.expand)}</button> would make room. </>}
            {forward.rows.length
              ? 'These asked to move up and fit an open day. First booked first.'
              : 'Nobody who asked to move up fits an open day yet.'}
          </div>
          {forward.rows.length > 0 && <div style={grid}>{forward.rows.map(r => row(r.appt, r.to, 'Fits', true))}</div>}
        </>
      )}

      {raise !== null && !back && (
        <div style={{ ...line, display: 'flex', alignItems: 'center', gap: '0.7rem', flexWrap: 'wrap' }}>
          <span>The crew cut {pace.cut_weeks.map(w => fmtUnits(w.units)).join(' and ')} units the last two full weeks, over your limit of {fmtUnits(limit)}.</span>
          <button disabled={busy} onClick={async () => {
            if (!confirm(`Raise the weekly limit from ${fmtUnits(limit)} to ${raise} units for new bookings?`)) return
            setBusy(true); setErr(await onLimit(raise)); setBusy(false)
          }} style={{ background: 'rgba(76,175,80,0.15)', color: '#6dbf6d', border: '1px solid rgba(76,175,80,0.4)', borderRadius: 3, padding: '0.35rem 0.8rem', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer' }}>
            {busy ? 'Saving…' : `Raise it to ${raise}`}
          </button>
          {err && <span role="alert" style={{ color: '#fca5a5' }}>{err}</span>}
        </div>
      )}

      {spare.length > 0 && (
        <div style={{ ...line, color: 'var(--tan)', fontSize: '0.8rem' }}>
          Marked Full by hand, with room left under the limit:{' '}
          {spare.map((s, i) => <span key={s.date}>{i > 0 && ' · '}<button onClick={() => onOpenDay(s.date)} style={link}>{shortDay(s.date)}</button> ({roomInHead(s.room, cal.rules)})</span>)}
        </div>
      )}
    </div>
  )
}
