'use client'
// Small marks the Harvest Calendar repeats in several places.
import type { BookingDrag } from './useBookingDrag'

export const MOVE_UP_CLR = '#60A5FA'

export function MoveUpBadge() {
  return (
    <span title="Asked for an earlier day if one opens" style={{
      display: 'inline-block', marginLeft: '0.45rem', padding: '0.1rem 0.45rem', borderRadius: 3, fontSize: '0.66rem', fontWeight: 700,
      letterSpacing: '0.08em', textTransform: 'uppercase', whiteSpace: 'nowrap', verticalAlign: 'middle',
      background: `${MOVE_UP_CLR}22`, border: `1px solid ${MOVE_UP_CLR}88`, color: MOVE_UP_CLR,
    }}>⏫ Move up</span>
  )
}

/** The strip down the left of a card that a booking is dragged by. The rest of
 *  the card still scrolls under a finger and its text can still be copied. */
export function Grip({ source, label }: { source: ReturnType<BookingDrag['source']>; label: string }) {
  return (
    <div {...source} title="Drag to another day" aria-label={`Drag ${label} to another day`}
      style={{ ...source.style, flex: '0 0 26px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--tan)', background: 'rgba(255,255,255,0.05)', fontSize: '1rem' }}>
      ⠿
    </div>
  )
}
