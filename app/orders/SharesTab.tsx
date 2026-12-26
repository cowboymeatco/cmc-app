'use client'

// Shares tab on /orders: the list of people waiting to buy a whole, half or
// quarter of one of our own animals, and the open CMC bookings they go on
// (Charlie, 2026-12-07). Names come in three ways: typed here by the desk, the
// "Buy a share" form on cowboymeats.com, and share orders from the portal
// shop. The app suggests buyers for each open booking in sign-up order; the
// desk confirms every one. See lib/shares.ts and /api/shares.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { isoDate } from '@/lib/dates'
import {
  PORTIONS_FOR, QUARTERS, SHARE_SPECIES, shareLabel,
  type OpenBooking, type SharePortion, type ShareRequest, type ShareSpecies, type Suggestion,
} from '@/lib/shares'

const C = {
  dark: '#1A0A04', darkBrown: '#351E0E', medBrown: '#75471B', lightBrown: '#A6785A',
  tan: '#C9A882', cream: '#F2E8D9', green: '#4CAF50', red: '#E53E3E', yellow: '#D97706',
}
const INPUT: React.CSSProperties = {
  width: '100%', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.35)',
  borderRadius: 3, padding: '0.45rem 0.65rem', color: C.cream, fontSize: '0.86rem',
  outline: 'none', boxSizing: 'border-box',
}
const LABEL: React.CSSProperties = {
  display: 'block', fontSize: '0.7rem', color: C.lightBrown,
  textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.25rem',
}
const BTN = (bg: string, color = C.dark): React.CSSProperties => ({
  background: bg, color, border: 'none', borderRadius: 3, padding: '0.4rem 0.9rem',
  fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer', letterSpacing: '0.04em',
})
const CARD: React.CSSProperties = {
  background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(166,120,90,0.25)',
  borderRadius: 4, padding: '0.9rem 1rem',
}
const H2: React.CSSProperties = {
  fontFamily: 'Georgia, serif', fontSize: '0.95rem', color: C.cream, letterSpacing: '0.06em',
  textTransform: 'uppercase', margin: '0 0 0.6rem',
}

type Row = ShareRequest & { off_booking?: boolean }

