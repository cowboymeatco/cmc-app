'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import Link from 'next/link'
import { DeliveryScan } from '@/lib/types'
import { isoDate, isoDateTime } from '@/lib/dates'
import { shortItemName } from '@/lib/itemName'
import { parseCarcassTag, carcassTagLabel } from '@/lib/carcassTag'
import { addonStates, shortAddons, describeAddon, addonOverrideNote, appendNote } from '@/lib/addonCheck'

type Tab = 'schedule' | 'new' | 'loadout' | 'log' | 'baker'
type LogFilter = 'all' | 'pending' | 'reviewed'
type Destination = 'customer' | 'baker_storage'

// A processing session as the scanner reports it — enough to put it on a run.
interface SessionLite {
  customer_name: string
  session_date:  string
  status:        string
  box_count:     number
  total_weight:  number
  notes?:        string | null
}

const DEST_CFG: Record<Destination, { label: string; short: string; icon: string; color: string }> = {
  customer:      { label: 'To Customer',   short: 'Customer', icon: '🏠', color: '#4CAF50' },
  baker_storage: { label: 'Baker Storage', short: 'Baker',    icon: '🚚', color: '#C9A882' },
}

function daysSince(sessionDate: string): number {
  return Math.max(0, Math.floor((Date.now() - new Date(sessionDate + 'T12:00:00').getTime()) / 86400000))
}

const sessionKey = (s: { customer_name: string; session_date: string }) => `${s.customer_name}|${s.session_date}`

// Every word typed has to appear in the name or the packed date, in any
// order — "vassau 2" or "jun 24" both find 26175 Vassau Standard 2.
function matchOrders<T extends { customer_name: string; session_date: string }>(list: T[], query: string, max = 25): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  return list.filter(s => {
    const hay = `${s.customer_name} ${new Date(s.session_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${s.session_date}`.toLowerCase()
    return words.every(w => hay.includes(w))
  }).slice(0, max)
}

// Every order with a box still in the freezer, whatever its session status
// says — most sit at scanning or value_add long after packing.
async function fetchFreezerOrders(): Promise<SessionLite[]> {
  const data = await fetch('/api/delivery/loadout?freezer=1').then(r => r.json()).catch(() => null)
  return Array.isArray(data) ? data as SessionLite[] : []
}

// One order's boxes, for checking on by hand the ones with no label yet.
interface OrderBox { id: string; serial_number: string | null; box_number: number; total_weight_lbs: number; picked_up_at: string | null }

// ── Barcode type detection ────────────────────────────────────────────────────
type BarcodeType = 'ean13' | 'carcass' | 'cmc_box' | 'box_serial' | 'unknown'

// A packed box's printed serial — CMC + YYMMDD + 4 alnum, the Code 39 on our
// own box label. Not to be confused with cmc_box (CMC-YYYYMMDD-NNN), which is
// what receiving stamps on product coming *in*.
const BOX_SERIAL_RE = /^CMC\d{6}[A-Z0-9]{4}$/i

function identifyBarcode(raw: string): BarcodeType {
  if (/^\d{13}$/.test(raw) && raw[0] === '2') return 'ean13'
  if (/^CMC-\d{8}-\d{3}$/.test(raw))          return 'cmc_box'
  if (BOX_SERIAL_RE.test(raw))                return 'box_serial'
  // Carcass tags last: the printed half tag is YYMMDD-TAG-SIDE / YYDDD-TAG,
  // loose enough that it has to be asked after the fixed formats above.
  if (parseCarcassTag(raw))                   return 'carcass'
  return 'unknown'
}

// ── EAN-13 weight-embedded decode ─────────────────────────────────────────────
// [0]='2', [1–5]=PLU, [6]=flag, [7–11]=weight in hundredths lb ÷100, [12]=check
function decodeBarcode(barcode: string): { plu: string; weightLbs: number } | null {
  if (barcode.length !== 13 || barcode[0] !== '2') return null
  if (!/^\d{13}$/.test(barcode)) return null
  const plu    = parseInt(barcode.substring(1, 6), 10)
  const weight = parseInt(barcode.substring(7, 12), 10) / 100
  if (plu <= 0 || weight <= 0) return null
  return { plu: String(plu), weightLbs: weight }
}

// ── Human-readable label for any barcode type ─────────────────────────────────
function barcodeLabel(barcode: string, pluMap: Record<string, string>): { icon: string; primary: string; secondary?: string } {
  const type = identifyBarcode(barcode)
  if (type === 'ean13') {
    const dec = decodeBarcode(barcode)
    if (dec) {
      const name = pluMap[dec.plu] ? shortItemName(pluMap[dec.plu]) : `PLU ${dec.plu}`
      return { icon: '🥩', primary: name, secondary: `${dec.weightLbs.toFixed(2)} lb` }
    }
  }
  if (type === 'carcass') {
    const p = parseCarcassTag(barcode)
    return { icon: '🐄', primary: 'Carcass', secondary: p ? carcassTagLabel(p) : barcode }
  }
  if (type === 'box_serial') {
    // CMC260724373E → 📦 Box · packed Jul 24
    const m = barcode.match(/^CMC(\d{2})(\d{2})(\d{2})/i)
    const dt = m
      ? new Date(`20${m[1]}-${m[2]}-${m[3]}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : undefined
    return { icon: '📦', primary: 'Box', secondary: dt ? `packed ${dt}` : barcode }
  }
  if (type === 'cmc_box') {
    // CMC-20260411-001 → Box #1 · Apr 11
    const parts = barcode.match(/^CMC-(\d{4})(\d{2})(\d{2})-(\d+)$/)
    if (parts) {
      const dt  = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      const num = parseInt(parts[4], 10)
      return { icon: '📦', primary: `Box #${num}`, secondary: dt }
    }
    return { icon: '📦', primary: 'CMC Box', secondary: barcode }
  }
  return { icon: '◻', primary: barcode }
}

const C = {
  dark:       '#1A0A04',
  darkBrown:  '#351E0E',
  medBrown:   '#75471B',
  lightBrown: '#A6785A',
  tan:        '#C9A882',
  cream:      '#F2E8D9',
  green:      '#4CAF50',
  red:        '#E53E3E',
  blue:       '#3B82F6',
  yellow:     '#D97706',
}

