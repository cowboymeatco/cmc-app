'use client'
// The question asked when a booking is dropped on another day, and the bar with
// Undo that follows a move (Charlie, 2026-12-26). Nothing is written until the
// desk presses Move booking, and nobody but the desk is told.
import { useEffect, useState } from 'react'
import { SPECIES_CLR, SPECIES_EMOJI } from '@/lib/cutSchedule'
import { KILL_DATE_DEFAULTS } from '@/lib/killDate'
import { addDaysISO, dateLabel, daysBetweenISO } from '@/lib/dates'
import { dayLoad } from '@/lib/harvestCalendar'
import type { HarvestAppointment } from '@/lib/types'
import { loadKillDayCaps } from './KillDateLine'

export const shortDay = (iso: string) => dateLabel(iso, { weekday: 'short', month: 'short', day: 'numeric' })
const longDay = (iso: string) => dateLabel(iso, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
export const apptName = (a: HarvestAppointment) => a.source?.trim() || a.customers?.[0]?.customer_name?.trim() || 'Booking'

export interface PendingMove { appt: HarvestAppointment; to: string }

export function MoveConfirm({ move, all, block, holiday, busy, error, onCancel, onConfirm }: {
  move:      PendingMove
  all:       HarvestAppointment[]
  /** The new day's Closed / Full mark, if it has one. */
  block:     { type: 'full' | 'closed'; note: string } | null
  holiday?:  string
  busy:      boolean
  error:     string
  onCancel:  () => void
  /** `moveUp` is only passed when the tick should change. */
  onConfirm: (moveUp?: boolean) => void
}) {
  const { appt, to } = move
  const [caps, setCaps] = useState<{ beef_head_per_kill_day: number; small_head_per_kill_day: number }>(KILL_DATE_DEFAULTS)
  const [clearTick, setClearTick] = useState(true)
  useEffect(() => { let live = true; loadKillDayCaps().then(c => { if (live) setCaps(c) }); return () => { live = false } }, [])
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onCancel() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [busy, onCancel])

  const load    = dayLoad(all, appt, to, caps)
  const shift   = daysBetweenISO(appt.harvest_date, to)
  const earlier = shift < 0
  const lead    = appt.receive_date ? daysBetweenISO(appt.receive_date, appt.harvest_date) : 1
  const askTick = !!appt.move_up && earlier
  const booked  = Object.entries(load.counts).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(', ')
  const warnings = [
    block?.type === 'full'   ? `This day is marked Full${block.note ? `: ${block.note}` : ''}.` : '',
    block?.type === 'closed' ? `This day is marked Closed${block.note ? `: ${block.note}` : ''}.` : '',
    holiday ? `USDA holiday: ${holiday}.` : '',
    load.after > load.cap ? `That is over the ${load.cap} head of ${load.capLabel} the kill floor holds in a day.` : '',
  ].filter(Boolean)

  const lbl: React.CSSProperties = { color: 'var(--light-brown)', fontSize: '0.7rem', letterSpacing: '0.1em', textTransform: 'uppercase' }
  const btn: React.CSSProperties = { border: 'none', borderRadius: 3, padding: '0.65rem 1.2rem', fontSize: '0.88rem', fontWeight: 700, cursor: busy ? 'wait' : 'pointer' }

  return (
    <div onClick={() => { if (!busy) onCancel() }} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 60, padding: '1rem' }}>
      <div role="dialog" aria-modal="true" aria-label="Move this booking?" onClick={e => e.stopPropagation()}
        style={{ background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.4)', borderRadius: 6, padding: '1.5rem', width: '100%', maxWidth: 460, maxHeight: '90vh', overflowY: 'auto' }}>
        <h2 style={{ margin: 0, color: 'var(--cream)', fontSize: '1.05rem' }}>
          Move this booking {Math.abs(shift)} day{Math.abs(shift) === 1 ? '' : 's'} {earlier ? 'earlier' : 'later'}?
        </h2>
        <div style={{ margin: '0.35rem 0 1.1rem', color: SPECIES_CLR[appt.species] ?? 'var(--tan)', fontSize: '0.92rem', fontWeight: 600 }}>
          {SPECIES_EMOJI[appt.species] ?? ''} {apptName(appt)} · {appt.head_count} {appt.species}{appt.booking_no ? ` · ${appt.booking_no}` : ''}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '0.45rem 1rem', alignItems: 'baseline', fontSize: '0.9rem' }}>
          <span style={lbl}>From</span><span style={{ color: 'var(--tan)' }}>{longDay(appt.harvest_date)}</span>
          <span style={lbl}>To</span><strong style={{ color: 'var(--cream)' }}>{longDay(to)}</strong>
          <span style={lbl}>Drop-off</span><span style={{ color: 'var(--tan)' }}>{shortDay(addDaysISO(to, -lead))}</span>
          <span style={lbl}>That day</span>
          <span style={{ color: 'var(--tan)' }}>
            {booked ? `${booked} booked now.` : 'Nothing booked yet.'} With this one, {load.after} of {load.cap} {load.capLabel}.
          </span>
        </div>

        {warnings.length > 0 && (
          <div style={{ marginTop: '1rem', padding: '0.6rem 0.8rem', background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.45)', borderRadius: 4, color: '#F59E0B', fontSize: '0.85rem', lineHeight: 1.45 }}>
            {warnings.map(w => <div key={w}>⚠ {w}</div>)}
          </div>
        )}

        {askTick && (
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '1rem', minHeight: 32, color: 'var(--cream)', fontSize: '0.86rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={clearTick} onChange={e => setClearTick(e.target.checked)} style={{ width: 18, height: 18 }} />
            Take them off the Move up list
          </label>
        )}

        <p style={{ margin: '1rem 0 0', color: 'var(--light-brown)', fontSize: '0.8rem' }}>The customer isn&rsquo;t told. Call them about the new day.</p>
        {error && <p role="alert" style={{ margin: '0.75rem 0 0', color: '#fca5a5', fontSize: '0.85rem' }}>{error}</p>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '1.25rem' }}>
          <button onClick={onCancel} disabled={busy} style={{ ...btn, background: 'transparent', color: 'var(--tan)', border: '1px solid rgba(166,120,90,0.4)' }}>Cancel</button>
          <button autoFocus onClick={() => onConfirm(askTick && clearTick ? false : undefined)} disabled={busy}
            style={{ ...btn, background: warnings.length ? '#B45309' : 'var(--med-brown)', color: 'var(--cream)' }}>
            {busy ? 'Moving…' : warnings.length ? 'Move anyway' : 'Move booking'}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface MoveNotice { text: string; bad?: boolean; undo?: () => void }