const fmtDay = (iso: string | null) => iso
  ? new Date(iso.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
  : ''
const fmtSigned = (ts: string) => new Date(ts).toLocaleDateString('en-US', { timeZone: 'America/Denver', month: 'short', day: 'numeric' })
const wantedText = (r: ShareRequest) => r.wanted_after
  ? `from ${new Date(r.wanted_after + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' })}`
  : 'ASAP'
const SOURCE_LABEL: Record<string, string> = { desk: 'Desk', website: 'Website', shop: 'Shop' }

/** "3 of 4 quarters open" style room line for one head. */
function headRoom(species: ShareSpecies, free: number): string {
  if (free <= 0) return 'full'
  if (free === 4) return 'open'
  if (species === 'Hog') return free >= 2 ? 'half open' : 'full'
  return `${free} of 4 quarters open`
}

export default function SharesTab() {
  const [rows, setRows] = useState<Row[]>([])
  const [bookings, setBookings] = useState<OpenBooking[]>([])
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [showClosed, setShowClosed] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/shares${showClosed ? '?all=1' : ''}`, { cache: 'no-store' })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error ?? 'Could not load the share list')
      setRows(j.requests ?? [])
      setBookings(j.bookings ?? [])
      setSuggestions(j.suggestions ?? [])
      setErr(j.shop_error ? `Shop orders could not be checked: ${j.shop_error}` : '')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [showClosed])

  useEffect(() => { load() }, [load])

  const call = async (key: string, url: string, method: string, body: unknown, done: string) => {
    setBusy(key); setErr(''); setNotice('')
    try {
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error ?? `Failed (${res.status})`)
      setNotice(done)
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const byId = useMemo(() => new Map(rows.map(r => [r.id, r])), [rows])
  const waiting = rows.filter(r => r.status === 'waiting')
  const assigned = rows.filter(r => r.status === 'assigned')
  const closed = rows.filter(r => r.status === 'cancelled' || r.status === 'done')

  // Place in line, counted per animal kind.
  const place = useMemo(() => {
    const m = new Map<string, number>()
    const n: Record<string, number> = {}
    for (const r of waiting) { n[r.species] = (n[r.species] ?? 0) + 1; m.set(r.id, n[r.species]) }
    return m
  }, [waiting])

  const assign = (r: ShareRequest, b: OpenBooking) =>
    call(`a-${r.id}`, '/api/shares/assign', 'POST', { request_id: r.id, appointment_id: b.id },
      `${r.name} is on ${b.booking_no ?? 'the booking'} (${fmtDay(b.harvest_date)}).`)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
      <AddBuyer onAdded={name => { setNotice(`${name} is on the list.`); load() }} />

      {err && <div style={{ ...CARD, borderColor: C.red, color: C.red, fontSize: '0.85rem' }}>{err}</div>}
      {notice && <div style={{ ...CARD, borderColor: C.green, color: C.green, fontSize: '0.85rem' }}>{notice}</div>}
      {loading && <div style={{ color: C.lightBrown, fontSize: '0.85rem' }}>Loading…</div>}

      {/* ── Our animals with room ── */}
      <section>
        <h2 style={H2}>Our animals coming up</h2>
        {!loading && bookings.length === 0 && (
          <div style={{ color: C.lightBrown, fontSize: '0.85rem' }}>No CMC animals booked from today on. Book them on the Harvest Calendar and they show up here.</div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '0.75rem' }}>
          {bookings.map(b => {
            const sugg = suggestions.filter(s => s.appointment_id === b.id)
            const roomLeft = b.free.some(f => f > 0)
            const fits = waiting.filter(r => r.species === b.species && b.free.some(f => f >= QUARTERS[r.portion]))
            return (
              <div key={b.id} style={CARD}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                  <strong style={{ color: C.cream }}>{fmtDay(b.harvest_date)} · {b.head_count} {b.species}</strong>
                  <span style={{ color: C.lightBrown, fontSize: '0.78rem' }}>{b.booking_no} · {b.status}</span>
                </div>
                <div style={{ color: C.tan, fontSize: '0.8rem', margin: '0.35rem 0' }}>
                  {b.free.map((f, i) => `#${i + 1} ${headRoom(b.species, f)}`).join(' · ')}
                </div>
                {b.slots.length > 0 && (
                  <div style={{ color: C.lightBrown, fontSize: '0.78rem', marginBottom: '0.4rem' }}>
                    On it: {b.slots.map(s => `${s.customer_name || '(no name)'} (${s.portion || 'Whole'})`).join(', ')}
                  </div>
                )}
                {sugg.map(s => {
                  const r = byId.get(s.request_id)
                  if (!r) return null
                  return (
                    <div key={s.request_id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.35rem 0', borderTop: '1px solid rgba(166,120,90,0.15)' }}>
                      <div style={{ flex: 1, fontSize: '0.84rem', color: C.cream }}>
                        <span style={{ color: C.yellow, fontWeight: 700 }}>Next up:</span> {r.name}, {r.portion.toLowerCase()} (#{place.get(r.id)} in line)
                        <div style={{ color: C.lightBrown, fontSize: '0.76rem' }}>{r.phone || r.email} · animal #{s.head}</div>
                      </div>
                      <button disabled={busy !== null} onClick={() => assign(r, b)} style={BTN(C.green)}>Confirm</button>
                    </div>
                  )
                })}
                {roomLeft && sugg.length === 0 && (
                  <div style={{ color: C.lightBrown, fontSize: '0.8rem' }}>Nobody on the list fits this one yet.</div>
                )}
                {roomLeft && fits.length > 0 && (
                  <select
                    value=""
                    disabled={busy !== null}
                    onChange={e => { const r = byId.get(e.target.value); if (r) assign(r, b) }}
                    style={{ ...INPUT, marginTop: '0.45rem', fontSize: '0.78rem' }}
                  >
                    <option value="">Put someone else here…</option>
                    {fits.map(r => <option key={r.id} value={r.id}>#{place.get(r.id)} {r.name}, {r.portion.toLowerCase()}</option>)}
                  </select>
                )}
              </div>
            )
          })}
        </div>
      </section>

      {/* ── Waiting list ── */}
      <section>
        <h2 style={H2}>Waiting list ({waiting.length})</h2>
        {waiting.length === 0 && !loading && <div style={{ color: C.lightBrown, fontSize: '0.85rem' }}>Nobody waiting.</div>}
        {waiting.length > 0 && (
          <RowTable rows={waiting} place={place} actions={r => (
            <button disabled={busy !== null} onClick={() => {
              if (confirm(`Take ${r.name} off the list?`)) call(`c-${r.id}`, '/api/shares', 'PATCH', { id: r.id, status: 'cancelled' }, `${r.name} is off the list.`)
            }} style={BTN('transparent', C.lightBrown)}>Remove</button>
          )} />
        )}
      </section>

      {/* ── On a booking ── */}
      {assigned.length > 0 && (
        <section>
          <h2 style={H2}>On a booking ({assigned.length})</h2>
          <RowTable rows={assigned} actions={r => (
            <span style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
              {r.off_booking && <span style={{ color: C.yellow, fontSize: '0.74rem' }}>not on the booking any more</span>}
              <button disabled={busy !== null} onClick={() => call(`u-${r.id}`, '/api/shares/assign', 'DELETE', { request_id: r.id }, `${r.name} is back on the list in their old place.`)} style={BTN('transparent', C.lightBrown)}>Undo</button>
            </span>
          )} />
        </section>
      )}

      <section>
        <label style={{ color: C.lightBrown, fontSize: '0.8rem', cursor: 'pointer' }}>
          <input type="checkbox" checked={showClosed} onChange={e => setShowClosed(e.target.checked)} /> Show removed
        </label>
        {showClosed && closed.length > 0 && (
          <div style={{ marginTop: '0.5rem' }}>
            <RowTable rows={closed} actions={r => r.status === 'cancelled' ? (
              <button disabled={busy !== null} onClick={() => call(`r-${r.id}`, '/api/shares', 'PATCH', { id: r.id, status: 'waiting' }, `${r.name} is back on the list.`)} style={BTN('transparent', C.lightBrown)}>Put back</button>
            ) : null} />
          </div>
        )}
      </section>
    </div>
  )
}

