'use client'
import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { dateLabel, daysBetweenISO } from '@/lib/dates'
import type { DemandLine, DemandSummary, RoomCount, SpeciesSupply } from '@/lib/demand'
import { MIN_BAND_SESSIONS, sourceSpecies, type SettingField, type Sourcing, type SpeciesSourcing, type SubprimalSourcing } from '@/lib/sourcing'

// /demand — what to buy, from what the open orders need.
//
// Charlie, 2026-11-01: "make me a demand page in the app so I know what I need
// to procure." Meat only, every open order, open to the crew.
//
// One row per item the open orders are still short. Across the row:
//
//   Short     ordered less packed, every open order (the case's restock
//             order included) — the same fill bars /orders shows
//   On hand   the last closed count of each room, added up
//   Coming    our own animals hanging or booked, as pounds of THIS item by the
//             yield our own past sessions actually made
//   To buy    short − on hand − coming
//
// The numbers it leans on are named at the bottom with their dates, because a
// count is a snapshot — nothing counts a package out of the case when it sells
// — and a yield is history, not a promise. The list suggests; a person buys.
//
// Every short item is listed, covered or not. Charlie, 2026-11-03: "I should
// have like 49 lbs of ribeye on here?" — eight orders due that Thursday wanted
// 49 lb of ribeye, and the page hid the row because 473 lb was "coming" off
// beef hanging and booked through December. Coming is an estimate about weeks
// away; the short is about this week. So the row stays, with Coming beside it
// and To buy reading "covered", and hiding the covered rows is the opt-in.
//
// Under the list, "By source" (Charlie, 2026-11-29): what's left to buy rolled
// back up the animal, subprimal by primal, with the hanging pounds and head it
// takes at our own measured yields, the boxed pounds instead, and, for an
// /exec session, whether boxed or a whole animal is the cheaper way there.
// The arithmetic and its method are in lib/sourcing.ts.

const C = {
  dark:       '#1A0A04',
  darkBrown:  '#351E0E',
  medBrown:   '#75471B',
  lightBrown: '#A6785A',
  tan:        '#C9A882',
  cream:      '#F2E8D9',
  green:      '#4CAF50',
  red:        '#E53E3E',
  yellow:     '#D97706',
  blue:       '#3B82F6',
}

interface BookedRow { id: string; harvest_date: string; species: string; head_count: number; status: string | null }
interface Payload {
  asOf:    string
  today:   string
  summary: DemandSummary
  lines:   DemandLine[]
  rooms:   RoomCount[]
  supply:  SpeciesSupply[]
  booked:  BookedRow[]
  basis:   { yieldDays: number; settleDays: number; hangingDays: number }
  sourcing?: { ready: true; costs: boolean; result: Sourcing } | { ready: false }
}

const fmt = (n: number, unit: string) => unit === 'LB' ? `${n.toFixed(1)} lb` : `${Math.ceil(n - 1e-9)} ea`
const fmtLbs = (n: number) => `${Math.round(n).toLocaleString()} lb`
/** A count older than this is a guess about today's freezer, and is coloured as one. */
const STALE_DAYS = 30

const CELL: React.CSSProperties = { padding: '0.55rem 0.75rem', fontSize: '0.88rem', color: C.cream, whiteSpace: 'nowrap' }
const NUM:  React.CSSProperties = { ...CELL, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }
const TH:   React.CSSProperties = {
  padding: '0.5rem 0.75rem', fontSize: '0.68rem', color: C.lightBrown, textTransform: 'uppercase',
  letterSpacing: '0.1em', textAlign: 'left', borderBottom: `1px solid rgba(166,120,90,0.3)`, whiteSpace: 'nowrap',
}
const THR: React.CSSProperties = { ...TH, textAlign: 'right' }

function Stat({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.18)', borderLeft: `4px solid ${color ?? C.medBrown}`, borderRadius: 4, padding: '0.8rem 1rem', minWidth: 150 }}>
      <div style={{ fontSize: '0.66rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em' }}>{label}</div>
      <div style={{ fontFamily: 'Georgia, serif', fontSize: '1.45rem', fontWeight: 700, color: C.cream, lineHeight: 1.2, marginTop: 2 }}>{value}</div>
      {sub && <div style={{ fontSize: '0.72rem', color: C.tan, marginTop: 2 }}>{sub}</div>}
    </div>
  )
}

