'use client'
// Everyone who asked for an earlier day, earliest booking first, so the desk
// knows who to call when a spot opens (Charlie, 2026-12-26). Each one can be
// dragged from here straight onto the open day.
import { SPECIES_CLR, SPECIES_EMOJI } from '@/lib/cutSchedule'
import { bookedOn, contactFor } from '@/lib/harvestCalendar'
import type { HarvestAppointment } from '@/lib/types'
import type { BookingDrag } from './useBookingDrag'
import { apptName, shortDay } from './MoveBooking'
import { Grip, MOVE_UP_CLR } from './badges'

export default function MoveUpList({ list, fits, drag, onOpenDay }: {
  list:      HarvestAppointment[]
  /** Booking id -> earliest open day it could move up to, or null. */
  fits:      Record<string, string | null>
  drag:      BookingDrag
  onOpenDay: (date: string) => void
}) {
  return (
    <div style={{ background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.2)', borderRadius: 4, overflow: 'hidden' }}>
      <div style={{ padding: '0.8rem 1.1rem', borderBottom: '1px solid rgba(166,120,90,0.15)' }}>
        <div style={{ fontFamily: 'Georgia, serif', fontSize: '0.9rem', fontWeight: 700, color: 'var(--cream)' }}>
          <span style={{ color: MOVE_UP_CLR }}>⏫</span> Move up list{list.length > 0 ? ` (${list.length})` : ''}
        </div>
        <div style={{ fontSize: '0.72rem', color: 'var(--light-brown)', marginTop: '0.2rem' }}>Earliest booking first. When a day opens, call from the top.</div>
      </div>
      {list.length === 0 ? (
        <div style={{ padding: '1.25rem 1.1rem', color: 'var(--tan)', fontSize: '0.82rem', lineHeight: 1.5 }}>
          Nobody yet. Tick &ldquo;Move up if possible&rdquo; on a booking and it shows here.
        </div>
      ) : (
        <div style={{ padding: '0.75rem', maxHeight: '60vh', overflowY: 'auto' }}>
          {list.map((a, i) => {
            const contact = contactFor(a)
            return (
              <div key={a.id} style={{ display: 'flex', background: `${SPECIES_CLR[a.species] ?? '#9CA3AF'}11`, border: `1px solid ${SPECIES_CLR[a.species] ?? '#9CA3AF'}44`, borderRadius: 4, marginBottom: '0.5rem', overflow: 'hidden', opacity: drag.dragging?.id === a.id ? 0.45 : 1 }}>
                <Grip source={drag.source(a, { grip: true })} label={apptName(a)} />
                <div style={{ flex: 1, minWidth: 0, padding: '0.6rem 0.7rem 0.6rem 0.5rem', fontSize: '0.78rem', color: 'var(--tan)', lineHeight: 1.5 }}>
                  <div style={{ color: 'var(--cream)', fontWeight: 700, fontSize: '0.86rem' }}>{i + 1}. {apptName(a)}</div>
                  <div>{SPECIES_EMOJI[a.species] ?? ''} {a.head_count} {a.species}{a.status === 'Tentative' ? ' · not confirmed yet' : ''}</div>
                  <div>
                    Now on{' '}
                    <button onClick={() => onOpenDay(a.harvest_date)} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--cream)', textDecoration: 'underline', cursor: 'pointer', font: 'inherit' }}>{shortDay(a.harvest_date)}</button>
                    {' '}· booked {shortDay(bookedOn(a))}
                  </div>
                  {fits[a.id]
                    ? <div style={{ color: '#6dbf6d', fontWeight: 600 }}>Fits {shortDay(fits[a.id]!)}</div>
                    : <div>No open day before that yet</div>}
                  {contact && <div style={{ color: 'var(--off-white)', overflowWrap: 'anywhere' }}>📞 {contact}</div>}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