function RowTable({ rows, place, actions }: { rows: Row[]; place?: Map<string, number>; actions: (r: Row) => React.ReactNode }) {
  const th: React.CSSProperties = { textAlign: 'left', padding: '0.4rem 0.5rem', color: C.lightBrown, fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 600 }
  const td: React.CSSProperties = { padding: '0.45rem 0.5rem', color: C.cream, fontSize: '0.84rem', borderTop: '1px solid rgba(166,120,90,0.15)', verticalAlign: 'top' }
  return (
    <div style={{ ...CARD, padding: 0, overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>
          {place && <th style={th}>#</th>}
          <th style={th}>Name</th><th style={th}>Contact</th><th style={th}>Wants</th><th style={th}>When</th>
          <th style={th}>From</th><th style={th}>Signed up</th><th style={th}>Notes</th><th style={th}></th>
        </tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id}>
              {place && <td style={{ ...td, color: C.tan }}>{place.get(r.id)}</td>}
              <td style={td}>{r.name}</td>
              <td style={td}>{[r.phone, r.email].filter(Boolean).join(' · ')}</td>
              <td style={td}>{shareLabel(r)}</td>
              <td style={td}>{wantedText(r)}</td>
              <td style={td}>{SOURCE_LABEL[r.source] ?? r.source}{r.taken_by && r.source === 'desk' ? ` (${r.taken_by})` : ''}</td>
              <td style={td}>{fmtSigned(r.created_at)}</td>
              <td style={{ ...td, color: C.tan, maxWidth: 260 }}>{r.notes}</td>
              <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>{actions(r)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function AddBuyer({ onAdded }: { onAdded: (name: string) => void }) {
  const blank = { name: '', phone: '', email: '', species: 'Beef' as ShareSpecies, portion: 'Quarter' as SharePortion, wanted_after: '', notes: '', taken_by: '' }
  const [f, setF] = useState(blank)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: keyof typeof blank, v: string) => setF(p => {
    const next = { ...p, [k]: v } as typeof blank
    if (k === 'species') {
      const allowed = PORTIONS_FOR[v as ShareSpecies]
      if (!allowed.includes(next.portion)) next.portion = allowed[allowed.length - 1]
    }
    return next
  })

  const save = async () => {
    setSaving(true); setErr('')
    try {
      const res = await fetch('/api/shares', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error ?? 'Could not save')
      onAdded(f.name.trim())
      setF(blank)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={CARD}>
      <h2 style={H2}>Add a buyer</h2>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '0.6rem', alignItems: 'end' }}>
        <div><label style={LABEL}>Name</label><input style={INPUT} value={f.name} onChange={e => set('name', e.target.value)} /></div>
        <div><label style={LABEL}>Phone</label><input style={INPUT} value={f.phone} onChange={e => set('phone', e.target.value)} placeholder="406-" /></div>
        <div><label style={LABEL}>Email</label><input style={INPUT} value={f.email} onChange={e => set('email', e.target.value)} /></div>
        <div><label style={LABEL}>Animal</label>
          <select style={INPUT} value={f.species} onChange={e => set('species', e.target.value)}>
            {SHARE_SPECIES.map(s => <option key={s} value={s}>{s}</option>)}
          </select></div>
        <div><label style={LABEL}>Size</label>
          <select style={INPUT} value={f.portion} onChange={e => set('portion', e.target.value)}>
            {PORTIONS_FOR[f.species].map(p => <option key={p} value={p}>{p}</option>)}
          </select></div>
        <div><label style={LABEL}>Not before</label><input type="date" style={INPUT} value={f.wanted_after} min={isoDate()} onChange={e => set('wanted_after', e.target.value)} title="Leave blank for as soon as possible" /></div>
        <div><label style={LABEL}>Taken by</label><input style={INPUT} value={f.taken_by} onChange={e => set('taken_by', e.target.value)} /></div>
        <div style={{ gridColumn: 'span 2' }}><label style={LABEL}>Notes</label><input style={INPUT} value={f.notes} onChange={e => set('notes', e.target.value)} /></div>
        <div><button disabled={saving || !f.name.trim()} onClick={save} style={{ ...BTN(C.tan), width: '100%', padding: '0.5rem' }}>{saving ? 'Saving…' : 'Add to list'}</button></div>
      </div>
      {err && <div style={{ color: C.red, fontSize: '0.8rem', marginTop: '0.4rem' }}>{err}</div>}
      <div style={{ color: C.lightBrown, fontSize: '0.74rem', marginTop: '0.4rem' }}>Leave “Not before” blank for as soon as possible.</div>
    </div>
  )
}