export default function DemandPage() {
  const [data, setData]       = useState<Payload | null>(null)
  const [error, setError]     = useState<string | null>(null)
  const [species, setSpecies] = useState<string>('all')
  const [hideCovered, setHideCovered] = useState(false)
  // Charlie, 2026-11-03: "Smokehouse filter on this please." Off the order
  // catalog's smokehouse category, so it sits beside the species chips.
  const [smokeOnly, setSmokeOnly] = useState(false)
  const [open, setOpen]       = useState<Set<string>>(new Set())

  const load = () => fetch('/api/demand')
    .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error ?? r.statusText); return j as Payload })
    .then(setData)
    .catch(e => setError(e instanceof Error ? e.message : String(e)))
  useEffect(() => { load() }, [])

  const speciesList = useMemo(() => {
    const s = new Set<string>()
    for (const l of data?.lines ?? []) s.add(l.species ?? 'Unknown')
    return [...s].sort()
  }, [data])

  const rows = useMemo(() => (data?.lines ?? []).filter(l =>
    (species === 'all' || (l.species ?? 'Unknown') === species) && (!hideCovered || l.toBuy > 0)
      && (!smokeOnly || l.smokehouse)
  ), [data, species, hideCovered, smokeOnly])

  const toggle = (key: string) => setOpen(prev => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n })

  const noCounts = data != null && data.rooms.length === 0
  const oldestRoom = data?.rooms.length ? data.rooms[data.rooms.length - 1] : null
  const anyStale = !!(data && oldestRoom && daysBetweenISO(oldestRoom.count_date, data.today) > STALE_DAYS)

  return (
    <div style={{ minHeight: '100vh', background: 'var(--dark-brown)', display: 'flex', flexDirection: 'column' }}>
      <header style={{ background: 'var(--dark)', borderBottom: '1px solid rgba(166,120,90,0.3)', padding: '0 2rem', height: '64px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <Link href="/" style={{ color: C.lightBrown, textDecoration: 'none', fontSize: '0.82rem' }}>← Dashboard</Link>
          <span style={{ color: 'rgba(166,120,90,0.4)' }}>|</span>
          <h1 style={{ fontFamily: 'Georgia, serif', fontSize: '1.1rem', fontWeight: 700, color: C.cream, letterSpacing: '0.08em', textTransform: 'uppercase', margin: 0 }}>Demand</h1>
          <span style={{ fontSize: '0.78rem', color: C.lightBrown }}>what the open orders need that we don&apos;t have</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <Link href="/orders" style={{ color: C.tan, textDecoration: 'none', fontSize: '0.8rem' }}>Retail Orders →</Link>
          <Link href="/inventory" style={{ color: C.tan, textDecoration: 'none', fontSize: '0.8rem' }}>Count the freezer →</Link>
        </div>
      </header>

      <main style={{ flex: 1, padding: '1.5rem 2rem', maxWidth: '1400px', width: '100%', margin: '0 auto', boxSizing: 'border-box' }}>
        {error && (
          <div style={{ background: 'rgba(229,62,62,0.12)', border: `1px solid ${C.red}`, borderRadius: 4, padding: '0.75rem 1rem', color: C.cream, marginBottom: '1rem' }}>
            Couldn&apos;t load demand: {error}
          </div>
        )}
        {!data && !error && <div style={{ color: C.lightBrown, padding: '2rem 0' }}>Adding up the open orders…</div>}

        {data && (
          <>
            {/* The answer, up top */}
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '1.25rem' }}>
              <Stat label="Items to buy" value={String(data.summary.linesToBuy)} sub={`${data.summary.linesShort} items short on ${data.summary.openOrders} open orders`} color={data.summary.linesToBuy ? C.red : C.green} />
              <Stat label="Pounds to buy" value={fmtLbs(data.summary.lbsToBuy)} sub="by-the-pound items" color={C.yellow} />
              <Stat label="Packages to buy" value={`${data.summary.pkgsToBuy} ea`} sub="by-the-piece items" color={C.yellow} />
              {data.supply.map(s => (
                <Stat key={s.species} label={`${s.species} coming`}
                  value={`${s.hangingHead + s.bookedHead} hd`}
                  sub={`${s.hangingHead} hanging · ${fmtLbs(s.hangingLbs)}${s.bookedHead ? ` · ${s.bookedHead} booked ≈ ${fmtLbs(s.bookedLbs)}` : ''}`}
                  color={C.blue} />
              ))}
            </div>

            {(noCounts || anyStale) && (
              <div style={{ background: 'rgba(217,119,6,0.12)', border: `1px solid ${C.yellow}`, borderRadius: 4, padding: '0.6rem 1rem', color: C.cream, fontSize: '0.84rem', marginBottom: '1rem' }}>
                {noCounts
                  ? <>No closed inventory count on file, so <b>On hand</b> is blank and everything short reads as to-buy. <Link href="/inventory" style={{ color: C.tan }}>Count a room</Link> and this page nets it off.</>
                  : <>The oldest count in use is <b>{oldestRoom!.location}</b> from {dateLabel(oldestRoom!.count_date, { month: 'short', day: 'numeric' })} — {daysBetweenISO(oldestRoom!.count_date, data.today)} days ago. Sales since then are not deducted.</>}
              </div>
            )}

            {/* Filters */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
              {['all', ...speciesList].map(s => (
                <button key={s} onClick={() => setSpecies(s)} style={{
                  padding: '0.35rem 0.9rem', borderRadius: 3, border: `1px solid ${species === s ? C.tan : 'rgba(166,120,90,0.35)'}`,
                  background: species === s ? C.medBrown : 'transparent', color: species === s ? C.cream : C.lightBrown,
                  fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer',
                }}>{s === 'all' ? 'All species' : s}</button>
              ))}
              <button onClick={() => setSmokeOnly(v => !v)} title="Only items the order catalog files under Smokehouse — jerky, sticks, summer sausage, salami, hot dogs" style={{
                padding: '0.35rem 0.9rem', borderRadius: 3, border: `1px solid ${smokeOnly ? '#E8883A' : 'rgba(166,120,90,0.35)'}`,
                background: smokeOnly ? 'rgba(232,136,58,0.18)' : 'transparent', color: smokeOnly ? '#E8883A' : C.lightBrown,
                fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer',
              }}>🔥 Smokehouse{smokeOnly ? ' only' : ''}{data ? ` (${data.lines.filter(l => l.smokehouse).length})` : ''}</button>
              <label style={{ marginLeft: 'auto', fontSize: '0.8rem', color: C.lightBrown, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={hideCovered} onChange={e => setHideCovered(e.target.checked)} />
                Hide items covered by the freezer or what&apos;s coming
              </label>
            </div>

            {/* The list */}
            <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.18)', borderRadius: 4, overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={TH}>Item</th>
                    <th style={TH}>Species</th>
                    <th style={THR}>Short</th>
                    <th style={THR}>On hand</th>
                    <th style={THR}>Coming</th>
                    <th style={THR}>To buy</th>
                    <th style={THR}>Orders</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr><td colSpan={7} style={{ ...CELL, color: C.lightBrown, textAlign: 'center', padding: '2rem' }}>
                      {data.lines.length === 0 ? 'Every open order line is filled. Nothing to buy.'
                        : smokeOnly && !data.lines.some(l => l.smokehouse) ? 'No smokehouse items are short on open orders.'
                        : 'Nothing short matches these filters.'}
                    </td></tr>
                  )}
                  {rows.map(l => {
                    const isOpen = open.has(l.key)
                    const nextDue = l.orders[0]?.due_date
                    const overdue = nextDue && nextDue < data.today
                    return (
                      <RowGroup key={l.key} isOpen={isOpen} onToggle={() => toggle(l.key)} line={l} today={data.today} overdue={!!overdue} />
                    )
                  })}
                </tbody>
              </table>
            </div>

            <SourcingSection sourcing={data.sourcing} speciesFilter={species} onChanged={load} />

            {/* What the numbers rest on */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem', marginTop: '1.25rem' }}>
              <Basis title="On hand — last closed count per room">
                {data.rooms.length === 0
                  ? <li>No closed count on file.</li>
                  : data.rooms.map(r => {
                    const age = daysBetweenISO(r.count_date, data.today)
                    return <li key={r.location}><b>{r.location}</b> — {dateLabel(r.count_date, { month: 'short', day: 'numeric' })} <span style={{ color: age > STALE_DAYS ? C.yellow : C.lightBrown }}>({age}d ago)</span></li>
                  })}
                <li style={{ color: C.lightBrown }}>Rooms never counted contribute nothing. A count is a snapshot: what sold out of the case since is not deducted.</li>
              </Basis>
              <Basis title="Coming — our own animals, by species">
                {data.supply.length === 0 && <li>No own animals hanging or booked.</li>}
                {data.supply.map(s => (
                  <li key={s.species}>
                    <b>{s.species}</b> — {s.hangingHead} hanging ({fmtLbs(s.hangingLbs)}), {s.bookedHead} booked (≈{fmtLbs(s.bookedLbs)}).{' '}
                    {s.yieldSessions
                      ? <span style={{ color: C.lightBrown }}>Yield from {s.yieldSessions} own session{s.yieldSessions === 1 ? '' : 's'}, {fmtLbs(s.yieldHangLbs)} hanging.</span>
                      : <span style={{ color: C.yellow }}>No settled own session to take a yield from — counts as nothing coming.</span>}
                  </li>
                ))}
                {data.booked.length > 0 && (
                  <li style={{ color: C.lightBrown }}>
                    Booked: {data.booked.map(b => `${b.head_count} ${b.species} ${dateLabel(b.harvest_date, { month: 'short', day: 'numeric' })}`).join(' · ')}
                  </li>
                )}
                <li style={{ color: C.lightBrown }}>
                  Yield is pounds of each item per hanging pound, measured on our own single-species sessions in the last {data.basis.yieldDays} days
                  and at least {data.basis.settleDays} days old. Hanging = our carcasses no cut session has scanned, last {data.basis.hangingDays} days.
                </li>
              </Basis>
            </div>
            <div style={{ fontSize: '0.7rem', color: C.lightBrown, marginTop: '0.75rem' }}>
              As of {new Date(data.asOf).toLocaleString('en-US', { timeZone: 'America/Denver', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} MT.
              Nothing here places an order.
            </div>
          </>
        )}
      </main>

      <footer style={{ background: 'var(--dark)', borderTop: '1px solid rgba(166,120,90,0.2)', padding: '0.5rem 2rem', textAlign: 'center', fontSize: '0.72rem', color: C.lightBrown, flexShrink: 0 }}>
        Cowboy Meat Company · 1109 Front St, Forsyth MT · (406) 346-7660
      </footer>
    </div>
  )
}

function Basis({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.18)', borderRadius: 4, padding: '0.8rem 1rem' }}>
      <div style={{ fontSize: '0.66rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.4rem' }}>{title}</div>
      <ul style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.8rem', color: C.cream, lineHeight: 1.5 }}>{children}</ul>
    </div>
  )
}

function RowGroup({ line: l, isOpen, onToggle, today, overdue }: {
  line: DemandLine; isOpen: boolean; onToggle: () => void; today: string; overdue: boolean
}) {
  const buyColor = l.toBuy > 0 ? C.red : C.green
  return (
    <>
      <tr onClick={onToggle} style={{ cursor: 'pointer', borderTop: '1px solid rgba(166,120,90,0.12)', background: isOpen ? 'rgba(255,255,255,0.03)' : 'transparent' }}>
        <td style={CELL}>
          <span style={{ color: C.lightBrown, marginRight: 8, display: 'inline-block', width: 10 }}>{isOpen ? '▾' : '▸'}</span>
          {l.item_name}
          {l.plu_number
            ? <span style={{ color: C.lightBrown, fontSize: '0.72rem', marginLeft: 8 }}>PLU {l.plu_number}</span>
            : <span title="Typed in without a PLU, so the freezer and the yield can't be matched to it" style={{ color: C.yellow, fontSize: '0.72rem', marginLeft: 8 }}>no PLU</span>}
        </td>
        <td style={{ ...CELL, color: C.tan }}>{l.species ?? '—'}</td>
        <td style={NUM}>{fmt(l.short, l.unit)}</td>
        <td style={{ ...NUM, color: l.onHand == null ? C.lightBrown : C.cream }}>{l.onHand == null ? (l.plu_number ? 'no count' : '—') : fmt(l.onHand, l.unit)}</td>
        <td style={{ ...NUM, color: l.coming == null ? C.lightBrown : C.cream }} title={l.coming == null ? 'No own-session yield for this item' : `${fmt(l.comingHanging, l.unit)} hanging + ${fmt(l.comingBooked, l.unit)} booked`}>
          {l.coming == null ? (l.plu_number ? 'no yield' : '—') : fmt(l.coming, l.unit)}
        </td>
        <td style={{ ...NUM, fontWeight: 700, color: buyColor }}>{l.toBuy > 0 ? fmt(l.toBuy, l.unit) : 'covered'}</td>
        <td style={{ ...NUM, color: overdue ? C.red : C.tan }}>
          {l.orders.length}{l.orders.some(o => o.restock) ? ' · case' : ''}
          {overdue && <span title="An order for this item is past due" style={{ marginLeft: 6 }}>!</span>}
        </td>
      </tr>
      {isOpen && (
        <tr style={{ background: 'rgba(0,0,0,0.25)' }}>
          <td colSpan={7} style={{ padding: '0.4rem 0.75rem 0.8rem 2.4rem' }}>
            <table style={{ borderCollapse: 'collapse' }}>
              <tbody>
                {l.orders.map(o => (
                  <tr key={o.order_id}>
                    <td style={{ ...CELL, padding: '0.2rem 1.25rem 0.2rem 0', fontSize: '0.82rem' }}>
                      <Link href="/orders" style={{ color: o.restock ? C.yellow : C.cream, textDecoration: 'none' }}>
                        {o.restock ? 'Retail Case (standing restock)' : o.customer_name}
                      </Link>
                    </td>
                    <td style={{ ...CELL, padding: '0.2rem 1.25rem 0.2rem 0', fontSize: '0.82rem', color: o.due_date < today ? C.red : C.tan }}>
                      due {dateLabel(o.due_date, { weekday: 'short', month: 'short', day: 'numeric' })}
                    </td>
                    <td style={{ ...CELL, padding: '0.2rem 1.25rem 0.2rem 0', fontSize: '0.82rem', color: C.lightBrown }}>{o.status.replace('_', ' ')}</td>
                    <td style={{ ...NUM, padding: '0.2rem 0', fontSize: '0.82rem' }}>needs {fmt(o.short, l.unit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {l.coming != null && (
              <div style={{ fontSize: '0.74rem', color: C.lightBrown, marginTop: 6 }}>
                Coming: {fmt(l.comingHanging, l.unit)} off what&apos;s hanging, {fmt(l.comingBooked, l.unit)} off booked kills (estimate).
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  )
}

// ── By source ───────────────────────────────────────────────────────────────

const money = (n: number | null) => n == null ? '—' : `$${n.toFixed(2)}`
const pct = (n: number | null) => n == null ? '—' : `${n.toFixed(2)}%`
const BAND_NAME = { S: 'small', M: 'medium', L: 'large' } as const

async function saveSetting(species: string, subprimal: string, field: SettingField, value: string): Promise<string | null> {
  const r = await fetch('/api/demand/sourcing', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set', species, subprimal, field, value }),
  })
  if (r.ok) return null
  const j = await r.json().catch(() => ({}))
  return j.message ?? j.error ?? r.statusText
}

/** A number box that saves when you leave it or press Enter. Empty clears the setting. */
function NumBox({ value, placeholder, width = 70, prefix, onSave }: {
  value: number | null; placeholder?: string; width?: number; prefix?: string
  onSave: (v: string) => Promise<void>
}) {
  const [text, setText] = useState(value == null ? '' : String(value))
  const [busy, setBusy] = useState(false)
  useEffect(() => { setText(value == null ? '' : String(value)) }, [value])
  const commit = async () => {
    if (text.trim() === (value == null ? '' : String(value))) return
    setBusy(true)
    try { await onSave(text.trim()) } finally { setBusy(false) }
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      {prefix && <span style={{ color: C.lightBrown }}>{prefix}</span>}
      <input value={text} placeholder={placeholder} disabled={busy} inputMode="decimal"
        onChange={e => setText(e.target.value)} onBlur={commit}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
        style={{
          width, padding: '0.2rem 0.35rem', background: 'rgba(0,0,0,0.3)', color: C.cream, textAlign: 'right',
          border: `1px solid ${value == null ? 'rgba(166,120,90,0.35)' : C.tan}`, borderRadius: 3, fontSize: '0.82rem',
          fontVariantNumeric: 'tabular-nums', opacity: busy ? 0.5 : 1,
        }} />
    </span>
  )
}

function SourcingSection({ sourcing, speciesFilter, onChanged }: {
  sourcing: Payload['sourcing']; speciesFilter: string; onChanged: () => Promise<void> | void
}) {
  const [showAll, setShowAll] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [fetching, setFetching] = useState(false)

  const panel: React.CSSProperties = { background: C.dark, border: '1px solid rgba(166,120,90,0.18)', borderRadius: 4, padding: '0.9rem 1rem', marginTop: '1.25rem' }
  const title = <div style={{ fontSize: '0.66rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.5rem' }}>By source — what&apos;s left to buy, back up the animal</div>

  if (!sourcing || !sourcing.ready) {
    return (
      <div style={panel}>
        {title}
        <div style={{ fontSize: '0.84rem', color: C.tan }}>Not set up yet. Run <code>scripts/2026-11-29_cut_sourcing.sql</code> in Supabase and this section fills in.</div>
      </div>
    )
  }

  const { costs, result } = sourcing
  // The list's species chips say Pork; this table says Hog. A chip with no
  // animal behind it (Processed, Unknown) shows no block.
  const filterSp = speciesFilter === 'all' ? null : sourceSpecies(speciesFilter)
  const blocks = speciesFilter === 'all' ? result.species : result.species.filter(sp => sp.species === filterSp)
  const set = async (species: string, subprimal: string, field: SettingField, v: string) => {
    setMsg(null)
    const err = await saveSetting(species, subprimal, field, v)
    if (err) setMsg(err)
    else await onChanged()
  }
  const refresh = async () => {
    setRefreshing(true); setMsg(null)
    try {
      const r = await fetch('/api/demand/sourcing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'refresh' }) })
      if (!r.ok) { const j = await r.json().catch(() => ({})); setMsg(j.message ?? j.error ?? r.statusText) }
      else await onChanged()
    } finally { setRefreshing(false) }
  }

  // Saves the USDA Choice cutout for any of our own beef harvest days that
  // don't have it yet. The evening job does the same; this is for now.
  const fetchChoice = async () => {
    setFetching(true); setMsg(null)
    try {
      const r = await fetch('/api/demand/sourcing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fetch_choice' }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { setMsg(j.message ?? j.error ?? r.statusText); return }
      const filled = (j.filled ?? []) as { harvest_date: string; choice_cwt: number }[]
      const waiting = (j.waiting ?? []) as { harvest_date: string; reason: string }[]
      if (!filled.length && waiting.length) setMsg(`Choice cutout not saved yet: ${waiting.map(w => w.reason).join('; ')}.`)
      await onChanged()
    } finally { setFetching(false) }
  }

  return (
    <div style={panel}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '1rem', flexWrap: 'wrap' }}>
        {title}
        <label style={{ marginLeft: 'auto', fontSize: '0.78rem', color: C.lightBrown, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
          Show subprimals with nothing to buy
        </label>
      </div>
      {!costs && (
        <div style={{ fontSize: '0.78rem', color: C.lightBrown, marginBottom: '0.6rem' }}>
          Costs and boxed-vs-animal break-even show only with an executive session. <Link href="/exec" style={{ color: C.tan }}>Sign in on /exec</Link>, then come back.
        </div>
      )}
      {msg && <div style={{ background: 'rgba(229,62,62,0.12)', border: `1px solid ${C.red}`, borderRadius: 4, padding: '0.4rem 0.75rem', color: C.cream, fontSize: '0.82rem', marginBottom: '0.6rem' }}>{msg}</div>}

      {blocks.map(sp => <SpeciesBlock key={sp.species} sp={sp} costs={costs} showAll={showAll} onSet={set}
        onFetchChoice={sp.species === 'Beef' ? fetchChoice : undefined} fetching={fetching} />)}

      {result.unmapped.length > 0 && (
        <div style={{ fontSize: '0.78rem', color: C.lightBrown, marginTop: '0.75rem' }}>
          <b style={{ color: C.tan }}>Not on the cut map</b> (to buy, but no primal to trace to):{' '}
          {result.unmapped.map(u => `${u.item_name}${u.plu_number ? ` (${u.plu_number})` : ''} ${fmt(u.toBuy, u.unit)}${u.smokehouse ? ' · smokehouse' : ''}`).join(' · ')}
        </div>
      )}

      <ul style={{ margin: '0.75rem 0 0', paddingLeft: '1.1rem', fontSize: '0.74rem', color: C.lightBrown, lineHeight: 1.5 }}>
        <li>Yield = retail lb a subprimal makes per hanging lb: the median of our clean cutting sessions (one species, carcasses only, at least a week old) that cut it. A size band&apos;s own median is used when {MIN_BAND_SESSIONS}+ sessions back it; otherwise all sizes. Type a yield to override it.</li>
        <li>Head = hanging lb ÷ the planning carcass weight. A whole-animal plan needs the largest head count on the list; the rest of each carcass comes with it.</li>
        <li>Boxed yield = retail lb per boxed lb after our trim. The starting figures are industry rules of thumb, not our data; correct them once a boxed run is weighed.</li>
        <li>Cured hog items (ham, bacon) are packed days after the cut, so their measured yield reads low. Lamb rests on a few dozen sessions.</li>
        {costs && <li>Beef cost follows the USDA Choice cutout (boxed beef, 600-900 lb) on each day we harvested our own beef, averaged over the last 30 days by hanging lb, less your discount. It&apos;s saved each evening after USDA&apos;s afternoon report. A cost typed in replaces it; clear the box to go back to Choice.</li>}
        {costs && <li>Break-even spreads the animal&apos;s cost evenly over every retail lb it makes (animal cost ÷ cut-out), so a lb of ribeye and a lb of grind carry the same cost. Boxed below the break-even quote is cheaper per retail lb; above it, the animal is.</li>}
      </ul>
      {costs && (
        <button onClick={refresh} disabled={refreshing} style={{
          marginTop: '0.6rem', padding: '0.3rem 0.8rem', borderRadius: 3, border: '1px solid rgba(166,120,90,0.45)',
          background: 'transparent', color: C.tan, fontSize: '0.76rem', cursor: refreshing ? 'wait' : 'pointer',
        }}>{refreshing ? 'Recomputing…' : 'Recompute yields from the scanner'}</button>
      )}
    </div>
  )
}

function SpeciesBlock({ sp, costs, showAll, onSet, onFetchChoice, fetching = false }: {
  sp: SpeciesSourcing; costs: boolean; showAll: boolean
  onSet: (species: string, subprimal: string, field: SettingField, v: string) => Promise<void>
  /** Beef only: save the Choice cutout for our own harvest days now. */
  onFetchChoice?: () => void; fetching?: boolean
}) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const rows = sp.subprimals.filter(r => showAll || r.retailLbs > 0)
  const cols = costs ? 12 : 9
  const label = sp.species === 'Hog' ? 'Pork' : sp.species
  return (
    <div style={{ marginTop: '0.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '1.1rem', flexWrap: 'wrap', fontSize: '0.84rem', color: C.cream, marginBottom: '0.4rem' }}>
        <span style={{ fontFamily: 'Georgia, serif', fontWeight: 700, fontSize: '1rem' }}>{label}</span>
        <span>{fmtLbs(sp.retailLbsToBuy)} retail to buy</span>
        {sp.headForAll != null && <span>≈ <b>{sp.headForAll} head</b> whole-animal <span style={{ color: C.lightBrown }}>(set by {sp.driver})</span></span>}
        <span style={{ color: C.lightBrown, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          Carcass
          {costs
            ? <NumBox value={sp.hangWeightBasis === 'set' ? sp.hangWeight : null} placeholder={sp.hangWeight != null ? String(sp.hangWeight) : 'lb'} width={60}
                onSave={v => onSet(sp.species, '', 'hang_weight_lbs', v)} />
            : <span style={{ color: C.cream }}>{sp.hangWeight ?? '—'}</span>}
          lb{sp.band && <> · {BAND_NAME[sp.band]}</>}{sp.hangWeightBasis === 'measured' && ' (our average)'}
        </span>
        {costs && (
          <span style={{ color: C.lightBrown, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            Animal cost
            {sp.species === 'Beef'
              ? <>
                  {sp.choice
                    ? <span title={`Choice cutout on our own beef harvest days in the last 30, weighted by hanging lb: ${sp.choice.days} day${sp.choice.days === 1 ? '' : 's'}, ${sp.choice.head} head. Latest ${sp.choice.latestDate}: $${sp.choice.latestCwt}/cwt${sp.choice.latestReportDate !== sp.choice.latestDate ? ` (USDA ${sp.choice.latestReportDate})` : ''}.`}>
                        Choice {money(sp.choice.perLb)} ({sp.choice.days} harvest day{sp.choice.days === 1 ? '' : 's'}) less
                      </span>
                    : <span style={{ color: C.yellow }}>No Choice cutout saved for a CMC beef harvest day in the last 30 days.</span>}
                  {sp.choice && <>
                    <NumBox value={sp.choiceDiscount} placeholder="0" width={50} prefix="$" onSave={v => onSet(sp.species, '', 'choice_discount_per_lb', v)} />
                    {sp.animalCostBasis === 'choice' && <> = <b style={{ color: C.cream }}>{money(sp.animalCost)}</b></>} / hanging lb.
                  </>}
                  <span>{sp.choice ? 'Or type one:' : 'Type a cost:'}</span>
                  <NumBox value={sp.animalCostBasis === 'per_lb' ? sp.animalCost : null} placeholder={sp.choice ? 'override' : 'not set'} width={70} prefix="$"
                    onSave={v => onSet(sp.species, '', 'animal_cost_per_hang_lb', v)} />
                  {onFetchChoice && <button onClick={onFetchChoice} disabled={fetching} style={{
                    padding: '0.15rem 0.55rem', borderRadius: 3, border: '1px solid rgba(166,120,90,0.45)',
                    background: 'transparent', color: C.tan, fontSize: '0.72rem', cursor: fetching ? 'wait' : 'pointer',
                  }}>{fetching ? 'Fetching…' : 'Fetch Choice cutout'}</button>}
                </>
              : <>
                  <NumBox value={sp.animalCostPerHead} placeholder="not set" width={70} prefix="$" onSave={v => onSet(sp.species, '', 'animal_cost_per_head', v)} />
                  / head{sp.animalCostBasis === 'per_head' && sp.animalCost != null && <> = {money(sp.animalCost)} / hanging lb at {sp.hangWeight} lb</>}
                </>}
          </span>
        )}
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={TH}>Primal</th>
              <th style={TH}>Subprimal</th>
              <th style={THR}>Retail lb</th>
              <th style={THR} title="Retail lb per hanging lb, % — measured, or your override">Yield</th>
              <th style={THR}>Hanging lb</th>
              <th style={THR}>Head</th>
              <th style={THR} title="Retail lb per boxed lb">Boxed yield</th>
              <th style={THR}>Boxed lb</th>
              {costs && <th style={THR} title="Your boxed quote, $ per boxed lb">Boxed quote</th>}
              {costs && <th style={THR} title="Boxed quote at which boxed and animal cost the same per retail lb">Break-even</th>}
              {costs && <th style={THR}>Cheaper</th>}
              <th style={THR}>Items</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={cols} style={{ ...CELL, color: C.lightBrown }}>Nothing left to buy traces to {label.toLowerCase()}.</td></tr>
            )}
            {rows.map(r => <SubRow key={r.subprimal} r={r} costs={costs} cols={cols} isOpen={open.has(r.subprimal)}
              onToggle={() => setOpen(p => { const n = new Set(p); if (n.has(r.subprimal)) n.delete(r.subprimal); else n.add(r.subprimal); return n })}
              onSet={(f, v) => onSet(sp.species, r.subprimal, f, v)} />)}
          </tbody>
        </table>
      </div>
      <div style={{ fontSize: '0.72rem', color: C.lightBrown, marginTop: 4 }}>
        {sp.sessions
          ? <>Yields from {sp.sessions} clean sessions, {sp.cutoutPct}% cut-out overall{sp.computedAt && <>, computed {dateLabel(sp.computedAt.slice(0, 10), { month: 'short', day: 'numeric' })}</>}.</>
          : <span style={{ color: C.yellow }}>No clean sessions measured for {label.toLowerCase()} yet; type yields to plan.</span>}
        {costs && sp.animalCostPerRetailLb != null && <> At {money(sp.animalCost)} per hanging lb, every retail lb costs {money(sp.animalCostPerRetailLb)} off the animal.</>}
      </div>
    </div>
  )
}

function SubRow({ r, costs, cols, isOpen, onToggle, onSet }: {
  r: SubprimalSourcing; costs: boolean; cols: number; isOpen: boolean; onToggle: () => void
  onSet: (f: SettingField, v: string) => Promise<void>
}) {
  const dim = r.retailLbs <= 0
  const cell = { ...CELL, color: dim ? C.lightBrown : C.cream }
  const num = { ...NUM, color: dim ? C.lightBrown : C.cream }
  return (
    <>
      <tr style={{ borderTop: '1px solid rgba(166,120,90,0.12)' }}>
        <td style={{ ...cell, color: C.tan }}>{r.primal}</td>
        <td style={cell}>{r.subprimal}</td>
        <td style={{ ...num, fontWeight: 700 }}>{r.retailLbs > 0 ? r.retailLbs.toFixed(1) : '—'}</td>
        <td style={num} title={r.yieldBasis === 'set' ? `Your override. Measured: ${pct(r.measuredPct)}` : r.yieldBasis ? `${r.yieldBasis === 'band' ? 'This size band' : 'All sizes'}, ${r.yieldSessions} sessions` : 'Not measured'}>
          {costs
            ? <NumBox value={r.yieldBasis === 'set' ? r.yieldPct : null} placeholder={r.measuredPct != null ? r.measuredPct.toFixed(2) : '%'} width={56}
                onSave={v => onSet('yield_pct_override', v)} />
            : pct(r.yieldPct)}
        </td>
        <td style={num}>{r.hangLbs != null && r.retailLbs > 0 ? r.hangLbs.toLocaleString() : '—'}</td>
        <td style={num}>{r.head != null && r.retailLbs > 0 ? r.head : '—'}</td>
        <td style={num}>
          {costs
            ? <NumBox value={r.boxedYield} placeholder="—" width={48} onSave={v => onSet('boxed_yield', v)} />
            : (r.boxedYield != null ? r.boxedYield.toFixed(2) : '—')}
        </td>
        <td style={num}>{r.boxedLbs != null && r.retailLbs > 0 ? r.boxedLbs.toFixed(1) : '—'}</td>
        {costs && <td style={num}><NumBox value={r.boxedPrice} placeholder="quote" width={60} prefix="$" onSave={v => onSet('boxed_price_per_lb', v)} /></td>}
        {costs && <td style={num} title={r.animalCostPerRetailLb != null ? `Animal ${money(r.animalCostPerRetailLb)} per retail lb × boxed yield` : 'Needs an animal cost, a measured cut-out and a boxed yield'}>{money(r.breakEvenBoxedPrice)}</td>}
        {costs && (
          <td style={{ ...num, fontWeight: 700, color: r.cheaper === 'boxed' ? C.green : r.cheaper === 'animal' ? C.blue : C.lightBrown }}
            title={r.cheaper ? `Per retail lb: boxed ${money(r.boxedCostPerRetailLb)}, animal ${money(r.animalCostPerRetailLb)}` : undefined}>
            {r.cheaper ?? '—'}
          </td>
        )}
        <td style={{ ...num, cursor: r.items.length ? 'pointer' : 'default', color: C.tan }} onClick={r.items.length ? onToggle : undefined}>
          {r.items.length ? <>{isOpen ? '▾' : '▸'} {r.items.length}</> : '—'}
        </td>
      </tr>
      {isOpen && (
        <tr style={{ background: 'rgba(0,0,0,0.25)' }}>
          <td colSpan={cols} style={{ padding: '0.3rem 0.75rem 0.6rem 2.4rem', fontSize: '0.8rem', color: C.cream }}>
            {r.items.map(i => (
              <div key={i.plu_number}>
                {i.item_name} <span style={{ color: C.lightBrown }}>PLU {i.plu_number}</span> — {fmt(i.toBuy, i.unit)}
                {i.unit === 'EA' && (i.noWeight
                  ? <span style={{ color: C.yellow }}> (no package weight on file, counted as 0 lb)</span>
                  : <span style={{ color: C.lightBrown }}> ≈ {i.retailLbs.toFixed(1)} lb</span>)}
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  )
}
