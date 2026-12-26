'use client'
import { useCallback, useEffect, useState } from 'react'
import { CAME_IN_BY } from '@/lib/cameInBy'
import { prettyPhone } from '@/lib/phoneDisplay'

// Texts people send the shop number, and the 30 day count of kill date asks
// (Charlie, 2026-12-26: count first, then the AI). Replies are typed in
// MessageDesk; this page only reads and counts.

const C = { dark: '#1A0A04', medBrown: '#75471B', lightBrown: '#A6785A', tan: '#C9A882', cream: '#F2E8D9', green: '#4CAF50', red: '#EF4444', amber: '#F59E0B' }

interface Incoming { id: string; created_at: string; phone: string; body: string; asked_for_date: boolean | null; name: string | null; guess: boolean }
interface Count { days: number; asked: number; untapped: number; booked: number; by: Record<string, number> }

const when = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/Denver', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

export default function IncomingTexts() {
  const [texts, setTexts] = useState<Incoming[]>([])
  const [count, setCount] = useState<Count | null>(null)
  const [err, setErr]     = useState('')
  const [tick, setTick]   = useState(0)
  const reload = useCallback(() => setTick(n => n + 1), [])

  useEffect(() => {
    let live = true
    fetch('/api/texts/incoming')
      .then(async r => {
        const j = await r.json()
        if (!r.ok) throw new Error(j.error === 'staff_sign_in_required' ? 'Sign in with the shop passcode first.' : (j.error ?? 'Could not load texts.'))
        if (live) { setTexts(j.texts); setCount(j.count); setErr('') }
      })
      .catch(e => { if (live) setErr(e instanceof Error ? e.message : String(e)) })
    return () => { live = false }
  }, [tick])

  async function tap(t: Incoming, v: boolean) {
    const next = t.asked_for_date === v ? null : v
    setErr('')
    try {
      const r = await fetch('/api/texts/incoming', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, asked_for_date: next }) })
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'That did not save.')
      reload()
    } catch (e) { setErr(e instanceof Error ? e.message : 'That did not save.') }
  }

  // Likely kill date asks nobody has tapped go on top, then newest first.
  const rank = (t: Incoming) => t.asked_for_date === null && t.guess ? 0 : 1
  const rows = [...texts].sort((a, b) => rank(a) - rank(b) || b.created_at.localeCompare(a.created_at))

  const btn = (on: boolean, color: string): React.CSSProperties => ({
    background: on ? color : 'transparent', color: on ? C.dark : C.cream, border: `1px solid ${on ? color : C.medBrown}`,
    borderRadius: 6, padding: '8px 14px', minHeight: 40, cursor: 'pointer', fontSize: 14, fontWeight: on ? 700 : 400,
  })

  return (
    <div>
      {err && <p style={{ color: C.red }}>{err}</p>}
      {count && (
        <div style={{ background: C.dark, border: `1px solid ${C.medBrown}`, borderRadius: 10, padding: 14, marginBottom: 14 }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>
            {count.asked} {count.asked === 1 ? 'person' : 'people'} texted for a kill date in the last {count.days} days
          </div>
          <div style={{ fontSize: 14, color: C.tan, marginTop: 6 }}>
            {count.booked} {count.booked === 1 ? 'booking' : 'bookings'} taken: {[
              ...CAME_IN_BY.filter(o => o.key !== 'own').map(o => `${o.label} ${count.by[o.key] ?? 0}`),
              ...(count.by.unknown ? [`not marked ${count.by.unknown}`] : []),
            ].join(' · ')}
          </div>
          {count.untapped > 0 && <div style={{ fontSize: 13, color: C.amber, marginTop: 6 }}>{count.untapped} {count.untapped === 1 ? 'text' : 'texts'} below not marked yet</div>}
        </div>
      )}
      {count && !rows.length && <p style={{ color: C.tan }}>No incoming texts yet. They show up here once the MessageDesk connection is on.</p>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {rows.map(t => (
          <div key={t.id} style={{ background: C.dark, border: `1px solid ${t.asked_for_date === null && t.guess ? C.amber : C.medBrown}`, borderRadius: 10, padding: 14 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <strong>{t.name ?? prettyPhone(t.phone)}</strong>
              {t.name && <span style={{ fontSize: 13, color: C.tan }}>{prettyPhone(t.phone)}</span>}
              <span style={{ fontSize: 12, color: C.lightBrown, marginLeft: 'auto' }}>{when(t.created_at)}</span>
            </div>
            <div style={{ fontSize: 15, marginTop: 6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {t.body || <em style={{ color: C.lightBrown }}>No words, probably a photo. Look in MessageDesk.</em>}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, color: C.tan }}>Asked for a kill date?</span>
              <button aria-pressed={t.asked_for_date === true} onClick={() => tap(t, true)} style={btn(t.asked_for_date === true, C.green)}>Yes</button>
              <button aria-pressed={t.asked_for_date === false} onClick={() => tap(t, false)} style={btn(t.asked_for_date === false, C.tan)}>No</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