/** Stays until it is closed or the next move, so Undo is still there after a
 *  phone call. Sits under the booking form (zIndex 50) so it never covers Save. */
export function MoveBar({ notice, busy, onClose }: { notice: MoveNotice; busy: boolean; onClose: () => void }) {
  return (
    <div role="status" style={{ position: 'fixed', left: 'var(--sidebar-w, 0px)', right: 0, bottom: 16, display: 'flex', justifyContent: 'center', padding: '0 4rem', zIndex: 45, pointerEvents: 'none' }}>
      <div style={{ pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: '0.9rem', background: notice.bad ? '#4A1A12' : '#2A1408', border: `1px solid ${notice.bad ? 'rgba(239,68,68,0.6)' : 'rgba(201,168,130,0.55)'}`, borderRadius: 6, padding: '0.6rem 0.75rem 0.6rem 1rem', color: 'var(--cream)', fontSize: '0.88rem', boxShadow: '0 6px 24px rgba(0,0,0,0.5)' }}>
        <span>{notice.text}</span>
        {notice.undo && (
          <button onClick={notice.undo} disabled={busy} style={{ background: 'var(--tan)', color: '#1A0A04', border: 'none', borderRadius: 4, padding: '0.5rem 1rem', fontWeight: 700, fontSize: '0.86rem', cursor: 'pointer' }}>
            {busy ? '…' : 'Undo'}
          </button>
        )}
        <button onClick={onClose} aria-label="Close" style={{ background: 'transparent', border: 'none', color: 'var(--tan)', cursor: 'pointer', fontSize: '1rem', padding: '0.4rem 0.5rem' }}>✕</button>
      </div>
    </div>
  )
}