const INPUT: React.CSSProperties = {
  width: '100%', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.35)',
  borderRadius: 3, padding: '0.5rem 0.75rem', color: C.cream, fontSize: '0.88rem',
  outline: 'none', boxSizing: 'border-box',
}
const LABEL: React.CSSProperties = {
  display: 'block', fontSize: '0.72rem', color: C.lightBrown,
  textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.3rem',
}
const BTN = (bg: string, color = C.dark): React.CSSProperties => ({
  background: bg, color, border: 'none', borderRadius: 3,
  padding: '0.55rem 1.2rem', fontSize: '0.85rem', fontWeight: 600,
  cursor: 'pointer', letterSpacing: '0.04em',
})

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, [string, string]> = {
    pending:  [C.yellow, C.dark],
    reviewed: [C.green,  C.dark],
  }
  const [bg, fg] = map[status] ?? [C.medBrown, C.cream]
  return (
    <span style={{ background: bg, color: fg, fontSize: '0.7rem', fontWeight: 700, borderRadius: 99, padding: '2px 10px', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
      {status}
    </span>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// NEW DELIVERY TAB
// ══════════════════════════════════════════════════════════════════════════════
function NewDeliveryTab({ onSaved, pluMap }: { onSaved: () => void; pluMap: Record<string, string> }) {
  const barcodeInputRef = useRef<HTMLInputElement>(null)
  const [saving, setSaving] = useState(false)
  const [success, setSuccess] = useState('')

  const [destination, setDestination] = useState<Destination>('customer')
  const [sessions, setSessions] = useState<SessionLite[]>([])
  const [picked, setPicked] = useState<string[]>([])

  const [form, setForm] = useState({
    delivered_at: isoDateTime(),
    driver:       '',
    customer:     '',
    notes:        '',
  })
  const [barcodes, setBarcodes] = useState<{ barcode: string; scannedAt: string }[]>([])
  const [barcodeInput, setBarcodeInput] = useState('')
  const [lastAdded, setLastAdded] = useState('')
  // The delivery row the last Save wrote — its packing slip prints off the
  // record; before Save the slip is a preview of what's been scanned
  // (Charlie, 2026-09-09: "add the packing slip to the New Delivery tab too").
  const [savedId, setSavedId] = useState<string | null>(null)

  function openPackingSlip(id?: string | null) {
    if (id) { window.open(`/api/delivery/packing-slip?id=${encodeURIComponent(id)}`, '_blank'); return }
    const p = new URLSearchParams({ barcodes: barcodes.map(b => b.barcode).join(',') })
    if (derivedCustomer)      p.set('customer', derivedCustomer)
    if (form.driver.trim())   p.set('driver', form.driver.trim())
    if (form.notes.trim())    p.set('notes', form.notes.trim())
    if (destination === 'baker_storage') p.set('destination', 'baker_storage')
    window.open(`/api/delivery/packing-slip?${p}`, '_blank')
  }

  const f = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm(p => ({ ...p, [k]: e.target.value }))

  // Everything with a box in the freezer is loadable; a Baker run can also be
  // hauling something back out of the locker to its owner. Session status is
  // only borrowed for the IN BAKER badge — it's no guide to what's still here.
  const loadSessions = useCallback(async () => {
    const [orders, statuses] = await Promise.all([
      fetchFreezerOrders(),
      fetch('/api/processing/sessions').then(r => r.json()).catch(() => null),
    ])
    const statusOf = new Map<string, string>()
    if (Array.isArray(statuses)) for (const x of statuses as SessionLite[]) statusOf.set(sessionKey(x), x.status)
    setSessions(orders.map(o => ({ ...o, status: statusOf.get(sessionKey(o)) ?? o.status })))
  }, [])
  useEffect(() => { loadSessions() }, [loadSessions])

  // 461 orders is too many to scroll: the picked ones stay on top, then
  // whatever the search finds, or the newest few with nothing typed.
  const [sessQuery, setSessQuery] = useState('')
  const eligible = sessions.filter(s => destination === 'baker_storage' ? s.status !== 'baker_storage' : true)
  const loadable = [
    ...eligible.filter(s => picked.includes(sessionKey(s))),
    ...(sessQuery.trim() ? matchOrders(eligible, sessQuery, 40) : eligible.slice(0, 30))
      .filter(s => !picked.includes(sessionKey(s))),
  ]

  // Boxes of each picked order, so one with no big label yet can still be
  // checked onto the run by hand (Charlie, 2026-09-24) — its serial goes in
  // the barcode list exactly as a scan would. byHand feeds the saved notes.
  const [orderBoxes, setOrderBoxes] = useState<Record<string, OrderBox[]>>({})
  const [byHand, setByHand] = useState<Set<string>>(new Set())

  async function loadOrderBoxes(s: SessionLite) {
    const key = sessionKey(s)
    if (orderBoxes[key]) return
    const res = await fetch(`/api/delivery/loadout?customer=${encodeURIComponent(s.customer_name)}&date=${s.session_date}`).catch(() => null)
    const data = await res?.json().catch(() => null)
    if (data?.session?.boxes) setOrderBoxes(prev => ({ ...prev, [key]: data.session.boxes as OrderBox[] }))
  }

  function checkOnByHand(serials: string[]) {
    const have = new Set(barcodes.map(b => b.barcode.toUpperCase()))
    const add = serials.filter(x => x && !have.has(x.toUpperCase()))
    if (!add.length) return
    const now = new Date().toISOString()
    setBarcodes(prev => [...prev, ...add.map(barcode => ({ barcode, scannedAt: now }))])
    setByHand(prev => { const n = new Set(prev); add.forEach(x => n.add(x.toUpperCase())); return n })
    setLastAdded(`✓ Checked on by hand: ${add.length} box${add.length !== 1 ? 'es' : ''}`)
    setTimeout(() => setLastAdded(''), 2500)
  }

  const pickedSessions = sessions.filter(s => picked.includes(sessionKey(s)))

  function togglePick(s: SessionLite) {
    const key = sessionKey(s)
    setPicked(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
    if (!picked.includes(key)) loadOrderBoxes(s)
  }

  // One picked session names the run; several make it a multi-stop haul.
  const derivedCustomer = form.customer.trim()
    || (pickedSessions.length === 1 ? pickedSessions[0].customer_name : '')
    || (pickedSessions.length > 1 ? `${pickedSessions.length} customers` : '')

  const canSave = !!form.driver.trim() && !!derivedCustomer

  function addBarcode(raw: string) {
    const val = raw.trim()
    if (!val) return
    if (barcodes.some(b => b.barcode === val)) {
      // Duplicate — flash warning
      setLastAdded(`⚠ Duplicate: ${val}`)
      setBarcodeInput('')
      setTimeout(() => setLastAdded(''), 2500)
      return
    }
    const entry = { barcode: val, scannedAt: new Date().toISOString() }
    setBarcodes(prev => [...prev, entry])
    setBarcodeInput('')
    setLastAdded(`✓ Added: ${val}`)
    setTimeout(() => setLastAdded(''), 2000)
    barcodeInputRef.current?.focus()
  }

  function removeBarcode(idx: number) {
    const gone = barcodes[idx]?.barcode.toUpperCase()
    setBarcodes(prev => prev.filter((_, i) => i !== idx))
    if (gone) setByHand(prev => { const n = new Set(prev); n.delete(gone); return n })
  }

  async function handleSubmit() {
    if (!canSave) return
    setSaving(true)
    // Name the boxes that went on without a label scan, so the record says so.
    const handLines: string[] = []
    for (const [key, boxes] of Object.entries(orderBoxes)) {
      for (const b of boxes) {
        if (b.serial_number && byHand.has(b.serial_number.toUpperCase())) handLines.push(`${key.split('|')[0]} box ${b.box_number}`)
      }
    }
    const handNote = handLines.length ? `Checked on by hand, no box label: ${handLines.join(', ')}` : ''
    const res = await fetch('/api/delivery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // delivered_at is a datetime-local wall-time string — store a real
      // instant so it sorts consistently with API-defaulted UTC rows.
      body: JSON.stringify({
        ...form,
        notes:        [form.notes.trim(), handNote].filter(Boolean).join('\n'),
        customer:     derivedCustomer,
        delivered_at: new Date(form.delivered_at).toISOString(),
        barcodes,
        destination,
        session_refs: pickedSessions.map(s => ({ customer_name: s.customer_name, session_date: s.session_date })),
      }),
    })
    const saved = await res.json().catch(() => null)
    setSaving(false)
    if (!res.ok) {
      setSuccess(`⚠ Save failed — ${saved?.error ?? 'try again'}`)
      setTimeout(() => setSuccess(''), 6000)
      return
    }
    const moved = saved?.sessions_updated ?? 0
    setSavedId((saved?.id as string | undefined) ?? null)
    setSuccess(moved > 0
      ? `✓ Delivery saved — ${moved} session${moved !== 1 ? 's' : ''} moved to ${DEST_CFG[destination].label}`
      : '✓ Delivery saved')
    setForm({ delivered_at: isoDateTime(), driver: '', customer: '', notes: '' })
    setBarcodes([])
    setPicked([])
    setByHand(new Set())
    setOrderBoxes({})
    setSessQuery('')
    // Picked sessions have changed status — refresh so the badges follow
    loadSessions()
    onSaved()
    setTimeout(() => setSuccess(''), 5000)
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '420px 1fr', gap: '1.5rem', height: '100%' }}>
      {/* Left — form */}
      <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '1.5rem', overflowY: 'auto' }}>
        <h3 style={{ color: C.cream, fontFamily: 'Georgia, serif', fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 1.25rem' }}>
          New Delivery
        </h3>

        {success && (
          <div style={{
            background: success.startsWith('⚠') ? 'rgba(217,119,6,0.15)' : 'rgba(76,175,80,0.15)',
            border: `1px solid ${success.startsWith('⚠') ? 'rgba(217,119,6,0.4)' : 'rgba(76,175,80,0.4)'}`,
            borderRadius: 4, padding: '0.75rem 1rem', marginBottom: '1rem',
            color: success.startsWith('⚠') ? C.yellow : C.green, fontSize: '0.85rem',
          }}>
            {success}
            {savedId && !success.startsWith('⚠') && (
              <div style={{ marginTop: '0.55rem' }}>
                <button onClick={() => openPackingSlip(savedId)} style={{ ...BTN(C.tan, C.dark), padding: '0.4rem 0.9rem', fontSize: '0.8rem' }}>
                  🖨 Print Packing Slip
                </button>
              </div>
            )}
          </div>
        )}

        {/* Destination — where this run drops the product */}
        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Destination *</label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {(Object.keys(DEST_CFG) as Destination[]).map(d => {
              const cfg = DEST_CFG[d]
              const on  = destination === d
              return (
                <button
                  key={d}
                  onClick={() => { setDestination(d); setPicked([]) }}
                  style={{
                    flex: 1, borderRadius: 3, padding: '0.55rem 0.5rem', fontSize: '0.83rem', fontWeight: 700,
                    cursor: 'pointer', letterSpacing: '0.03em',
                    background: on ? cfg.color : 'transparent',
                    color: on ? C.dark : cfg.color,
                    border: `1px solid ${cfg.color}`,
                  }}
                >
                  {cfg.icon} {cfg.label}
                </button>
              )
            })}
          </div>
          <div style={{ fontSize: '0.75rem', color: C.lightBrown, marginTop: '0.35rem' }}>
            {destination === 'baker_storage'
              ? 'Hauled to Baker Storage in Billings — still ours, still on storage fee.'
              : 'Into the customer’s hands — closes the session out.'}
          </div>
        </div>

        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Date / Time *</label>
          <input type="datetime-local" style={INPUT} value={form.delivered_at} onChange={f('delivered_at')} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 1rem' }}>
          <div style={{ marginBottom: '0.9rem' }}>
            <label style={LABEL}>Driver *</label>
            <input style={INPUT} value={form.driver} onChange={f('driver')} placeholder="Name" />
          </div>
          <div style={{ marginBottom: '0.9rem' }}>
            <label style={LABEL}>Customer {pickedSessions.length > 0 ? '' : '*'}</label>
            <input style={INPUT} value={form.customer} onChange={f('customer')}
              placeholder={pickedSessions.length > 0 ? derivedCustomer : 'Name'} />
          </div>
        </div>

        {/* Sessions on this run — the tie-in to the processing scanner */}
        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>
            Sessions on this run {picked.length > 0 && <span style={{ color: C.tan }}>· {picked.length} selected</span>}
          </label>
          <input
            style={{ ...INPUT, marginBottom: '0.4rem' }}
            value={sessQuery}
            onChange={e => setSessQuery(e.target.value)}
            placeholder={`Search ${eligible.length} orders in the freezer…`}
            autoComplete="off"
            spellCheck={false}
          />
          <div style={{ border: '1px solid rgba(166,120,90,0.35)', borderRadius: 3, maxHeight: 190, overflowY: 'auto', background: 'rgba(255,255,255,0.03)' }}>
            {loadable.length === 0 ? (
              <p style={{ color: C.lightBrown, fontSize: '0.8rem', padding: '0.9rem', margin: 0, textAlign: 'center' }}>
                {sessQuery.trim() ? 'No order in the freezer matches.' : 'Nothing in the freezer to load.'}
              </p>
            ) : loadable.map(s => {
              const key = sessionKey(s)
              const on  = picked.includes(key)
              const d   = daysSince(s.session_date)
              return (
                <div
                  key={key}
                  onClick={() => togglePick(s)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer',
                    padding: '0.5rem 0.75rem', borderBottom: '1px solid rgba(166,120,90,0.1)',
                    background: on ? 'rgba(201,168,130,0.14)' : 'transparent',
                  }}
                >
                  <span style={{ color: on ? C.tan : C.lightBrown, fontSize: '0.9rem', lineHeight: 1 }}>{on ? '☑' : '☐'}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ color: C.cream, fontSize: '0.83rem', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.customer_name}
                    </div>
                    <div style={{ color: C.lightBrown, fontSize: '0.72rem' }}>
                      {s.box_count} box{s.box_count !== 1 ? 'es' : ''}
                      {s.total_weight > 0 && ` · ${s.total_weight.toFixed(1)} lbs`}
                      {` · ${d}d`}
                    </div>
                  </div>
                  {s.status === 'baker_storage' && (
                    <span style={{ fontSize: '0.66rem', fontWeight: 700, color: C.tan, background: 'rgba(201,168,130,0.15)', borderRadius: 99, padding: '2px 7px', flexShrink: 0 }}>
                      IN BAKER
                    </span>
                  )}
                </div>
              )
            })}
          </div>
          <div style={{ fontSize: '0.75rem', color: C.lightBrown, marginTop: '0.3rem' }}>
            {destination === 'baker_storage'
              ? 'Selected sessions move to Baker Storage on save.'
              : 'Selected sessions get marked picked up on save.'}
          </div>
        </div>

        {/* Boxes of the picked orders — the ones without a label go on by hand */}
        {pickedSessions.length > 0 && (() => {
          const onList = new Set(barcodes.map(b => b.barcode.toUpperCase()))
          return (
            <div style={{ marginBottom: '0.9rem' }}>
              <label style={LABEL}>No box label yet? Check boxes on by hand</label>
              <div style={{ border: '1px solid rgba(166,120,90,0.35)', borderRadius: 3, maxHeight: 260, overflowY: 'auto', background: 'rgba(255,255,255,0.03)' }}>
                {pickedSessions.map(s => {
                  const key   = sessionKey(s)
                  const boxes = (orderBoxes[key] ?? []).filter(b => !b.picked_up_at)
                  const left  = boxes.filter(b => b.serial_number && !onList.has(b.serial_number.toUpperCase()))
                  return (
                    <div key={key} style={{ borderBottom: '1px solid rgba(166,120,90,0.15)', padding: '0.45rem 0.75rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                        <span style={{ color: C.cream, fontSize: '0.82rem', fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.customer_name}</span>
                        {left.length > 1 && (
                          <button onClick={() => checkOnByHand(left.map(b => b.serial_number!))}
                            style={{ flexShrink: 0, background: 'none', border: '1px solid rgba(217,119,6,0.5)', borderRadius: 3, color: C.yellow, cursor: 'pointer', fontSize: '0.72rem', padding: '0.15rem 0.5rem' }}>
                            ✋ Check on all {left.length}
                          </button>
                        )}
                      </div>
                      {!orderBoxes[key] && <div style={{ color: C.lightBrown, fontSize: '0.74rem' }}>Loading boxes…</div>}
                      {boxes.map(b => {
                        const on = !!b.serial_number && onList.has(b.serial_number.toUpperCase())
                        const hand = on && byHand.has(b.serial_number!.toUpperCase())
                        return (
                          <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.2rem 0' }}>
                            <span style={{ color: on ? C.green : C.yellow, fontSize: '0.9rem', lineHeight: 1 }}>{on ? '☑' : '☐'}</span>
                            <span style={{ color: C.cream, fontSize: '0.8rem', minWidth: 48 }}>Box {b.box_number}</span>
                            <span style={{ color: C.tan, fontSize: '0.74rem' }}>{b.total_weight_lbs > 0 ? `${b.total_weight_lbs.toFixed(1)} lb` : ''}</span>
                            {hand && <span style={{ color: C.yellow, fontSize: '0.72rem', fontStyle: 'italic' }}>✋ no label</span>}
                            {!on && b.serial_number && (
                              <button onClick={() => checkOnByHand([b.serial_number!])}
                                title="Box has no label yet — put it on the run by hand"
                                style={{ marginLeft: 'auto', background: 'none', border: '1px solid rgba(217,119,6,0.5)', borderRadius: 3, color: C.yellow, cursor: 'pointer', fontSize: '0.72rem', padding: '0.1rem 0.5rem' }}>
                                ✋ Check on
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })()}

        {/* Barcode scanner section */}
        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Scan / Enter Barcodes</label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <input
              ref={barcodeInputRef}
              style={{ ...INPUT, flex: 1, fontFamily: 'monospace', fontSize: '0.95rem' }}
              value={barcodeInput}
              onChange={e => setBarcodeInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addBarcode(barcodeInput) } }}
              placeholder="Scan or type barcode → Enter"
              autoComplete="off"
            />
            <button style={{ ...BTN(C.medBrown, C.cream), whiteSpace: 'nowrap', flexShrink: 0 }} onClick={() => addBarcode(barcodeInput)}>
              Add
            </button>
          </div>
          {lastAdded && (
            <div style={{ fontSize: '0.8rem', color: lastAdded.startsWith('⚠') ? C.yellow : C.green, marginTop: '0.35rem', fontFamily: 'monospace' }}>
              {lastAdded}
            </div>
          )}
          <div style={{ fontSize: '0.75rem', color: C.lightBrown, marginTop: '0.3rem' }}>
            Barcode scanner will auto-add on scan. Press Enter after manual entry.
          </div>
        </div>

        <div style={{ marginBottom: '1rem' }}>
          <label style={LABEL}>Notes</label>
          <textarea style={{ ...INPUT, height: 72, resize: 'vertical' }} value={form.notes} onChange={f('notes')} placeholder="Delivery notes, issues, etc." />
        </div>

        <button
          style={{ ...BTN(canSave ? C.tan : C.medBrown), width: '100%', opacity: canSave ? 1 : 0.55 }}
          onClick={handleSubmit}
          disabled={saving || !canSave}
        >
          {saving ? 'Saving…' : `Save ${DEST_CFG[destination].icon} ${DEST_CFG[destination].short} Delivery${barcodes.length > 0 ? ` (${barcodes.length} items)` : ''}`}
        </button>
      </div>

      {/* Right — barcode list */}
      <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid rgba(166,120,90,0.2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.12em' }}>
            Scanned Items
          </span>
          <span style={{ fontSize: '1.1rem', fontWeight: 700, color: C.cream }}>{barcodes.length}</span>
        </div>

        <div style={{ overflowY: 'auto', flex: 1, padding: '0.5rem 0' }}>
          {barcodes.length === 0 && (
            <p style={{ color: C.lightBrown, fontSize: '0.85rem', padding: '1.5rem', textAlign: 'center' }}>
              No items scanned yet.<br />
              <span style={{ fontSize: '0.78rem' }}>Focus the barcode field and start scanning.</span>
            </p>
          )}
          {[...barcodes].reverse().map((b, ri) => {
            const idx   = barcodes.length - 1 - ri
            const label = barcodeLabel(b.barcode, pluMap)
            return (
              <div key={b.barcode} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.6rem 1.25rem', borderBottom: '1px solid rgba(166,120,90,0.08)' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <span style={{ fontSize: '1rem', lineHeight: 1 }}>{label.icon}</span>
                    <span style={{ color: C.cream, fontWeight: 600, fontSize: '0.88rem' }}>{label.primary}</span>
                    {label.secondary && <span style={{ color: C.lightBrown, fontSize: '0.82rem' }}>{label.secondary}</span>}
                  </div>
                  <div style={{ color: C.lightBrown, fontSize: '0.72rem', marginTop: '0.15rem' }}>
                    {new Date(b.scannedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                  </div>
                </div>
                <button
                  onClick={() => removeBarcode(idx)}
                  style={{ background: 'none', border: 'none', color: C.lightBrown, cursor: 'pointer', fontSize: '1rem', padding: '0 0.25rem', lineHeight: 1 }}
                  title="Remove"
                >
                  ×
                </button>
              </div>
            )
          })}
        </div>

        {(() => {
          // "How many pounds of what cuts is on this pallet?" (Charlie,
          // 2026-08-31) — totals by cut off the weight-embedded barcodes.
          // Boxes and carcass tags carry no weight, so they only count as items.
          const byCut = new Map<string, { lbs: number; n: number }>()
          let totalLbs = 0
          for (const b of barcodes) {
            const dec = decodeBarcode(b.barcode)
            if (!dec) continue
            const name = pluMap[dec.plu] ?? `PLU ${dec.plu}`
            const cur = byCut.get(name) ?? { lbs: 0, n: 0 }
            cur.lbs += dec.weightLbs
            cur.n += 1
            byCut.set(name, cur)
            totalLbs += dec.weightLbs
          }
          if (!byCut.size) return null
          const rows = [...byCut.entries()].sort((a, b) => b[1].lbs - a[1].lbs)
          return (
            <div style={{ padding: '0.6rem 1.25rem', borderTop: '1px solid rgba(166,120,90,0.2)', maxHeight: 190, overflowY: 'auto' }}>
              <div style={{ fontSize: '0.68rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.12em', marginBottom: '0.35rem' }}>
                On this pallet
              </div>
              {rows.map(([name, r]) => (
                <div key={name} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', padding: '0.12rem 0' }}>
                  <span style={{ color: C.cream }}>{name} <span style={{ color: C.lightBrown }}>×{r.n}</span></span>
                  <span style={{ color: C.tan, fontWeight: 600 }}>{r.lbs.toFixed(1)} lb</span>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', fontWeight: 700, borderTop: '1px solid rgba(166,120,90,0.25)', marginTop: '0.35rem', paddingTop: '0.35rem' }}>
                <span style={{ color: C.cream }}>Total</span>
                <span style={{ color: C.tan }}>{totalLbs.toFixed(1)} lb</span>
              </div>
            </div>
          )
        })()}

        {barcodes.length > 0 && (
          <div style={{ padding: '0.75rem 1.25rem', borderTop: '1px solid rgba(166,120,90,0.2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.8rem', color: C.tan }}>{barcodes.length} item{barcodes.length !== 1 ? 's' : ''} ready to save</span>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <button
                onClick={() => openPackingSlip()}
                style={{ background: 'none', border: '1px solid rgba(201,168,130,0.45)', borderRadius: 3, color: C.tan, cursor: 'pointer', fontSize: '0.78rem', padding: '0.3rem 0.75rem' }}
              >
                🖨 Packing Slip
              </button>
              <button
                onClick={() => setBarcodes([])}
                style={{ background: 'none', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, color: C.lightBrown, cursor: 'pointer', fontSize: '0.78rem', padding: '0.3rem 0.75rem' }}
              >
                Clear All
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// DELIVERY LOG TAB
// ══════════════════════════════════════════════════════════════════════════════
// What a box serial on a logged delivery actually is (from /api/delivery/boxes).
interface LoggedBox { box_number: number; customer_name: string; pack_date: string; weight_lbs: number; contents: string }

function DeliveryLogTab({ pluMap }: { pluMap: Record<string, string> }) {
  const [deliveries, setDeliveries] = useState<DeliveryScan[]>([])
  const [selected, setSelected] = useState<DeliveryScan | null>(null)
  const [filter, setFilter] = useState<LogFilter>('all')
  const [marking, setMarking] = useState(false)
  // Box serial → what's in it, for the selected delivery. A serial reads as
  // "Box · packed Aug 7" on its own, which can't answer "which three are the
  // kidney fat" (Charlie, 2026-09-09).
  const [boxInfo, setBoxInfo] = useState<Record<string, LoggedBox>>({})
  const [pulling, setPulling] = useState<string | null>(null)

  useEffect(() => {
    const serials = (selected?.barcodes ?? []).map(b => b.barcode).filter(b => identifyBarcode(b) === 'box_serial')
    if (!serials.length) { setBoxInfo({}); return }
    let live = true
    fetch(`/api/delivery/boxes?serials=${encodeURIComponent(serials.join(','))}`)
      .then(r => r.json())
      .then((d: unknown) => { if (live && d && typeof d === 'object') setBoxInfo(d as Record<string, LoggedBox>) })
      .catch(() => {})
    return () => { live = false }
  }, [selected?.id, selected?.barcodes])

  // One line that says what an item on the delivery is, for the list and the audit note.
  function describe(barcode: string): string {
    const info = boxInfo[barcode.toUpperCase()]
    if (info) return `Box ${info.box_number} · ${info.customer_name}${info.contents ? ` · ${info.contents}` : ''}`
    const l = barcodeLabel(barcode, pluMap)
    return `${l.primary}${l.secondary ? ` · ${l.secondary}` : ''}`
  }

  // Pull one item off a logged delivery: the record shrinks, the notes say
  // what came off and when, and a Load-Out-stamped box is back in the freezer.
  async function pullOff(d: DeliveryScan, barcode: string) {
    const what = describe(barcode)
    if (!window.confirm(`Pull this off the ${new Date(d.delivered_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} load?\n\n${what}\n\nThe delivery record and its packing slip will no longer include it.`)) return
    setPulling(barcode)
    const res = await fetch('/api/delivery/pull', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: d.id, barcodes: [barcode], labels: [what] }),
    }).catch(() => null)
    const j = await res?.json().catch(() => null)
    setPulling(null)
    if (!res?.ok || !j) { alert(`Could not pull it off: ${j?.error ?? 'network error'}`); return }
    const updated: DeliveryScan = { ...d, barcodes: j.barcodes, notes: j.notes }
    setSelected(updated)
    setDeliveries(prev => prev.map(x => x.id === updated.id ? updated : x))
  }

  const load = useCallback(async () => {
    const res = await fetch('/api/delivery')
    const data: DeliveryScan[] = await res.json()
    setDeliveries(data)
  }, [])

  useEffect(() => { load() }, [load])

  const filtered = deliveries.filter(d => filter === 'all' || d.status === filter)

  // Build pallets after the fact out of logged deliveries (Charlie,
  // 2026-09-24): a semi pallet often carries several customers, each logged
  // as its own delivery. Pick them, put each on a pallet, name where each
  // pallet is going; Save writes pallet + stop onto every line, and the signs
  // and per-pallet packing slip print across all of them.
  const [building,  setBuilding]  = useState(false)
  const [picks,     setPicks]     = useState<string[]>([])
  const [palletOfD, setPalletOfD] = useState<Record<string, number>>({})
  const [stops,     setStops]     = useState<string[]>([''])
  const [palletBusy, setPalletBusy] = useState(false)
  const [palletMsg,  setPalletMsg]  = useState('')

  const picked = picks.map(id => deliveries.find(d => d.id === id)).filter(Boolean) as DeliveryScan[]

  function togglePickD(d: DeliveryScan) {
    if (picks.includes(d.id)) { setPicks(prev => prev.filter(x => x !== d.id)); return }
    setPicks(prev => [...prev, d.id])
    // A delivery already on a pallet keeps it.
    const saved = d.barcodes?.find(l => l.pallet)
    if (saved?.pallet) {
      const n = saved.pallet
      setPalletOfD(prev => ({ ...prev, [d.id]: n }))
      setStops(prev => {
        const next = [...prev]
        while (next.length < n) next.push('')
        if (!next[n - 1] && saved.stop) next[n - 1] = saved.stop
        return next
      })
    }
    setPalletMsg('')
  }

  // Boxes a delivery put on the pallet — box labels plus anything typed in by
  // hand ("meat box 1"); loose packages off the scale and carcass tags aren't
  // boxes. The sign carries just this count (Charlie, 2026-09-24).
  function boxCount(d: DeliveryScan): number {
    return (d.barcodes ?? []).filter(l => {
      const t = identifyBarcode(l.barcode)
      return t !== 'ean13' && t !== 'carcass'
    }).length
  }

  const palletOfPick = (id: string) => palletOfD[id] ?? 1

  async function savePalletsD(): Promise<boolean> {
    setPalletBusy(true)
    let failed = 0
    const updated: DeliveryScan[] = []
    for (const d of picked) {
      const n = palletOfPick(d.id)
      const barcodes = (d.barcodes ?? []).map(l => ({ ...l, pallet: n, stop: (stops[n - 1] ?? '').trim() }))
      const res = await fetch('/api/delivery', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: d.id, barcodes }),
      }).catch(() => null)
      const j = await res?.json().catch(() => null)
      if (res?.ok && j?.id) updated.push(j); else failed++
    }
    setDeliveries(prev => prev.map(x => updated.find(u => u.id === x.id) ?? x))
    setPalletBusy(false)
    setPalletMsg(failed ? `⚠ ${failed} deliver${failed !== 1 ? 'ies' : 'y'} did not save — try again` : `✓ Pallets saved on ${updated.length} deliver${updated.length !== 1 ? 'ies' : 'y'}`)
    return !failed
  }

  function printPalletSignsD() {
    // Check-in date on the sign = the day the run was logged, shop clock.
    const out = stops.map((stop, i) => {
      const on = picked.filter(d => palletOfPick(d.id) === i + 1)
      return {
        n: i + 1, stop: stop.trim(),
        date: on[0] ? isoDate(new Date(on[0].delivered_at)) : undefined,
        orders: on.map(d => ({ c: d.customer, count: boxCount(d) })),
      }
    }).filter(p => p.orders.length)
    if (!out.length) return
    const allBaker = picked.every(d => d.destination === 'baker_storage')
    const load = { to: allBaker ? 'Baker Storage' : '', pallets: out }
    window.open(`/api/delivery/pallet-sign?load=${encodeURIComponent(JSON.stringify(load))}`, '_blank')
  }

  // The slip reads pallets off the saved lines, so save first.
  async function printPalletSlipsD() {
    if (!(await savePalletsD())) return
    window.open(`/api/delivery/packing-slip?id=${encodeURIComponent(picks.join(','))}`, '_blank')
  }

  async function markReviewed(d: DeliveryScan) {
    setMarking(true)
    const res = await fetch('/api/delivery', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: d.id, status: 'reviewed' }),
    })
    const updated = await res.json()
    setSelected(updated)
    setDeliveries(prev => prev.map(x => x.id === updated.id ? updated : x))
    setMarking(false)
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '340px 1fr', gap: '1.5rem', height: '100%' }}>
      {/* Left — list */}
      <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {/* Filter */}
        <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid rgba(166,120,90,0.2)', display: 'flex', gap: '0.4rem' }}>
          {(['all', 'pending', 'reviewed'] as LogFilter[]).map(f => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              style={{
                padding: '0.3rem 0.8rem', borderRadius: 99, border: 'none', cursor: 'pointer',
                fontSize: '0.75rem', fontWeight: 600, textTransform: 'capitalize',
                background: filter === f ? C.medBrown : 'rgba(255,255,255,0.05)',
                color: filter === f ? C.cream : C.lightBrown,
                transition: 'background 0.15s',
              }}
            >
              {f}
            </button>
          ))}
          <span style={{ marginLeft: 'auto', fontSize: '0.78rem', color: C.lightBrown, alignSelf: 'center' }}>
            {filtered.length}
          </span>
          <button onClick={() => { setBuilding(b => !b); setPalletMsg('') }}
            style={{ padding: '0.3rem 0.7rem', borderRadius: 99, cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600,
              border: `1px solid ${building ? C.tan : 'rgba(201,168,130,0.4)'}`,
              background: building ? C.tan : 'transparent', color: building ? C.dark : C.tan }}>
            🪧 {building ? 'Done' : 'Pallets'}
          </button>
        </div>

        <div style={{ overflowY: 'auto', flex: 1 }}>
          {filtered.length === 0 && (
            <p style={{ color: C.lightBrown, fontSize: '0.85rem', padding: '1.5rem', textAlign: 'center' }}>No deliveries found</p>
          )}
          {filtered.map(d => {
            // Build unique label list from barcodes (cuts, carcasses, boxes)
            const itemLabels: string[] = []
            for (const b of d.barcodes ?? []) {
              const lbl     = barcodeLabel(b.barcode, pluMap)
              const display = `${lbl.icon} ${lbl.primary}`
              if (!itemLabels.includes(display)) itemLabels.push(display)
            }
            const shown    = itemLabels.slice(0, 3)
            const overflow = itemLabels.length - shown.length
            return (
              <div
                key={d.id}
                onClick={() => building ? togglePickD(d) : setSelected(d)}
                style={{
                  padding: '1rem 1.25rem', borderBottom: '1px solid rgba(166,120,90,0.12)',
                  cursor: 'pointer', background: selected?.id === d.id ? 'rgba(166,120,90,0.12)' : 'transparent',
                  transition: 'background 0.15s',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.3rem' }}>
                  <span style={{ color: C.cream, fontWeight: 600, fontSize: '0.9rem' }}>
                    {building && <span style={{ color: picks.includes(d.id) ? C.green : C.lightBrown, marginRight: '0.4rem' }}>{picks.includes(d.id) ? '☑' : '☐'}</span>}
                    {d.customer}
                    {!building && d.barcodes?.some(l => l.pallet) && <span style={{ color: C.tan, fontSize: '0.72rem', marginLeft: '0.4rem' }}>🪧P{d.barcodes.find(l => l.pallet)!.pallet}</span>}
                  </span>
                  <StatusBadge status={d.status} />
                </div>
                <div style={{ fontSize: '0.78rem', color: C.tan }}>
                  {d.destination === 'baker_storage' && (
                    <span style={{ color: DEST_CFG.baker_storage.color, fontWeight: 700 }}>🚚 Baker · </span>
                  )}
                  {new Date(d.delivered_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  {d.driver ? ` · ${d.driver}` : ''}
                </div>
                {/* Cut names summary */}
                {shown.length > 0 ? (
                  <div style={{ fontSize: '0.74rem', color: C.lightBrown, marginTop: '0.25rem', lineHeight: 1.5 }}>
                    {shown.map((label, i) => (
                      <span key={label}>
                        <span style={{ color: C.tan }}>{label}</span>
                        {i < shown.length - 1 && <span style={{ color: 'rgba(166,120,90,0.4)' }}> · </span>}
                      </span>
                    ))}
                    {overflow > 0 && <span style={{ color: 'rgba(166,120,90,0.5)' }}> +{overflow} more</span>}
                  </div>
                ) : (
                  <div style={{ fontSize: '0.74rem', color: C.lightBrown, marginTop: '0.15rem' }}>
                    {d.barcodes?.length ?? 0} item{(d.barcodes?.length ?? 0) !== 1 ? 's' : ''}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* Right — detail */}
      <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '1.5rem', overflowY: 'auto' }}>
        {building ? (
          <div>
            <h3 style={{ color: C.cream, fontFamily: 'Georgia, serif', fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 0.35rem' }}>
              🪧 Build pallets
            </h3>
            <p style={{ color: C.lightBrown, fontSize: '0.8rem', margin: '0 0 1rem', lineHeight: 1.5 }}>
              Tick the deliveries on the left that rode together, put each on a pallet, and say where each pallet is going.
            </p>
            {palletMsg && (
              <div style={{ color: palletMsg.startsWith('⚠') ? C.yellow : C.green, fontSize: '0.84rem', marginBottom: '0.75rem' }}>{palletMsg}</div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginBottom: '1rem' }}>
              {stops.map((stop, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <span style={{ color: C.tan, fontWeight: 700, fontSize: '0.82rem', minWidth: 70 }}>
                    P{i + 1} · {picked.filter(d => palletOfPick(d.id) === i + 1).length}
                  </span>
                  <input
                    style={{ ...INPUT, padding: '0.4rem 0.6rem' }}
                    list="log-pallet-destinations"
                    value={stop}
                    onChange={e => { const v = e.target.value; setStops(prev => prev.map((x, j) => j === i ? v : x)) }}
                    placeholder="Destination — e.g. Baker Storage / US Foods"
                  />
                </div>
              ))}
              <datalist id="log-pallet-destinations">
                {[...new Set(['Baker Storage', 'Baker Storage / Customer pickup', 'Baker Storage / US Foods', ...stops.map(x => x.trim()).filter(Boolean)])].map(x => <option key={x} value={x} />)}
              </datalist>
              <button onClick={() => setStops(prev => [...prev, prev[prev.length - 1] ?? ''])}
                style={{ alignSelf: 'flex-start', background: 'none', border: '1px dashed rgba(166,120,90,0.5)', borderRadius: 3, color: C.lightBrown, cursor: 'pointer', fontSize: '0.78rem', padding: '0.3rem 0.7rem' }}>
                + Pallet
              </button>
            </div>

            {picked.length === 0 ? (
              <p style={{ color: C.lightBrown, fontSize: '0.85rem', textAlign: 'center', padding: '1.5rem' }}>← Tick deliveries to put them on pallets</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', marginBottom: '1rem' }}>
                {picked.map(d => (
                  <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(166,120,90,0.15)', borderRadius: 3, padding: '0.5rem 0.75rem' }}>
                    <select
                      value={palletOfPick(d.id)}
                      onChange={e => setPalletOfD(prev => ({ ...prev, [d.id]: Number(e.target.value) }))}
                      style={{ background: C.darkBrown, color: C.cream, border: '1px solid rgba(201,168,130,0.45)', borderRadius: 3, fontSize: '0.82rem', padding: '0.2rem 0.3rem', cursor: 'pointer' }}
                    >
                      {stops.map((_, j) => <option key={j} value={j + 1}>P{j + 1}</option>)}
                    </select>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ color: C.cream, fontWeight: 600, fontSize: '0.88rem' }}>{d.customer}</div>
                      <div style={{ color: C.lightBrown, fontSize: '0.74rem' }}>
                        {new Date(d.delivered_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · {boxCount(d)} box{boxCount(d) !== 1 ? 'es' : ''}
                        {d.destination === 'baker_storage' ? ' · 🚚 Baker' : ''}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {picked.length > 0 && (
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button onClick={() => savePalletsD()} disabled={palletBusy} style={{ ...BTN(C.green, C.dark), opacity: palletBusy ? 0.6 : 1 }}>
                  {palletBusy ? 'Saving…' : 'Save pallets'}
                </button>
                <button onClick={printPalletSignsD} style={{ ...BTN('transparent', C.tan), border: '1px solid rgba(201,168,130,0.45)' }}>
                  🪧 Pallet Signs
                </button>
                <button onClick={printPalletSlipsD} disabled={palletBusy} style={{ ...BTN('transparent', C.tan), border: '1px solid rgba(201,168,130,0.45)' }}>
                  🖨 Packing Slip per Pallet
                </button>
              </div>
            )}
          </div>
        ) : !selected ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '60%', color: C.lightBrown, fontSize: '0.9rem' }}>
            ← Select a delivery to view
          </div>
        ) : (
          <>
            {/* Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '1.5rem' }}>
              <div>
                <h2 style={{ fontFamily: 'Georgia, serif', color: C.cream, fontSize: '1.15rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', margin: '0 0 0.4rem' }}>
                  {selected.customer}
                </h2>
                <div style={{ fontSize: '0.82rem', color: C.tan }}>
                  {new Date(selected.delivered_at).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </div>
                {selected.driver && (
                  <div style={{ fontSize: '0.8rem', color: C.lightBrown, marginTop: '0.2rem' }}>Driver: {selected.driver}</div>
                )}
                <div style={{ marginTop: '0.45rem' }}>
                  <span style={{
                    fontSize: '0.72rem', fontWeight: 700, borderRadius: 99, padding: '3px 10px',
                    color: DEST_CFG[(selected.destination as Destination)] ? DEST_CFG[selected.destination as Destination].color : C.tan,
                    background: 'rgba(255,255,255,0.05)',
                  }}>
                    {(DEST_CFG[selected.destination as Destination] ?? DEST_CFG.customer).icon}{' '}
                    {(DEST_CFG[selected.destination as Destination] ?? DEST_CFG.customer).label}
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.5rem' }}>
                <StatusBadge status={selected.status} />
                {selected.status === 'pending' && (
                  <button style={BTN(C.green, C.dark)} onClick={() => markReviewed(selected)} disabled={marking}>
                    {marking ? 'Saving…' : '✓ Mark Reviewed'}
                  </button>
                )}
                <button style={{ ...BTN('transparent', C.tan), border: '1px solid rgba(201,168,130,0.45)' }}
                  onClick={() => window.open(`/api/delivery/packing-slip?id=${encodeURIComponent(selected.id)}`, '_blank')}>
                  🖨 Packing Slip
                </button>
              </div>
            </div>

            {selected.notes && (
              <div style={{ background: 'rgba(166,120,90,0.08)', border: '1px solid rgba(166,120,90,0.2)', borderRadius: 4, padding: '0.85rem 1.25rem', marginBottom: '1.25rem', fontSize: '0.85rem', color: C.tan, fontStyle: 'italic', whiteSpace: 'pre-wrap' }}>
                {selected.notes}
              </div>
            )}

            {/* Summary bar */}
            <div style={{ display: 'flex', gap: '1.5rem', padding: '0.85rem 1.25rem', background: 'rgba(255,255,255,0.04)', borderRadius: 4, marginBottom: '1.25rem' }}>
              <div style={{ textAlign: 'center' }}>
                <div style={{ fontSize: '1.6rem', fontWeight: 700, color: C.cream, lineHeight: 1 }}>{selected.barcodes?.length ?? 0}</div>
                <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.08em', marginTop: '0.2rem' }}>Items</div>
              </div>
            </div>

            {/* Sessions this run covered */}
            {(selected.session_refs?.length ?? 0) > 0 && (
              <div style={{ marginBottom: '1.25rem' }}>
                <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.5rem' }}>
                  Sessions on this run
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                  {selected.session_refs.map(r => (
                    <span key={`${r.customer_name}|${r.session_date}`}
                      style={{ background: 'rgba(201,168,130,0.12)', border: '1px solid rgba(201,168,130,0.3)', borderRadius: 3, padding: '0.3rem 0.6rem', fontSize: '0.78rem', color: C.tan }}>
                      {r.customer_name}
                      <span style={{ color: C.lightBrown }}> · {new Date(r.session_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Barcode list */}
            {(selected.barcodes?.length ?? 0) > 0 ? (
              <>
                <div style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '0.75rem' }}>
                  Scanned Items
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                  {selected.barcodes.map((b, i) => {
                    const label = barcodeLabel(b.barcode, pluMap)
                    const info  = boxInfo[b.barcode.toUpperCase()]
                    const primary   = info ? `Box ${info.box_number}` : label.primary
                    const secondary = info
                      ? [info.contents, info.weight_lbs > 0 ? `${info.weight_lbs.toFixed(1)} lb` : '', label.secondary].filter(Boolean).join(' · ')
                      : label.secondary
                    return (
                      <div key={i} style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(166,120,90,0.15)', borderRadius: 3, padding: '0.55rem 0.85rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0 }}>
                          <span style={{ fontSize: '1.15rem', lineHeight: 1 }}>{label.icon}</span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ color: C.cream, fontWeight: 600, fontSize: '0.88rem' }}>
                              {primary}
                              {secondary && <span style={{ color: C.tan, fontWeight: 400, marginLeft: '0.5rem', fontSize: '0.82rem' }}>{secondary}</span>}
                            </div>
                            <div style={{ fontFamily: 'monospace', color: C.lightBrown, fontSize: '0.7rem', marginTop: '0.1rem' }}>
                              {b.barcode}{info && info.customer_name !== selected.customer ? ` · ${info.customer_name}` : ''}
                            </div>
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexShrink: 0 }}>
                          <span style={{ fontSize: '0.72rem', color: C.lightBrown }}>
                            {new Date(b.scannedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                          </span>
                          <button onClick={() => pullOff(selected, b.barcode)} disabled={pulling !== null} title="Take this off the delivery record"
                            style={{ background: 'transparent', border: '1px solid rgba(229,62,62,0.4)', borderRadius: 3, color: '#e05555', fontSize: '0.7rem', padding: '0.2rem 0.55rem', cursor: 'pointer', opacity: pulling === b.barcode ? 0.5 : 1 }}>
                            {pulling === b.barcode ? 'Pulling…' : 'Pull off load'}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </>
            ) : (
              <p style={{ color: C.lightBrown, fontSize: '0.85rem', fontStyle: 'italic' }}>No barcodes recorded for this delivery.</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// SCHEDULE TAB — delivery runs the plant plans, before the truck is loaded
//
// Charlie (2026-08-25): "Can I make a delivery schedule so that it would show
// up on /calendar." Every other lane on the calendar comes off a date some page
// already carries; delivery had none, because the delivery log only ever
// recorded runs that had already happened. This is where the date comes from.
// ══════════════════════════════════════════════════════════════════════════════

interface Stop { customer: string; town: string; note: string }
interface DeliveryRun {
  id:           string
  run_date:     string
  route:        string
  driver:       string
  depart_time:  string | null
  stops:        Stop[]
  notes:        string
  status:       string
  odometer_out: number | null
  odometer_in:  number | null
}

const RUN_STATUS: Record<string, { label: string; color: string }> = {
  planned:   { label: 'Planned',     color: C.tan },
  out:       { label: 'On the road', color: C.blue },
  delivered: { label: 'Delivered',   color: C.green },
  cancelled: { label: 'Cancelled',   color: C.lightBrown },
}
const RUN_STATUSES = ['planned', 'out', 'delivered', 'cancelled'] as const

const emptyStop = (): Stop => ({ customer: '', town: '', note: '' })

const runDay = (iso: string) =>
  new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })

function ScheduleTab() {
  const [runs,    setRuns]    = useState<DeliveryRun[]>([])
  const [loading, setLoading] = useState(true)
  const [busy,    setBusy]    = useState('')
  const [adding,  setAdding]  = useState(false)
  // The run the form is editing, or null when it's scheduling a new one. A
  // scheduled run is a plan, and plans change — the driver, the day, a stop
  // that got added — so every field is editable, not just the status
  // (Charlie, 2026-09-09: "make this editable").
  const [editing, setEditing] = useState<DeliveryRun | null>(null)

  // The new-run form. Kept flat rather than in one object so a half-typed run
  // survives a re-render of the list behind it.
  // Odometer out and back. Two numbers off the dash that turn the fuel and
  // repair bills in QuickBooks into a cost per mile and per route (/exec
  // Freight) — nothing about who drove or how long they took.
  const [odoOut, setOdoOut] = useState('')
  const [odoIn,  setOdoIn]  = useState('')

  const [date,   setDate]   = useState('')
  const [route,  setRoute]  = useState('')
  const [driver, setDriver] = useState('')
  const [depart, setDepart] = useState('')
  const [notes,  setNotes]  = useState('')
  const [stops,  setStops]  = useState<Stop[]>([emptyStop()])

  const load = useCallback(() => {
    fetch('/api/delivery/runs?upcoming=1')
      .then(r => r.json())
      .then((d: unknown) => { if (Array.isArray(d)) setRuns(d as DeliveryRun[]) })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { load() }, [load])

  function resetForm() {
    setDate(''); setRoute(''); setDriver(''); setDepart(''); setNotes(''); setStops([emptyStop()])
    setOdoOut(''); setOdoIn('')
    setEditing(null)
  }

  // Load a run into the form. Same form as scheduling — the only difference is
  // that Save PATCHes the run instead of POSTing a new one.
  function startEdit(run: DeliveryRun) {
    setEditing(run)
    setDate(run.run_date)
    setRoute(run.route || '')
    setDriver(run.driver || '')
    setDepart(run.depart_time ? run.depart_time.slice(0, 5) : '')
    setNotes(run.notes || '')
    setOdoOut(run.odometer_out == null ? '' : String(run.odometer_out))
    setOdoIn(run.odometer_in == null ? '' : String(run.odometer_in))
    setStops(run.stops?.length ? run.stops.map(st => ({ customer: st.customer || '', town: st.town || '', note: st.note || '' })) : [emptyStop()])
    setAdding(true)
  }

  function closeForm() {
    resetForm()
    setAdding(false)
  }

  async function save() {
    if (!date || !route.trim()) return
    setBusy(editing ? editing.id : 'new')
    const payload = {
      run_date: date, route, driver, depart_time: depart, notes, stops,
      odometer_out: odoOut === '' ? null : Number(odoOut),
      odometer_in:  odoIn  === '' ? null : Number(odoIn),
    }
    const res = await fetch('/api/delivery/runs', {
      method: editing ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editing ? { id: editing.id, ...payload } : payload),
    })
    const j = await res.json().catch(() => ({}))
    setBusy('')
    if (j?.error) { alert(`Could not ${editing ? 'save' : 'schedule'} the run: ${j.error}`); return }
    closeForm()
    load()
  }

  async function setStatus(run: DeliveryRun, status: string) {
    setBusy(run.id)
    await fetch('/api/delivery/runs', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: run.id, status }),
    }).catch(() => {})
    setRuns(prev => prev.map(r => (r.id === run.id ? { ...r, status } : r)))
    setBusy('')
  }

  // Cancelling is the softer option — it keeps the run on the calendar, struck
  // through, so a driver who was told about it can see it was called off.
  async function remove(run: DeliveryRun) {
    if (!window.confirm(
      `Delete the ${runDay(run.run_date)} run to ${run.route || 'nowhere named'}?\n\n`
      + 'If it was called off, "Cancelled" keeps it on the calendar instead.'
    )) return
    setBusy(run.id)
    await fetch(`/api/delivery/runs?id=${run.id}`, { method: 'DELETE' }).catch(() => {})
    setRuns(prev => prev.filter(r => r.id !== run.id))
    setBusy('')
  }

  const todayISO = new Date().toLocaleDateString('en-CA')
  const upcoming = runs.filter(r => r.run_date >= todayISO)
  const past     = runs.filter(r => r.run_date <  todayISO)

  return (
    <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '1.5rem', overflowY: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.75rem' }}>
        <h3 style={{ color: C.cream, fontFamily: 'Georgia, serif', fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.06em', margin: 0 }}>
          🗓 Delivery Schedule
        </h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.9rem' }}>
          <Link href="/calendar" style={{ color: C.tan, fontSize: '0.78rem', textDecoration: 'none' }}>
            see it on the calendar →
          </Link>
          <button onClick={() => (adding ? closeForm() : setAdding(true))} style={{ ...BTN(adding ? C.medBrown : C.tan, adding ? C.cream : C.dark), padding: '0.4rem 1rem', fontSize: '0.8rem' }}>
            {adding ? 'Cancel' : '+ Schedule a Run'}
          </button>
        </div>
      </div>

      {adding && (
        <div style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(201,168,130,0.4)', borderRadius: 4, padding: '1.1rem', marginBottom: '1.25rem' }}>
          {editing && (
            <div style={{ color: C.tan, fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: '0.8rem' }}>
              ✎ Editing the {runDay(editing.run_date)} run{editing.route ? ` to ${editing.route}` : ''}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.9rem' }}>
            <div>
              <label style={LABEL}>Date *</label>
              <input type="date" value={date} onChange={e => setDate(e.target.value)} style={INPUT} />
            </div>
            <div>
              <label style={LABEL}>Route *</label>
              <input value={route} onChange={e => setRoute(e.target.value)} placeholder="Billings" style={INPUT} />
            </div>
            <div>
              <label style={LABEL}>Driver</label>
              <input value={driver} onChange={e => setDriver(e.target.value)} placeholder="Who is taking it" style={INPUT} />
            </div>
            <div>
              <label style={LABEL}>Leaves At</label>
              <input type="time" value={depart} onChange={e => setDepart(e.target.value)} style={INPUT} />
            </div>
            <div>
              <label style={LABEL}>Odometer Out</label>
              <input type="number" inputMode="decimal" value={odoOut} onChange={e => setOdoOut(e.target.value)} placeholder="Leaving the yard" style={INPUT} />
            </div>
            <div>
              <label style={LABEL}>Odometer Back</label>
              <input type="number" inputMode="decimal" value={odoIn} onChange={e => setOdoIn(e.target.value)} placeholder="Back at the shop" style={INPUT} />
            </div>
          </div>

          {/* Stops are names and towns, not boxes. A run gets planned before the
              product is packed, so there is nothing to scan yet — the barcodes
              come later, on Load Out. */}
          <div style={{ marginTop: '1rem' }}>
            <label style={LABEL}>Stops</label>
            {stops.map((st, i) => (
              <div key={i} style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.4rem' }}>
                <input value={st.customer} placeholder="Customer"
                  onChange={e => setStops(p => p.map((x, j) => (j === i ? { ...x, customer: e.target.value } : x)))}
                  style={{ ...INPUT, flex: 2 }} />
                <input value={st.town} placeholder="Town"
                  onChange={e => setStops(p => p.map((x, j) => (j === i ? { ...x, town: e.target.value } : x)))}
                  style={{ ...INPUT, flex: 1 }} />
                <input value={st.note} placeholder="Note (optional)"
                  onChange={e => setStops(p => p.map((x, j) => (j === i ? { ...x, note: e.target.value } : x)))}
                  style={{ ...INPUT, flex: 2 }} />
                <button onClick={() => setStops(p => (p.length === 1 ? [emptyStop()] : p.filter((_, j) => j !== i)))}
                  style={{ background: 'transparent', border: '1px solid rgba(166,120,90,0.35)', borderRadius: 3, color: C.lightBrown, cursor: 'pointer', padding: '0 0.7rem' }}>×</button>
              </div>
            ))}
            <button onClick={() => setStops(p => [...p, emptyStop()])}
              style={{ background: 'transparent', border: '1px dashed rgba(166,120,90,0.45)', borderRadius: 3, color: C.tan, cursor: 'pointer', fontSize: '0.78rem', padding: '0.35rem 0.9rem' }}>
              + Add a stop
            </button>
          </div>

          <div style={{ marginTop: '1rem' }}>
            <label style={LABEL}>Notes</label>
            <input value={notes} onChange={e => setNotes(e.target.value)} placeholder="Anything the driver needs to know" style={INPUT} />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1rem' }}>
            <button onClick={save} disabled={!date || !route.trim() || busy !== ''}
              style={{ ...BTN(C.green, C.dark), opacity: !date || !route.trim() || busy !== '' ? 0.5 : 1 }}>
              {busy !== '' ? 'Saving…' : editing ? 'Save Changes' : 'Schedule Run'}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ color: C.lightBrown, fontSize: '0.9rem', textAlign: 'center', padding: '3rem' }}>Loading…</div>
      ) : runs.length === 0 ? (
        <p style={{ color: C.lightBrown, fontSize: '0.88rem', textAlign: 'center', padding: '2.5rem 1rem', margin: 0 }}>
          No runs scheduled.<br />
          <span style={{ fontSize: '0.8rem' }}>Schedule one and it shows up on the Delivery lane of the calendar.</span>
        </p>
      ) : (
        <>
          <RunList runs={upcoming} busy={busy} onStatus={setStatus} onEdit={startEdit} onDelete={remove} empty="Nothing scheduled ahead." />
          {past.length > 0 && (
            <>
              <div style={{ color: C.lightBrown, fontSize: '0.68rem', fontWeight: 700, letterSpacing: '0.14em', margin: '1.4rem 0 0.5rem', borderBottom: '1px solid rgba(166,120,90,0.2)', paddingBottom: '0.2rem' }}>
                THE PAST WEEK
              </div>
              <RunList runs={past} busy={busy} onStatus={setStatus} onEdit={startEdit} onDelete={remove} empty="" />
            </>
          )}
        </>
      )}
    </div>
  )
}

function RunList({ runs, busy, onStatus, onEdit, onDelete, empty }: {
  runs: DeliveryRun[]; busy: string; empty: string
  onStatus: (r: DeliveryRun, status: string) => void
  onEdit:   (r: DeliveryRun) => void
  onDelete: (r: DeliveryRun) => void
}) {
  if (runs.length === 0) {
    return empty
      ? <p style={{ color: C.lightBrown, fontSize: '0.84rem', margin: '0.5rem 0 0' }}>{empty}</p>
      : null
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
      {runs.map(r => {
        const cfg  = RUN_STATUS[r.status] ?? RUN_STATUS.planned
        const done = r.status === 'delivered' || r.status === 'cancelled'
        return (
          <div key={r.id} style={{
            background: 'rgba(255,255,255,0.04)', border: `1px solid ${done ? 'rgba(166,120,90,0.18)' : 'rgba(201,168,130,0.35)'}`,
            borderLeft: `3px solid ${cfg.color}`, borderRadius: 4, padding: '0.75rem 1rem', opacity: done ? 0.7 : 1,
          }}>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0 }}>
                <span style={{ color: C.cream, fontWeight: 700, fontSize: '0.95rem' }}>
                  {runDay(r.run_date)} · {r.route || 'Route not named'}
                </span>
                <span style={{ color: C.lightBrown, fontSize: '0.78rem', marginLeft: '0.6rem' }}>
                  {[
                    r.depart_time ? `leaves ${r.depart_time.slice(0, 5)}` : '',
                    r.driver,
                    r.odometer_out != null && r.odometer_in != null ? `${Math.round(r.odometer_in - r.odometer_out)} miles` : '',
                  ].filter(Boolean).join(' · ')}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                <span style={{ color: cfg.color, fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                  {cfg.label}
                </span>
                {RUN_STATUSES.filter(st => st !== r.status).map(st => (
                  <button key={st} onClick={() => onStatus(r, st)} disabled={busy === r.id}
                    style={{ background: 'transparent', border: '1px solid rgba(166,120,90,0.35)', borderRadius: 3, color: C.lightBrown, fontSize: '0.68rem', padding: '0.15rem 0.5rem', cursor: 'pointer' }}>
                    {RUN_STATUS[st].label}
                  </button>
                ))}
                <button onClick={() => onEdit(r)} disabled={busy === r.id} title="Edit this run"
                  style={{ background: 'transparent', border: '1px solid rgba(201,168,130,0.45)', borderRadius: 3, color: C.tan, fontSize: '0.68rem', padding: '0.15rem 0.5rem', cursor: 'pointer' }}>
                  ✎ Edit
                </button>
                <button onClick={() => onDelete(r)} disabled={busy === r.id}
                  style={{ background: 'transparent', border: 'none', color: '#e05555', fontSize: '0.85rem', cursor: 'pointer' }}>×</button>
              </div>
            </div>
            {r.stops?.length > 0 && (
              <div style={{ marginTop: '0.45rem', display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                {r.stops.map((st, i) => (
                  <span key={i} title={st.note || undefined}
                    style={{ background: 'rgba(201,168,130,0.12)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 99, color: C.tan, fontSize: '0.72rem', padding: '0.1rem 0.6rem' }}>
                    {st.customer || st.town}{st.customer && st.town ? ` · ${st.town}` : ''}{st.note ? ' *' : ''}
                  </span>
                ))}
              </div>
            )}
            {r.notes && (
              <div style={{ color: C.lightBrown, fontSize: '0.76rem', marginTop: '0.4rem' }}>{r.notes}</div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// BAKER STORAGE TAB — what's on the shelf at Baker Storage (Billings) right now
// ══════════════════════════════════════════════════════════════════════════════
function BakerStorageTab() {
  const [sessions, setSessions] = useState<SessionLite[]>([])
  const [loading, setLoading]   = useState(true)
  const [busy, setBusy]         = useState('')

  const load = useCallback(() => {
    fetch('/api/processing/sessions')
      .then(r => r.json())
      .then((data: unknown) => {
        if (Array.isArray(data)) setSessions((data as SessionLite[]).filter(s => s.status === 'baker_storage'))
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { load() }, [load])

  // Oldest first — the top of this list is what's been billing storage longest.
  const inBaker = [...sessions].sort((a, b) => a.session_date.localeCompare(b.session_date))
  const totalWeight = inBaker.reduce((sum, s) => sum + (s.total_weight || 0), 0)
  const totalBoxes  = inBaker.reduce((sum, s) => sum + (s.box_count || 0), 0)

  // An add-on the customer ordered (bacon, brots, sticks) that never got
  // scanned holds the pickup the same way it holds the scanner: whoever hands
  // it over types their name and why, and it lands on the session notes
  // (Charlie, 2026-12-21). A failed read lets the pickup through - this is a
  // safeguard, not a lock on the door.
  async function addonNote(s: SessionLite): Promise<string | undefined | false> {
    try {
      const q = `customer_name=${encodeURIComponent(s.customer_name)}&date=${s.session_date}`
      const [card, scans] = await Promise.all([
        fetch(`/api/processing/expected?${q}`).then(r => r.json()),
        fetch(`/api/boxes/scans?${q}`).then(r => r.json()),
      ])
      if (!card?.found || !Array.isArray(scans)) return undefined
      const prev = s.notes ?? ''
      const letGo = prev.split('\n').filter(n => n.includes('Add-on short, let go by'))
      const shorts = shortAddons(addonStates(card.lines ?? [], scans, card.links ?? []), 'picked_up')
        .filter(a => !letGo.some(n => n.includes(a.label)))
      if (!shorts.length) return undefined
      const who = window.prompt(
        `ADD-ONS NOT PACKED for ${s.customer_name}:\n  • ${shorts.map(describeAddon).join('\n  • ')}\n\n` +
        `Cancel to hold the pickup. To hand it over anyway, type your name.`)
      if (who === null || !who.trim()) return false
      const why = window.prompt('Why is it going out short? (e.g. "office crediting the bacon", "customer cancelled the add-on")')
      if (why === null || !why.trim()) return false
      return appendNote(prev, addonOverrideNote(who, why, shorts))
    } catch { return undefined }
  }

  async function markPickedUp(s: SessionLite) {
    setBusy(sessionKey(s))
    const notes = await addonNote(s)
    if (notes === false) { setBusy(''); return }
    await fetch('/api/processing/sessions', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_name: s.customer_name, session_date: s.session_date, status: 'picked_up', ...(notes !== undefined ? { notes } : {}) }),
    })
    setSessions(prev => prev.filter(x => sessionKey(x) !== sessionKey(s)))
    setBusy('')
  }

  if (loading) {
    return <div style={{ color: C.lightBrown, fontSize: '0.9rem', textAlign: 'center', padding: '3rem' }}>Loading…</div>
  }

  return (
    <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '1.5rem', overflowY: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.75rem' }}>
        <h3 style={{ color: C.cream, fontFamily: 'Georgia, serif', fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.06em', margin: 0 }}>
          🚚 On the shelf at Baker Storage
        </h3>
        <div style={{ fontSize: '0.82rem', color: C.tan }}>
          {inBaker.length} customer{inBaker.length !== 1 ? 's' : ''} · {totalBoxes} box{totalBoxes !== 1 ? 'es' : ''}
          {totalWeight > 0 && ` · ${totalWeight.toFixed(1)} lbs`}
        </div>
      </div>

      {inBaker.length === 0 ? (
        <p style={{ color: C.lightBrown, fontSize: '0.88rem', textAlign: 'center', padding: '2.5rem 1rem', margin: 0 }}>
          Nothing in Baker Storage right now.<br />
          <span style={{ fontSize: '0.8rem' }}>Log a run on the New Delivery tab with destination “Baker Storage”.</span>
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {inBaker.map(s => {
            const d = daysSince(s.session_date)
            // A month on the shelf is a storage-fee line worth noticing.
            const aged = d >= 30
            return (
              <div key={sessionKey(s)} style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem',
                background: 'rgba(255,255,255,0.04)', border: `1px solid ${aged ? 'rgba(217,119,6,0.4)' : 'rgba(166,120,90,0.18)'}`,
                borderRadius: 4, padding: '0.75rem 1rem',
              }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: C.cream, fontWeight: 600, fontSize: '0.9rem' }}>{s.customer_name}</div>
                  <div style={{ color: C.lightBrown, fontSize: '0.76rem', marginTop: '0.15rem' }}>
                    packed {new Date(s.session_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                    {s.box_count > 0 && ` · ${s.box_count} box${s.box_count !== 1 ? 'es' : ''}`}
                    {s.total_weight > 0 && ` · ${s.total_weight.toFixed(1)} lbs`}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexShrink: 0 }}>
                  <span style={{ color: aged ? C.yellow : C.tan, fontWeight: 700, fontSize: '0.82rem' }}>
                    {d}d{aged && ' ⚠'}
                  </span>
                  <button
                    onClick={() => markPickedUp(s)}
                    disabled={busy === sessionKey(s)}
                    style={{ ...BTN(C.green, C.dark), padding: '0.4rem 0.9rem', fontSize: '0.78rem', opacity: busy === sessionKey(s) ? 0.5 : 1 }}
                  >
                    {busy === sessionKey(s) ? 'Saving…' : '📦 Picked Up'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {inBaker.length > 0 && (
        <p style={{ color: C.lightBrown, fontSize: '0.75rem', marginTop: '1.25rem', marginBottom: 0 }}>
          ⚠ = 30+ days on the shelf. These are the ones carrying a monthly storage fee.
        </p>
      )}
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// LOAD OUT TAB — the customer is at the dock; scan what goes in their truck
// ══════════════════════════════════════════════════════════════════════════════
interface LoadOutBox {
  id:               string
  serial_number:    string | null
  customer_name:    string
  pack_date:        string
  box_number:       number
  is_closed:        boolean
  total_weight_lbs: number | null
  box_label:        string | null
  picked_up_at:     string | null
  picked_up_by:     string | null
}

interface LoadOutSession {
  customer_name: string
  session_date:  string
  status:        string
  box_count:     number
  boxes: {
    id: string; serial_number: string | null; box_number: number
    is_closed: boolean; total_weight_lbs: number; picked_up_at: string | null
  }[]
}

type ScanFlash = { kind: 'ok' | 'warn' | 'err'; title: string; detail?: string }

// A hanging carcass on the load — the animal behind a scanned carcass tag.
interface LoadOutCarcass {
  code:           string
  harvest_log_id: string | null
  species:        string | null
  carcass_tag:    string | null
  producer:       string | null
  owner:          string | null
  harvest_date:   string | null
  kill_type:      string | null
  side:           'L' | 'R' | null
  weight_lbs:     number | null
  status:         string | null
}

function LoadOutTab({ onSaved }: { onSaved: () => void }) {
  const scanRef = useRef<HTMLInputElement>(null)
  const [scanInput, setScanInput] = useState('')
  const [looking,   setLooking]   = useState(false)
  const [releasing, setReleasing] = useState(false)

  const [releasedBy, setReleasedBy] = useState('')
  const [notes,      setNotes]      = useState('')

  // Boxes on the truck, in scan order, plus a live snapshot of each box's session.
  const [scanned,  setScanned]  = useState<{ box: LoadOutBox; scannedAt: string }[]>([])
  const [sessions, setSessions] = useState<Record<string, LoadOutSession>>({})
  // Carcasses ride alongside the boxes — same load, no session behind them.
  const [carcasses, setCarcasses] = useState<{ carcass: LoadOutCarcass; scannedAt: string }[]>([])
  const [flash,    setFlash]    = useState<ScanFlash | null>(null)
  const [done,     setDone]     = useState<ScanFlash | null>(null)
  // The delivery_scans row the last Release wrote — the packing slip prints
  // off it (Charlie, 2026-09-09: "a packing slip ... after they are scanned in").
  const [lastDeliveryId, setLastDeliveryId] = useState<string | null>(null)
  // A box whose big label isn't on yet can still go on the count, checked on
  // by hand off its order card (Charlie, 2026-09-23). byHand remembers which,
  // so the release notes say so; pinned is an order pulled up without a scan.
  const [byHand,  setByHand]  = useState<Set<string>>(new Set())
  const [pinned,  setPinned]  = useState<string[]>([])
  const [freezer, setFreezer] = useState<SessionLite[]>([])
  const [orderQuery, setOrderQuery] = useState('')

  const orderMatches = matchOrders(freezer, orderQuery)

  useEffect(() => { fetchFreezerOrders().then(setFreezer) }, [])

  async function pullUpOrder(key: string) {
    const s = freezer.find(x => sessionKey(x) === key)
    if (!s) return
    if (sessions[key]) { setPinned(prev => prev.includes(key) ? prev : [...prev, key]); return }
    const res = await fetch(`/api/delivery/loadout?customer=${encodeURIComponent(s.customer_name)}&date=${s.session_date}`).catch(() => null)
    const data = await res?.json().catch(() => null)
    if (!res?.ok || !data?.session) { say({ kind: 'err', title: 'Could not load that order', detail: s.customer_name }, 6000); return }
    setSessions(prev => ({ ...prev, [key]: data.session as LoadOutSession }))
    setPinned(prev => prev.includes(key) ? prev : [...prev, key])
    scanRef.current?.focus()
  }

  function checkInByHand(sess: LoadOutSession, b: LoadOutSession['boxes'][number]) {
    if (scanned.some(s => s.box.id === b.id)) return
    const box: LoadOutBox = {
      id: b.id, serial_number: b.serial_number, customer_name: sess.customer_name, pack_date: sess.session_date,
      box_number: b.box_number, is_closed: b.is_closed, total_weight_lbs: b.total_weight_lbs,
      box_label: null, picked_up_at: b.picked_up_at, picked_up_by: null,
    }
    setScanned(prev => [...prev, { box, scannedAt: new Date().toISOString() }])
    setPalletOfBox(prev => ({ ...prev, [box.id]: activePallet }))
    setByHand(prev => new Set(prev).add(b.id))
    say({ kind: 'ok', title: `Box ${b.box_number} · ${sess.customer_name} — checked on by hand`, detail: 'No box label scanned; the release notes will say so.' })
    scanRef.current?.focus()
  }

  // Where the load is going, and the pallets it's built on (Charlie,
  // 2026-09-24). Several small orders share a pallet on a semi run and each
  // pallet drops at one stop, so a box goes onto whichever pallet is ACTIVE
  // when it's scanned or checked on; the sign names the stop and every
  // customer on the pallet, and Release saves pallet + stop on each box line.
  const [destination,  setDestination]  = useState<Destination>('customer')
  const [pallets,      setPallets]      = useState<{ stop: string }[]>([{ stop: '' }])
  const [activePallet, setActivePallet] = useState(1)
  const [palletOfBox,  setPalletOfBox]  = useState<Record<string, number>>({})
  // Today's scheduled run, so a pallet's stop is a tap, not typing.
  const [runStops, setRunStops] = useState<string[]>([])
  useEffect(() => {
    const today = new Date().toLocaleDateString('en-CA')
    fetch('/api/delivery/runs?upcoming=1').then(r => r.json()).then((runs: unknown) => {
      if (!Array.isArray(runs)) return
      const stops = (runs as { run_date: string; stops?: { customer?: string; town?: string }[] }[])
        .filter(r => r.run_date === today)
        .flatMap(r => r.stops ?? [])
        .map(st => [st.customer, st.town].filter(Boolean).join(', '))
        .filter(Boolean)
      setRunStops([...new Set(stops)])
    }).catch(() => {})
  }, [])

  const palletNo = (boxId: string) => palletOfBox[boxId] ?? 1

  function newPallet() {
    setPallets(prev => [...prev, { stop: prev[prev.length - 1]?.stop ?? '' }])
    setActivePallet(pallets.length + 1)
    scanRef.current?.focus()
  }

  // One sheet per pallet with anything on it: its stop, then each order's
  // boxes riding on that pallet.
  function printPalletSigns() {
    const out = pallets.map((p, i) => {
      const n = i + 1
      const orders = new Map<string, { c: string; d: string; b: number[] }>()
      for (const s of scanned) {
        if (palletNo(s.box.id) !== n) continue
        const k = sessionKey({ customer_name: s.box.customer_name, session_date: s.box.pack_date })
        const o = orders.get(k) ?? { c: s.box.customer_name, d: s.box.pack_date, b: [] }
        o.b.push(s.box.box_number)
        orders.set(k, o)
      }
      return { n, stop: p.stop.trim(), orders: [...orders.values()] }
    }).filter(p => p.orders.length)
    if (!out.length) return
    // Release happens at the dock as the sign prints, so check-in is today.
    const load = { to: destination === 'baker_storage' ? 'Baker Storage' : '', date: isoDate(), pallets: out }
    window.open(`/api/delivery/pallet-sign?load=${encodeURIComponent(JSON.stringify(load))}`, '_blank')
  }

  // Before Release the slip is a preview of what's scanned; after, it's the record.
  function openPackingSlip() {
    if (lastDeliveryId && scanned.length === 0 && carcasses.length === 0) {
      window.open(`/api/delivery/packing-slip?id=${encodeURIComponent(lastDeliveryId)}`, '_blank')
      return
    }
    const p = new URLSearchParams({ serials: scanned.map(s => s.box.serial_number).filter(Boolean).join(',') })
    if (carcasses.length) p.set('barcodes', carcasses.map(c => c.carcass.code).join(','))
    if (releasedBy.trim()) p.set('driver', releasedBy.trim())
    if (notes.trim())      p.set('notes',  notes.trim())
    // A page per pallet, same as the saved delivery will print.
    const slipPallets = pallets.map((pl, i) => ({
      n: i + 1, stop: pl.stop.trim(),
      serials: scanned.filter(x => palletNo(x.box.id) === i + 1 && x.box.serial_number).map(x => x.box.serial_number!),
    })).filter(pl => pl.serials.length)
    if (slipPallets.length > 1 || slipPallets[0]?.stop) p.set('pallets', JSON.stringify(slipPallets))
    window.open(`/api/delivery/packing-slip?${p}`, '_blank')
  }

  // The gun fires into whatever has focus — keep that the scan box.
  useEffect(() => { scanRef.current?.focus() }, [])

  function say(f: ScanFlash, ms = 4000) {
    setFlash(f)
    setTimeout(() => setFlash(cur => (cur === f ? null : cur)), ms)
  }

  async function handleScan(raw: string) {
    const serial = raw.trim().toUpperCase()
    setScanInput('')
    if (!serial) return

    if (scanned.some(s => (s.box.serial_number ?? '').toUpperCase() === serial)) {
      say({ kind: 'warn', title: 'Already on this load', detail: serial })
      return
    }

    // A carcass tag, not a box label — the customer is taking the animal
    // hanging (Charlie, 2026-09-11).
    if (identifyBarcode(serial) === 'carcass') {
      await scanCarcass(serial)
      return
    }

    setLooking(true)
    let res: Response
    try {
      res = await fetch(`/api/delivery/loadout?serial=${encodeURIComponent(serial)}`)
    } catch {
      setLooking(false)
      say({ kind: 'err', title: 'Lookup failed — check the connection', detail: serial }, 6000)
      return
    }
    const data = await res.json().catch(() => null)
    setLooking(false)

    if (!res.ok) {
      const why = data?.error === 'not_a_box_label'
        ? "That's not a CMC box label"
        : data?.error === 'box_not_found'
          ? 'No box with that serial'
          : (data?.error ?? 'Lookup failed')
      say({ kind: 'err', title: why, detail: serial }, 6000)
      return
    }

    const box     = data.box     as LoadOutBox
    const session = data.session as LoadOutSession

    setSessions(prev => ({ ...prev, [sessionKey({ customer_name: session.customer_name, session_date: session.session_date })]: session }))
    setScanned(prev => [...prev, { box, scannedAt: new Date().toISOString() }])
    setPalletOfBox(prev => ({ ...prev, [box.id]: activePallet }))

    if (box.picked_up_at) {
      say({
        kind: 'warn',
        title: `Box ${box.box_number} · ${box.customer_name} — already picked up`,
        detail: `Went out ${new Date(box.picked_up_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}${box.picked_up_by ? ` by ${box.picked_up_by}` : ''} — leave it on if that was a mistake.`,
      }, 8000)
    } else {
      say({
        kind: 'ok',
        title: `Box ${box.box_number} · ${box.customer_name}`,
        detail: `${session.boxes.filter(b => b.picked_up_at).length + 1} of ${session.box_count} boxes accounted for`,
      })
    }
    scanRef.current?.focus()
  }

  async function scanCarcass(code: string) {
    if (carcasses.some(c => c.carcass.code === code)) {
      say({ kind: 'warn', title: 'Already on this load', detail: code })
      return
    }
    setLooking(true)
    let res: Response
    try {
      res = await fetch(`/api/delivery/carcass?code=${encodeURIComponent(code)}`)
    } catch {
      setLooking(false)
      say({ kind: 'err', title: 'Lookup failed — check the connection', detail: code }, 6000)
      return
    }
    const data = await res.json().catch(() => null)
    setLooking(false)

    if (!res.ok) {
      say({
        kind: 'err',
        title: data?.error === 'carcass_not_found' ? 'No animal with that tag' : 'Not a carcass tag',
        detail: code,
      }, 6000)
      return
    }

    const carcass = data.carcass as LoadOutCarcass
    setCarcasses(prev => [...prev, { carcass, scannedAt: new Date().toISOString() }])
    // An animal that already left, or one that went to the cut floor, is worth
    // a second look before it goes on the truck again.
    const odd = carcass.status && carcass.status !== 'chilling' && carcass.status !== 'complete'
    say({
      kind: odd ? 'warn' : 'ok',
      title: `${carcass.species ?? 'Carcass'} · Tag ${carcass.carcass_tag ?? '—'}${carcass.side ? ` ${carcass.side} half` : ''}`,
      detail: [
        carcass.weight_lbs != null ? `${carcass.weight_lbs.toFixed(1)} lb hanging` : 'no hanging weight on record',
        carcass.owner ?? carcass.producer ?? '',
        odd ? `rail says "${carcass.status}"` : '',
      ].filter(Boolean).join(' · '),
    }, odd ? 8000 : 4000)
    scanRef.current?.focus()
  }

  function removeScan(id: string) {
    setScanned(prev => prev.filter(s => s.box.id !== id))
    setByHand(prev => { const n = new Set(prev); n.delete(id); return n })
    scanRef.current?.focus()
  }

  function removeCarcass(code: string) {
    setCarcasses(prev => prev.filter(c => c.carcass.code !== code))
    scanRef.current?.focus()
  }

  function clearAll() {
    setScanned([])
    setSessions({})
    setCarcasses([])
    setByHand(new Set())
    setPinned([])
    setPalletOfBox({})
    setPallets([{ stop: '' }])
    setActivePallet(1)
    setFlash(null)
    scanRef.current?.focus()
  }

  // One card per session on the load, in the order they were first scanned.
  const cards = (() => {
    const order: string[] = [...pinned]
    for (const s of scanned) {
      const k = sessionKey({ customer_name: s.box.customer_name, session_date: s.box.pack_date })
      if (!order.includes(k)) order.push(k)
    }
    return order.map(k => {
      const sess       = sessions[k]
      const onThisLoad = scanned.filter(s => sessionKey({ customer_name: s.box.customer_name, session_date: s.box.pack_date }) === k)
      const scannedIds = new Set(onThisLoad.map(s => s.box.id))
      // What's left in the freezer once this load drives off.
      const remaining  = (sess?.boxes ?? []).filter(b => !b.picked_up_at && !scannedIds.has(b.id))
      const weight     = onThisLoad.reduce((sum, s) => sum + (Number(s.box.total_weight_lbs) || 0), 0)
      return { key: k, sess, onThisLoad, scannedIds, remaining, weight }
    })
  })()

  const carcassWeight = carcasses.reduce((sum, c) => sum + (Number(c.carcass.weight_lbs) || 0), 0)
  const totalWeight = scanned.reduce((sum, s) => sum + (Number(s.box.total_weight_lbs) || 0), 0) + carcassWeight
  const freshBoxes  = scanned.filter(s => !s.box.picked_up_at).length
  const canRelease  = (scanned.length > 0 || carcasses.length > 0) && !!releasedBy.trim()

  async function release() {
    if (!canRelease) return
    setReleasing(true)
    const handLines = scanned.filter(s => byHand.has(s.box.id))
      .map(s => `${s.box.customer_name} box ${s.box.box_number}`)
    const handNote = handLines.length ? `Checked on by hand, no box label: ${handLines.join(', ')}` : ''
    let res: Response
    try {
      res = await fetch('/api/delivery/loadout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          released_by: releasedBy.trim(),
          destination,
          // Which pallet (and stop) each box rode on, saved on its manifest line.
          pallet_of: Object.fromEntries(scanned.filter(s => s.box.serial_number).map(s => {
            const n = palletNo(s.box.id)
            return [s.box.serial_number!.toUpperCase(), { pallet: n, stop: pallets[n - 1]?.stop.trim() ?? '' }]
          })),
          notes: [notes.trim(), handNote].filter(Boolean).join('\n'),
          serials: scanned.map(s => s.box.serial_number).filter(Boolean),
          carcass_codes: carcasses.map(c => c.carcass.code),
        }),
      })
    } catch {
      setReleasing(false)
      say({ kind: 'err', title: 'Release failed — check the connection' }, 8000)
      return
    }
    const data = await res.json().catch(() => null)
    setReleasing(false)

    if (!res.ok) {
      say({ kind: 'err', title: `Release failed — ${data?.error ?? 'try again'}` }, 8000)
      return
    }

    const closed  = (data.sessions_closed  ?? []) as { customer_name: string }[]
    const partial = (data.sessions_partial ?? []) as { customer_name: string; remaining: number }[]
    setLastDeliveryId((data.delivery?.id as string | undefined) ?? null)
    // Leaving boxes behind is a normal pickup, not a problem — report it plainly.
    const carcassCount = (data.carcasses ?? []).length as number
    setDone({
      kind: 'ok',
      title: [
        `✓ ${data.boxes_picked_up} box${data.boxes_picked_up !== 1 ? 'es' : ''}`,
        carcassCount ? `${carcassCount} carcass${carcassCount !== 1 ? 'es' : ''}` : '',
      ].filter(Boolean).join(' + ') + ` released to ${releasedBy.trim()}`,
      detail: [
        closed.length  ? `Marked picked up: ${closed.map(c => c.customer_name).join(', ')}` : '',
        partial.length ? `Still in the freezer: ${partial.map(p => `${p.customer_name} (${p.remaining} box${p.remaining !== 1 ? 'es' : ''})`).join(', ')}` : '',
        carcassCount ? `Off the rail: ${(data.carcasses as { carcass_tag: string | null }[]).map(c => `Tag ${c.carcass_tag ?? '—'}`).join(', ')}` : '',
      ].filter(Boolean).join(' · '),
    })
    setScanned([])
    setSessions({})
    setCarcasses([])
    setByHand(new Set())
    setPinned([])
    setPalletOfBox({})
    setPallets([{ stop: '' }])
    setActivePallet(1)
    setNotes('')
    onSaved()
    scanRef.current?.focus()
    setTimeout(() => setDone(null), 12000)
  }

  const flashCfg = (k: ScanFlash['kind']) =>
    k === 'ok'   ? { bg: 'rgba(76,175,80,0.16)',  bd: 'rgba(76,175,80,0.45)',  fg: C.green }
  : k === 'warn' ? { bg: 'rgba(217,119,6,0.16)',  bd: 'rgba(217,119,6,0.45)',  fg: C.yellow }
  :                { bg: 'rgba(229,62,62,0.16)',  bd: 'rgba(229,62,62,0.45)',  fg: C.red }

  // A click on anything that isn't a field or a button hands the gun back to
  // the scan box — otherwise the next scan lands in Notes and nobody notices.
  function reclaimFocus(e: React.MouseEvent) {
    const t = e.target as HTMLElement
    if (t.closest('input, textarea, button, a, select')) return
    scanRef.current?.focus()
  }

  return (
    <div onClick={reclaimFocus} style={{ display: 'grid', gridTemplateColumns: '380px 1fr', gap: '1.5rem', height: '100%' }}>
      {/* Left — who's taking it, and the scan gun */}
      <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '1.5rem', overflowY: 'auto' }}>
        <h3 style={{ color: C.cream, fontFamily: 'Georgia, serif', fontSize: '1rem', textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 0.35rem' }}>
          Load Out
        </h3>
        <p style={{ color: C.lightBrown, fontSize: '0.78rem', margin: '0 0 1.25rem', lineHeight: 1.5 }}>
          Scan every box as it goes in the customer&rsquo;s vehicle &mdash; or a carcass tag if they&rsquo;re taking the
          animal hanging. Releasing moves them out of the freezer and marks the order picked up.
        </p>

        {done && (() => {
          const c = flashCfg(done.kind)
          return (
            <div style={{ background: c.bg, border: `1px solid ${c.bd}`, borderRadius: 4, padding: '0.85rem 1rem', marginBottom: '1rem' }}>
              <div style={{ color: c.fg, fontSize: '0.88rem', fontWeight: 700 }}>{done.title}</div>
              {done.detail && <div style={{ color: C.tan, fontSize: '0.78rem', marginTop: '0.3rem', lineHeight: 1.5 }}>{done.detail}</div>}
              {lastDeliveryId && (
                <button onClick={openPackingSlip} style={{ ...BTN(C.tan, C.dark), marginTop: '0.6rem', padding: '0.45rem 0.9rem', fontSize: '0.8rem' }}>
                  🖨 Print Packing Slip
                </button>
              )}
            </div>
          )
        })()}

        {/* Pallets — every scan or check-on lands on the ACTIVE one */}
        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Building pallet</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginBottom: '0.4rem' }}>
            {pallets.map((p, i) => {
              const n = i + 1
              const on = n === activePallet
              const count = scanned.filter(x => palletNo(x.box.id) === n).length
              return (
                <button key={n} onClick={() => { setActivePallet(n); scanRef.current?.focus() }} style={{
                  borderRadius: 3, padding: '0.35rem 0.6rem', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer',
                  background: on ? C.tan : 'transparent', color: on ? C.dark : C.tan,
                  border: `1px solid ${on ? C.tan : 'rgba(201,168,130,0.45)'}`,
                }} title={p.stop || 'No destination yet'}>
                  P{n} · {count}
                </button>
              )
            })}
            <button onClick={newPallet} style={{ borderRadius: 3, padding: '0.35rem 0.6rem', fontSize: '0.8rem', cursor: 'pointer', background: 'transparent', color: C.lightBrown, border: '1px dashed rgba(166,120,90,0.5)' }}>
              + New pallet
            </button>
          </div>
          <input
            style={INPUT}
            list="pallet-destinations"
            value={pallets[activePallet - 1]?.stop ?? ''}
            onChange={e => { const v = e.target.value; setPallets(prev => prev.map((p, i) => i === activePallet - 1 ? { stop: v } : p)) }}
            placeholder={`Pallet ${activePallet} destination — e.g. Baker Storage / US Foods`}
            autoComplete="off"
          />
          <datalist id="pallet-destinations">
            {[...new Set([...runStops, 'Baker Storage', 'Baker Storage / Customer pickup', 'Baker Storage / US Foods', ...pallets.map(p => p.stop.trim()).filter(Boolean)])].map(d => <option key={d} value={d} />)}
          </datalist>
        </div>

        {/* Scan field — big, monospace, always the focus target */}
        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Scan Box Label or Carcass Tag *</label>
          <input
            ref={scanRef}
            style={{ ...INPUT, fontFamily: 'monospace', fontSize: '1.15rem', padding: '0.7rem 0.75rem', letterSpacing: '0.05em' }}
            value={scanInput}
            onChange={e => setScanInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleScan(scanInput) } }}
            // The gun fires into whatever has focus, so the scan box takes it
            // back whenever nothing else on the page actually wants it — but
            // never steals it from the name or notes field mid-typing.
            onBlur={e => {
              const next = e.relatedTarget as HTMLElement | null
              if (next && ['INPUT', 'TEXTAREA', 'BUTTON', 'SELECT', 'A'].includes(next.tagName)) return
              setTimeout(() => scanRef.current?.focus(), 120)
            }}
            placeholder={looking ? 'Looking up…' : 'CMC260724373E'}
            autoComplete="off"
            spellCheck={false}
          />
          <div style={{ fontSize: '0.74rem', color: C.lightBrown, marginTop: '0.3rem' }}>
            The serial under the barcode on every CMC box label &mdash; or the tag on a hanging carcass.
          </div>
        </div>

        {/* No big label on the box yet — pull the order up and check boxes on by hand */}
        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>No box label yet? Pull up the order</label>
          <input
            style={INPUT}
            value={orderQuery}
            onChange={e => setOrderQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && orderMatches.length) { e.preventDefault(); pullUpOrder(sessionKey(orderMatches[0])); setOrderQuery('') }
              if (e.key === 'Escape') setOrderQuery('')
            }}
            placeholder={`Search ${freezer.length} orders in the freezer…`}
            autoComplete="off"
            spellCheck={false}
          />
          {orderQuery.trim() && (
            <div style={{ border: '1px solid rgba(166,120,90,0.35)', borderTop: 'none', borderRadius: '0 0 3px 3px', maxHeight: 260, overflowY: 'auto' }}>
              {orderMatches.length === 0 && (
                <div style={{ padding: '0.5rem 0.75rem', color: C.lightBrown, fontSize: '0.8rem' }}>No order in the freezer matches.</div>
              )}
              {orderMatches.map(s => (
                <button
                  key={sessionKey(s)}
                  onClick={() => { pullUpOrder(sessionKey(s)); setOrderQuery('') }}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: 'rgba(255,255,255,0.03)', border: 'none', borderBottom: '1px solid rgba(166,120,90,0.12)', padding: '0.5rem 0.75rem', cursor: 'pointer', color: C.cream, fontSize: '0.84rem' }}
                >
                  {s.customer_name}
                  <span style={{ color: C.lightBrown, fontSize: '0.76rem' }}>
                    {' '}· packed {new Date(s.session_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · {s.box_count} box{s.box_count !== 1 ? 'es' : ''}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div style={{ fontSize: '0.74rem', color: C.lightBrown, marginTop: '0.3rem' }}>
            Then tap <b>✋ Check on</b> beside each box going out.
          </div>
        </div>

        {/* Last scan result — readable from across the dock */}
        {flash && (() => {
          const c = flashCfg(flash.kind)
          return (
            <div style={{ background: c.bg, border: `1px solid ${c.bd}`, borderRadius: 4, padding: '0.75rem 1rem', marginBottom: '0.9rem' }}>
              <div style={{ color: c.fg, fontSize: '0.92rem', fontWeight: 700 }}>
                {flash.kind === 'ok' ? '✓ ' : flash.kind === 'warn' ? '⚠ ' : '✕ '}{flash.title}
              </div>
              {flash.detail && <div style={{ color: C.tan, fontSize: '0.78rem', marginTop: '0.25rem', lineHeight: 1.45 }}>{flash.detail}</div>}
            </div>
          )
        })()}

        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Going to</label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {(['customer', 'baker_storage'] as Destination[]).map(d => (
              <button key={d} onClick={() => setDestination(d)} style={{
                flex: 1, padding: '0.5rem', borderRadius: 3, cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600,
                background: destination === d ? DEST_CFG[d].color : 'transparent',
                color: destination === d ? C.dark : C.tan,
                border: `1px solid ${destination === d ? DEST_CFG[d].color : 'rgba(166,120,90,0.35)'}`,
              }}>
                {DEST_CFG[d].icon} {DEST_CFG[d].label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ marginBottom: '0.9rem' }}>
          <label style={LABEL}>Released By *</label>
          <input style={INPUT} value={releasedBy} onChange={e => setReleasedBy(e.target.value)} placeholder="Who handed it over" />
        </div>

        <div style={{ marginBottom: '1rem' }}>
          <label style={LABEL}>Notes</label>
          <textarea style={{ ...INPUT, height: 64, resize: 'vertical' }} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Who picked up, anything short, etc." />
        </div>

        <button
          style={{ ...BTN(canRelease ? C.green : C.medBrown, canRelease ? C.dark : C.cream), width: '100%', padding: '0.75rem', fontSize: '0.92rem', opacity: canRelease ? 1 : 0.55 }}
          onClick={release}
          disabled={releasing || !canRelease}
        >
          {releasing ? 'Releasing…' : carcasses.length && !scanned.length
            ? `🐄 Release ${carcasses.length} Carcass${carcasses.length !== 1 ? 'es' : ''} to Customer`
            : `📦 Release ${scanned.length || ''} Box${scanned.length !== 1 ? 'es' : ''}${carcasses.length ? ` + ${carcasses.length} Carcass${carcasses.length !== 1 ? 'es' : ''}` : ''} to ${destination === 'baker_storage' ? 'Baker Storage' : 'Customer'}`}
        </button>
        {(scanned.length > 0 || carcasses.length > 0) && !releasedBy.trim() && (
          <div style={{ color: C.yellow, fontSize: '0.76rem', marginTop: '0.5rem', textAlign: 'center' }}>
            Enter who&rsquo;s releasing it first.
          </div>
        )}
        {cards.length > 0 && (() => {
          const n = new Set(scanned.map(x => palletNo(x.box.id))).size
          if (!n) return null
          return (
            <button onClick={printPalletSigns}
              style={{ ...BTN('transparent', C.tan), width: '100%', padding: '0.55rem', fontSize: '0.82rem', marginTop: '0.6rem', border: '1px solid rgba(201,168,130,0.45)' }}>
              🪧 Print Pallet Signs ({n} pallet{n !== 1 ? 's' : ''})
            </button>
          )
        })()}
        {(scanned.length > 0 || carcasses.length > 0) && (
          <button onClick={openPackingSlip}
            style={{ ...BTN('transparent', C.tan), width: '100%', padding: '0.55rem', fontSize: '0.82rem', marginTop: '0.6rem', border: '1px solid rgba(201,168,130,0.45)' }}>
            🖨 Packing Slip for {[
              scanned.length ? `${scanned.length} box${scanned.length !== 1 ? 'es' : ''}` : '',
              carcasses.length ? `${carcasses.length} carcass${carcasses.length !== 1 ? 'es' : ''}` : '',
            ].filter(Boolean).join(' + ')}
          </button>
        )}
      </div>

      {/* Right — the load, grouped by order */}
      <div style={{ background: C.dark, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid rgba(166,120,90,0.2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: '0.72rem', color: C.lightBrown, textTransform: 'uppercase', letterSpacing: '0.12em' }}>
            On the truck
          </span>
          <span style={{ fontSize: '0.82rem', color: C.tan }}>
            {scanned.length} box{scanned.length !== 1 ? 'es' : ''}
            {carcasses.length > 0 && ` · ${carcasses.length} carcass${carcasses.length !== 1 ? 'es' : ''}`}
            {totalWeight > 0 && ` · ${totalWeight.toFixed(1)} lbs`}
          </span>
        </div>

        <div style={{ overflowY: 'auto', flex: 1, padding: cards.length || carcasses.length ? '0.85rem 1.25rem' : 0 }}>
          {cards.length === 0 && carcasses.length === 0 && (
            <p style={{ color: C.lightBrown, fontSize: '0.88rem', padding: '2.5rem 1.5rem', textAlign: 'center', lineHeight: 1.6 }}>
              Nothing scanned yet.<br />
              <span style={{ fontSize: '0.8rem' }}>Pull the trigger on the first box — the order it belongs to appears here.</span>
            </p>
          )}

          {/* Hanging carcasses — one card, since there's no session to group
              them under. Weight is the hanging weight off the kill floor. */}
          {carcasses.length > 0 && (
            <div style={{
              border: '1px solid rgba(201,168,130,0.4)', borderRadius: 4, marginBottom: '0.85rem',
              overflow: 'hidden', background: 'rgba(255,255,255,0.03)',
            }}>
              <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid rgba(166,120,90,0.15)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem' }}>
                <div>
                  <div style={{ color: C.cream, fontWeight: 700, fontSize: '0.95rem' }}>🐄 Hanging carcasses</div>
                  <div style={{ color: C.lightBrown, fontSize: '0.75rem', marginTop: '0.15rem' }}>
                    going out on the rail, not in a box
                    {carcassWeight > 0 && ` · ${carcassWeight.toFixed(1)} lbs hanging`}
                  </div>
                </div>
                <span style={{
                  flexShrink: 0, fontSize: '0.72rem', fontWeight: 700, borderRadius: 99, padding: '3px 10px',
                  background: 'rgba(201,168,130,0.18)', color: C.tan,
                }}>
                  {carcasses.length} PIECE{carcasses.length !== 1 ? 'S' : ''}
                </span>
              </div>
              <div style={{ padding: '0.5rem 0.35rem' }}>
                {carcasses.map(({ carcass }) => (
                  <div key={carcass.code} style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', padding: '0.4rem 0.75rem' }}>
                    <span style={{ fontSize: '0.95rem', lineHeight: 1, color: C.green }}>☑</span>
                    <span style={{ color: C.cream, fontSize: '0.85rem', fontWeight: 600, minWidth: 62 }}>
                      Tag {carcass.carcass_tag ?? '—'}
                    </span>
                    <span style={{ color: C.tan, fontSize: '0.78rem' }}>
                      {carcass.species ?? 'Carcass'}{carcass.side ? ` · ${carcass.side} half` : ' · whole'}
                    </span>
                    <span style={{ color: C.tan, fontSize: '0.76rem' }}>
                      {carcass.weight_lbs != null ? `${carcass.weight_lbs.toFixed(1)} lb` : 'no weight'}
                    </span>
                    {(carcass.owner ?? carcass.producer) && (
                      <span style={{ color: C.lightBrown, fontSize: '0.74rem' }}>{carcass.owner ?? carcass.producer}</span>
                    )}
                    <button
                      onClick={() => removeCarcass(carcass.code)}
                      style={{ marginLeft: 'auto', background: 'none', border: 'none', color: C.lightBrown, cursor: 'pointer', fontSize: '1rem', padding: '0 0.25rem', lineHeight: 1 }}
                      title="Take back off the load"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {cards.map(({ key, sess, onThisLoad, scannedIds, remaining, weight }) => {
            const complete = remaining.length === 0 && onThisLoad.length > 0
            return (
              <div key={key} style={{
                border: `1px solid ${complete ? 'rgba(76,175,80,0.4)' : 'rgba(217,119,6,0.35)'}`,
                borderRadius: 4, marginBottom: '0.85rem', overflow: 'hidden',
                background: 'rgba(255,255,255,0.03)',
              }}>
                <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid rgba(166,120,90,0.15)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ color: C.cream, fontWeight: 700, fontSize: '0.95rem' }}>{sess?.customer_name ?? onThisLoad[0].box.customer_name}</div>
                    <div style={{ color: C.lightBrown, fontSize: '0.75rem', marginTop: '0.15rem' }}>
                      packed {new Date((sess?.session_date ?? onThisLoad[0].box.pack_date) + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                      {weight > 0 && ` · ${weight.toFixed(1)} lbs on this load`}
                    </div>
                  </div>
                  <span style={{
                    flexShrink: 0, fontSize: '0.72rem', fontWeight: 700, borderRadius: 99, padding: '3px 10px',
                    background: complete ? 'rgba(76,175,80,0.18)' : 'rgba(217,119,6,0.18)',
                    color: complete ? C.green : C.yellow,
                  }}>
                    {/* Says what's happening, not whether it's wrong — a partial
                        is usually deliberate (smokehouse still cooking), so the
                        badge counts boxes rather than crying about a short load. */}
                    {complete
                      ? `TAKING ALL ${(sess?.boxes ?? []).length} BOX${(sess?.boxes ?? []).length !== 1 ? 'ES' : ''}`
                      : `TAKING ${scannedIds.size} OF ${(sess?.boxes ?? []).length}`}
                  </span>
                </div>

                {/* Every box in the order, so a short load is obvious before they drive off */}
                <div style={{ padding: '0.5rem 0.35rem' }}>
                  {(sess?.boxes ?? []).map(b => {
                    const onLoad  = scannedIds.has(b.id)
                    const already = !!b.picked_up_at && !onLoad
                    return (
                      <div key={b.id} style={{
                        display: 'flex', alignItems: 'center', gap: '0.6rem',
                        padding: '0.4rem 0.75rem', opacity: onLoad ? 1 : 0.6,
                      }}>
                        <span style={{ fontSize: '0.95rem', lineHeight: 1, color: onLoad ? C.green : already ? C.lightBrown : C.yellow }}>
                          {onLoad ? '☑' : already ? '↗' : '☐'}
                        </span>
                        <span style={{ color: C.cream, fontSize: '0.85rem', fontWeight: onLoad ? 600 : 400, minWidth: 62 }}>
                          Box {b.box_number}
                        </span>
                        <span style={{ fontFamily: 'monospace', color: C.lightBrown, fontSize: '0.72rem' }}>{b.serial_number}</span>
                        <span style={{ color: C.tan, fontSize: '0.76rem' }}>
                          {b.total_weight_lbs > 0 ? `${b.total_weight_lbs.toFixed(1)} lb` : b.is_closed ? '' : 'open'}
                        </span>
                        {already && (
                          <span style={{ color: C.lightBrown, fontSize: '0.72rem', fontStyle: 'italic' }}>
                            left {new Date(b.picked_up_at!).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                          </span>
                        )}
                        {onLoad && (
                          <select
                            value={palletNo(b.id)}
                            onChange={e => setPalletOfBox(prev => ({ ...prev, [b.id]: Number(e.target.value) }))}
                            title="Which pallet this box is on"
                            style={{ background: C.darkBrown, color: C.tan, border: '1px solid rgba(201,168,130,0.35)', borderRadius: 3, fontSize: '0.72rem', padding: '0.05rem 0.2rem', cursor: 'pointer' }}
                          >
                            {pallets.map((_, i) => <option key={i} value={i + 1}>P{i + 1}</option>)}
                          </select>
                        )}
                        {onLoad && byHand.has(b.id) && (
                          <span style={{ color: C.yellow, fontSize: '0.72rem', fontStyle: 'italic' }}>✋ no label</span>
                        )}
                        {!onLoad && !already && sess && (
                          <button
                            onClick={() => checkInByHand(sess, b)}
                            title="Box has no label yet — put it on the count by hand"
                            style={{ marginLeft: 'auto', background: 'none', border: '1px solid rgba(217,119,6,0.5)', borderRadius: 3, color: C.yellow, cursor: 'pointer', fontSize: '0.72rem', padding: '0.15rem 0.5rem' }}
                          >
                            ✋ Check on
                          </button>
                        )}
                        {onLoad && (
                          <button
                            onClick={() => removeScan(b.id)}
                            style={{ marginLeft: 'auto', background: 'none', border: 'none', color: C.lightBrown, cursor: 'pointer', fontSize: '1rem', padding: '0 0.25rem', lineHeight: 1 }}
                            title="Take back off the load"
                          >
                            ×
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>

        {(scanned.length > 0 || carcasses.length > 0) && (
          <div style={{ padding: '0.75rem 1.25rem', borderTop: '1px solid rgba(166,120,90,0.2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.8rem', color: C.tan }}>
              {freshBoxes} new{scanned.length !== freshBoxes && ` · ${scanned.length - freshBoxes} already gone`}
            </span>
            <button
              onClick={clearAll}
              style={{ background: 'none', border: '1px solid rgba(166,120,90,0.3)', borderRadius: 3, color: C.lightBrown, cursor: 'pointer', fontSize: '0.78rem', padding: '0.3rem 0.75rem' }}
            >
              Clear Load
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// PAGE
// ══════════════════════════════════════════════════════════════════════════════
export default function DeliveryPage() {
  const [tab,    setTab]    = useState<Tab>('new')
  const [logKey, setLogKey] = useState(0)
  const [pluMap, setPluMap] = useState<Record<string, string>>({})

  useEffect(() => {
    fetch('/api/processing?active=true')
      .then(r => r.json())
      .then((data: unknown) => {
        if (Array.isArray(data)) {
          const map: Record<string, string> = {}
          for (const item of data as { plu_number?: string; item_name?: string }[]) {
            if (item.plu_number) map[String(item.plu_number)] = item.item_name ?? ''
          }
          setPluMap(map)
        }
      })
      .catch(() => {})
  }, [])

  return (
    <div style={{ minHeight: '100vh', background: 'var(--dark-brown)', display: 'flex', flexDirection: 'column' }}>
      <header style={{ background: 'var(--dark)', borderBottom: '1px solid rgba(166,120,90,0.3)', padding: '0 2rem', height: '64px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <h1 style={{ fontFamily: 'Georgia, serif', fontSize: '1.1rem', fontWeight: 700, color: C.cream, letterSpacing: '0.08em', textTransform: 'uppercase', margin: 0 }}>
            Load Out &amp; Delivery
          </h1>
        </div>

        <div style={{ display: 'flex', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, overflow: 'hidden' }}>
          {(['schedule', 'new', 'loadout', 'log', 'baker'] as Tab[]).map(t => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                padding: '0.45rem 1.25rem', border: 'none', cursor: 'pointer', fontSize: '0.83rem', fontWeight: 600,
                background: tab === t ? C.medBrown : 'transparent',
                color: tab === t ? C.cream : C.lightBrown,
                letterSpacing: '0.05em', textTransform: 'uppercase',
                transition: 'background 0.15s',
              }}
            >
              {t === 'schedule' ? '🗓 Schedule' : t === 'new' ? '🚚 New Delivery' : t === 'loadout' ? '📦 Load Out' : t === 'log' ? '📋 Delivery Log' : '🏔 Baker Storage'}
            </button>
          ))}
        </div>
      </header>

      <main style={{ flex: 1, padding: '1.5rem 2rem', maxWidth: '1300px', width: '100%', margin: '0 auto', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
        {tab === 'schedule' && <ScheduleTab />}
        {/* New Delivery stays mounted while another tab is showing. It used to
            unmount on every tab switch, so a half-built load — picked orders,
            scanned boxes, hand-checked serials — was gone the moment somebody
            glanced at the log and came back (Charlie, 2026-10-19: "Hold this
            list until cancelled or saved. I just switched to another tab and
            came back and all my work was gone."). The load now lives until
            Save or Clear Load. display:contents keeps the layout identical. */}
        <div style={{ display: tab === 'new' ? 'contents' : 'none' }}>
          <NewDeliveryTab onSaved={() => setLogKey(k => k + 1)} pluMap={pluMap} />
        </div>
        {tab === 'loadout' && <LoadOutTab onSaved={() => setLogKey(k => k + 1)} />}
        {tab === 'log'  && <DeliveryLogTab key={logKey} pluMap={pluMap} />}
        {tab === 'baker' && <BakerStorageTab key={logKey} />}
      </main>

      <footer style={{ background: 'var(--dark)', borderTop: '1px solid rgba(166,120,90,0.2)', padding: '0.5rem 2rem', textAlign: 'center', fontSize: '0.72rem', color: C.lightBrown, flexShrink: 0 }}>
        Cowboy Meat Company · 1109 Front St, Forsyth MT · (406) 346-7660
      </footer>
    </div>
  )
}
