'use client'
import { useEffect, useState } from 'react'

// One line on a booking card: the projected kill day from lib/killDate.ts.
// Staff only. The producer view (no date until every cut card is in) is a
// later phase; here staff see the projected day either way, with a note when
// cards are missing (Charlie, 2026-12-18: "no cut card, no kill date",
// "Keep the slot").

interface KillProj {
  id: string; requested: string; projected: string | null; cut_date: string | null
  held_by: string | null; slip_days: number | null; card_in: boolean; oversize: boolean
}

// One fetch, shared by every card, until a booking moves (refreshKillDates).
let cache: Promise<Map<string, KillProj>> | null = null
function loadProjections(): Promise<Map<string, KillProj>> {
  if (!cache) {
    cache = fetch('/api/kill-dates')
      .then(r => r.json())
      .then(d => new Map<string, KillProj>(Array.isArray(d?.bookings) ? (d.bookings as KillProj[]).map(b => [b.id, b]) : []))
      .catch(() => new Map<string, KillProj>())
  }
  return cache
}
/** A move changes the line, so every projected date is worked out again. */
export function refreshKillDates() { cache = null }

const day = (iso: string) => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })

/** `version` changes when a booking moves, to read the new projection. */
export default function KillDateLine({ appointmentId, version = 0 }: { appointmentId: string; version?: number }) {
  const [p, setP] = useState<KillProj | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    loadProjections().then(m => { if (live) setP(m.get(appointmentId) ?? null) })
    return () => { live = false }
  }, [appointmentId, version])
  if (!p) return null   // loading, already killed, or a past booking

  const moved = p.projected && p.projected !== p.requested
  const color = !p.projected ? '#f08080' : moved ? '#f0c040' : '#6dbf6d'
  if (p.held_by === 'too far out') return <div style={{ fontSize: '0.72rem', marginTop: '0.35rem', color: 'var(--tan)' }}>Too far out to project a kill date yet</div>
  const main = !p.projected
    ? `No kill day fits in the next 6 months${p.held_by ? `, held by ${p.held_by}` : ''}`
    : moved
      ? `Projected kill ${day(p.projected)} (${p.slip_days} days later), held by ${p.held_by ?? 'the line ahead'}`
      : `Kill day on track${p.cut_date ? `, cut about ${day(p.cut_date)}` : ''}`
  return (
    <div style={{ fontSize: '0.72rem', marginTop: '0.35rem', lineHeight: 1.4 }}>
      <span style={{ color }}>{main}</span>
      {p.oversize && <span style={{ color: 'var(--tan)' }}> · more head than one kill day holds</span>}
      {!p.card_in && (
        <div style={{ color: 'var(--tan)' }}>Cut cards missing: the producer would see &quot;date set once your cut cards are in&quot;.</div>
      )}
    </div>
  )
}
