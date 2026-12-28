'use client'
import { useEffect, useState } from 'react'
import type { Projection, KillDateSettings, Check } from '@/lib/killDate'

// Projected kill dates on /capacity: which step binds each week, which
// bookings moved and why, and the limits the rule checks (Charlie, 2026-12-18:
// "we need to go to biggest constraint so could be freezer could be
// smokehouse"). Staff only. Model: lib/killDate.ts.

const C = { darkBrown: '#351E0E', lightBrown: '#A6785A', tan: '#C9A882', cream: '#F2E8D9', green: '#4CAF50', yellow: '#F59E0B', red: '#EF4444' }
const CARD: React.CSSProperties = { background: 'rgba(53,30,14,0.6)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '1.25rem 1.5rem', marginTop: '1.5rem' }
const TH: React.CSSProperties = { textAlign: 'left', padding: '0.35rem 0.5rem', color: C.lightBrown, fontWeight: 600, fontSize: '0.72rem', borderBottom: '1px solid rgba(166,120,90,0.25)' }
const TD: React.CSSProperties = { padding: '0.35rem 0.5rem', fontSize: '0.8rem', color: C.cream, borderBottom: '1px solid rgba(166,120,90,0.1)' }
const INPUT: React.CSSProperties = { background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(166,120,90,0.35)', borderRadius: 3, padding: '0.35rem 0.5rem', color: C.cream, fontSize: '0.82rem', width: '100%', boxSizing: 'border-box' }

const day = (iso: string) => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0)
const tone = (p: number) => (p >= 100 ? C.red : p >= 85 ? C.yellow : C.green)
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// The settings form, one row per limit. Weekday lists are typed as day names.
type Field = { key: keyof KillDateSettings; label: string; kind: 'num' | 'days' | 'numOrMeasured' }
const FIELDS: Field[] = [
  { key: 'cooler_capacity_eq',      label: 'Cooler rail, beef-equivalents', kind: 'num' },
  { key: 'beef_head_per_kill_day',  label: 'Beef head per kill day', kind: 'num' },
  { key: 'small_head_per_kill_day', label: 'Hogs/lambs/goats per kill day', kind: 'num' },
  // Any animal on any kill day (Charlie, 2026-12-26). Saved to both columns.
  { key: 'beef_kill_weekdays',      label: 'Kill days, any animal', kind: 'days' },
  { key: 'cut_weekdays',            label: 'Cut days', kind: 'days' },
  { key: 'cut_hcw_lbs_per_week',    label: 'Crew pace, hanging lb a week (blank = measured)', kind: 'numOrMeasured' },
  { key: 'truck_runs_per_week',     label: 'Truck runs a week', kind: 'num' },
  { key: 'boxes_per_pallet',        label: 'Boxes per pallet', kind: 'num' },
  { key: 'pallets_per_truck',       label: 'Pallets per truck', kind: 'num' },
  { key: 'loadout_racks',           label: 'Local load-out racks', kind: 'num' },
  { key: 'boxes_per_rack',          label: 'Boxes per rack', kind: 'num' },
  { key: 'retail_racks',            label: 'Retail freezer racks', kind: 'num' },
  { key: 'va_pack_lbs_per_week',    label: 'Value-add packaging, lb a week (blank = measured)', kind: 'numOrMeasured' },
  { key: 'va_share',                label: 'Value-add share of packed lb', kind: 'num' },
  { key: 'va_max_days',             label: 'Value-add packed within, days', kind: 'num' },
]

function toText(f: Field, s: KillDateSettings): string {
  const v = s[f.key]
  if (f.kind === 'days') return (v as number[]).map(n => WD[n]).join(', ')
  if (v === null || v === undefined) return ''
  return String(v)
}
function fromText(f: Field, t: string): unknown {
  if (f.kind === 'days') {
    const out = t.split(/[,\s]+/).map(x => WD.findIndex(w => w.toLowerCase() === x.slice(0, 3).toLowerCase())).filter(n => n >= 0)
    return out.length ? out : undefined
  }
  if (t.trim() === '') return f.kind === 'numOrMeasured' ? null : undefined
  const n = Number(t)
  return Number.isFinite(n) ? n : undefined
}

export default function KillDatePanel() {
  const [p, setP] = useState<Projection | null>(null)
  const [err, setErr] = useState('')
  const [form, setForm] = useState<Record<string, string>>({})
  const [hang, setHang] = useState<Record<string, string>>({})
  const [saveMsg, setSaveMsg] = useState('')
  const [saving, setSaving] = useState(false)

  function load() {
    fetch('/api/kill-dates').then(r => r.json()).then((d: Projection & { error?: string }) => {
      if (d.error) { setErr(d.error); return }
      setP(d)
      setForm(Object.fromEntries(FIELDS.map(f => [f.key, toText(f, d.settings)])))
      setHang(Object.fromEntries(Object.entries(d.settings.hang_days).map(([sp, [lo, hi]]) => [sp, `${lo}-${hi}`])))
    }).catch(() => setErr('Could not load projected kill dates.'))
  }
  useEffect(load, [])

  async function save() {
    setSaving(true); setSaveMsg('')
    const body: Record<string, unknown> = {}
    for (const f of FIELDS) {
      const v = fromText(f, form[f.key] ?? '')
      if (v !== undefined) body[f.key] = v
    }
    const hd: Record<string, [number, number]> = {}
    for (const [sp, t] of Object.entries(hang)) {
      const m = t.match(/^\s*(\d+)\s*-\s*(\d+)\s*$/)
      if (m && Number(m[2]) >= Number(m[1])) hd[sp] = [Number(m[1]), Number(m[2])]
    }
    body.hang_days = hd
    if (body.beef_kill_weekdays) body.small_kill_weekdays = body.beef_kill_weekdays
    const res = await fetch('/api/capacity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const d = await res.json().catch(() => ({}))
    setSaving(false)
    if (!res.ok) {
      setSaveMsg(/column/i.test(String(d?.error ?? ''))
        ? 'These settings are not set up in the database yet, so the defaults are in use.'
        : `Could not save: ${d?.error ?? res.status}`)
      return
    }
    setSaveMsg('Saved.')
    load()
  }

  if (err) return <div style={{ ...CARD, color: C.red, fontSize: '0.85rem' }}>{err}</div>
  if (!p) return <div style={{ ...CARD, color: C.tan, fontSize: '0.85rem' }}>Working out projected kill dates…</div>

  const moved = p.bookings.filter(b => b.held_by !== 'too far out' && (!b.projected || b.projected !== b.requested))
  const noCard = p.bookings.filter(b => !b.card_in).length
  const crewSetting = p.settings.cut_hcw_lbs_per_week
  const vaSetting = p.settings.va_pack_lbs_per_week

  return (
    <div style={CARD}>
      <div style={{ fontSize: '1rem', fontWeight: 700, color: C.cream, marginBottom: '0.25rem' }}>Projected kill dates</div>
      <div style={{ fontSize: '0.78rem', color: C.tan, marginBottom: '1rem', lineHeight: 1.5 }}>
        Each booking gets the first kill day where the kill floor, cooler rail, cutting crew, freezer and value-add packaging all have room.
        The tightest step sets the date. A new booking never pushes back an earlier one.
        {' '}{p.bookings.length} open bookings, {moved.length} projected later than booked, {noCard} still missing cut cards.
      </div>

      <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap', fontSize: '0.8rem', color: C.cream, marginBottom: '1rem' }}>
        <div>Crew pace: <b>{(crewSetting ?? p.measured.cut_hcw_lbs_per_week).toLocaleString()}</b> hanging lb a week{crewSetting == null ? ' (measured, last 4 weeks)' : ` (set; measured ${p.measured.cut_hcw_lbs_per_week.toLocaleString()})`}</div>
        <div>Value-add packaging: <b>{(vaSetting ?? p.measured.va_pack_lbs_per_week).toLocaleString()}</b> lb a week{vaSetting == null ? ' (measured)' : ` (set; measured ${p.measured.va_pack_lbs_per_week.toLocaleString()})`}</div>
        <div>Open smokehouse jobs: <b>{p.measured.va_backlog_lbs.toLocaleString()}</b> lb raw</div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>
            <th style={TH}>Week of</th><th style={TH}>Cutting (hanging lb)</th><th style={TH}>Rail peak (beef-eq)</th>
            <th style={TH}>Freezer out (boxes)</th><th style={TH}>Value-add (lb)</th><th style={TH}>Tightest</th>
          </tr></thead>
          <tbody>
            {p.weeks.map(w => {
              const cells: [number, number, string][] = [
                [w.cut_hcw, w.cut_cap, ''], [w.rail_peak, w.rail_cap, ''], [w.boxes, w.box_cap, ''], [w.va_lbs, w.va_cap, ''],
              ]
              return (
                <tr key={w.monday}>
                  <td style={TD}>{day(w.monday)}</td>
                  {cells.map(([a, b], i) => (
                    <td key={i} style={{ ...TD, color: tone(pct(a, b)) }}>{a.toLocaleString()} / {b.toLocaleString()} <span style={{ color: C.lightBrown }}>({pct(a, b)}%)</span></td>
                  ))}
                  <td style={TD}>{w.tightest as Check}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {moved.length > 0 && (
        <>
          <div style={{ fontSize: '0.85rem', fontWeight: 600, color: C.cream, margin: '1.25rem 0 0.4rem' }}>Bookings projected later than booked</div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={TH}>Booking</th><th style={TH}>Booked</th><th style={TH}>Projected</th><th style={TH}>Held by</th><th style={TH}>Cut cards</th>
            </tr></thead>
            <tbody>
              {moved.slice(0, 25).map(b => (
                <tr key={b.id}>
                  <td style={TD}>{b.label || '(no name)'} <span style={{ color: C.lightBrown }}>· {b.head} {b.species}</span></td>
                  <td style={TD}>{day(b.requested)}</td>
                  <td style={{ ...TD, color: b.projected ? C.yellow : C.red }}>{b.projected ? `${day(b.projected)} (+${b.slip_days}d)` : 'none in 6 months'}</td>
                  <td style={TD}>{b.held_by ?? 'the line ahead'}</td>
                  <td style={{ ...TD, color: b.card_in ? C.green : C.tan }}>{b.card_in ? 'in' : 'missing'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <details style={{ marginTop: '1.25rem' }}>
        <summary style={{ cursor: 'pointer', fontSize: '0.85rem', color: C.tan }}>Limits the rule checks</summary>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: '0.6rem 1rem', marginTop: '0.75rem' }}>
          {FIELDS.map(f => (
            <label key={f.key} style={{ fontSize: '0.72rem', color: C.lightBrown }}>
              {f.label}
              <input style={INPUT} value={form[f.key] ?? ''}
                placeholder={f.kind === 'numOrMeasured' ? 'measured' : f.kind === 'days' ? 'e.g. Tue, Wed, Fri' : ''}
                onChange={e => setForm(prev => ({ ...prev, [f.key]: e.target.value }))} />
            </label>
          ))}
          {Object.keys(hang).map(sp => (
            <label key={sp} style={{ fontSize: '0.72rem', color: C.lightBrown }}>
              {sp} hang, min-max days
              <input style={INPUT} value={hang[sp]} onChange={e => setHang(prev => ({ ...prev, [sp]: e.target.value }))} />
            </label>
          ))}
        </div>
        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', marginTop: '0.75rem' }}>
          <button onClick={save} disabled={saving} style={{ background: C.tan, color: '#1A0A04', border: 'none', borderRadius: 3, padding: '0.45rem 1rem', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
            {saving ? 'Saving…' : 'Save limits'}
          </button>
          {saveMsg && <span style={{ fontSize: '0.78rem', color: saveMsg === 'Saved.' ? C.green : C.yellow }}>{saveMsg}</span>}
        </div>
      </details>
    </div>
  )
}
