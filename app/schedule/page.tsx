'use client'
import { useCallback, useEffect, useState, useRef } from 'react'
import Link from 'next/link'
import type { HarvestAppointment, AppointmentCustomer, Customer } from '@/lib/types'
import { isoDate, addDaysISO, mondayOfISO } from '@/lib/dates'
import { SPECIES_CLR, SPECIES_EMOJI, FRACTION } from '@/lib/cutSchedule'
import BookedDollars from './BookedDollars'
import BilledBadge, { useBilling, shopToday } from '@/app/components/BilledBadge'
import QboPicker from './QboPicker'
import MoveHeadPanel from './MoveHeadPanel'
import KillDateLine, { refreshKillDates } from './KillDateLine'
import MoveUpList from './MoveUpList'
import { MoveBar, MoveConfirm, apptName, shortDay, type MoveNotice, type PendingMove } from './MoveBooking'
import { CAME_IN_BY } from '@/lib/cameInBy'
import { Grip, MoveUpBadge, MOVE_UP_CLR } from './badges'
import { useBookingDrag, type BookingDrag } from './useBookingDrag'
import { bookedOn, byBookingOrder, canMove, moveUpList } from '@/lib/harvestCalendar'
import { HOLIDAYS } from '@/lib/holidays'
import { KILL_RULE_DEFAULTS, checkDay, fmtUnits, isKillDay, nextOpenDay, roomInHead, unitsOf, type KillCalendar, type KillRules } from '@/lib/killWeek'
import { moveUpDay, type PaceNumbers } from '@/lib/cutPace'
import PaceCard from './PaceCard'
import WeekRoom from './WeekRoom'

const SPECIES  = ['Beef', 'Hog', 'Lamb', 'Goat']
const PORTIONS = ['Whole', 'Half', 'Quarter']

// How many animals the customer slots claim between them, against the head
// count the appointment was booked for. Charlie, 2026-10-20: "Mark Holmes has a
// beef but this is letting me put 1.5 beef on his appointment." Over-booking
// warns and asks before it saves rather than blocking — he wants the root
// cause of how it happens first, then a hard stop. Under-booking is fine: a
// half still looking for a buyer is a normal state for a slot.
function claimedHead(customers: Pick<AppointmentCustomer, 'portion'>[] | undefined): number {
  return (customers ?? []).reduce((n, c) => n + (FRACTION[c.portion] ?? 0), 0)
}
function overbookedBy(a: { head_count?: number | null; customers?: Pick<AppointmentCustomer, 'portion'>[] }): number {
  const over = claimedHead(a.customers) - (a.head_count ?? 1)
  return over > 0.001 ? over : 0
}
/** 1.5 → "1½", 0.25 → "¼", 2 → "2". */
function fmtHead(n: number): string {
  const whole = Math.floor(n + 1e-9)
  const frac  = n - whole
  const part  = frac >= 0.74 ? '¾' : frac >= 0.49 ? '½' : frac >= 0.24 ? '¼' : ''
  return `${whole || (part ? '' : '0')}${part}`
}
const CONTACTS = ['Email', 'Text Message', 'Phone Call']
const STATUSES = ['Booked', 'Confirmed', 'InstructionsReceived', 'AnimalIn', 'Processing', 'Complete']

const STATUS_LABELS: Record<string, string> = {
  Booked:               'Booked',
  Confirmed:            'Confirmed',
  InstructionsReceived: 'Instructions ✅',
  AnimalIn:             'Animal In',
  Processing:           'Processing',
  Complete:             'Complete',
}

const STATUS_COLORS: Record<string, string> = {
  Booked:               'rgba(201,168,130,0.2)',
  Confirmed:            'rgba(45,212,191,0.2)',
  InstructionsReceived: 'rgba(100,180,100,0.2)',
  AnimalIn:             'rgba(100,150,220,0.2)',
  Processing:           'rgba(220,160,50,0.2)',
  Complete:             'rgba(100,100,100,0.2)',
}

// Bright, high-contrast text colors for the Status dropdown. The open option
// list renders on the OS default (white on Windows), so we also paint a dark
// background on each option — that keeps these colors readable in BOTH the
// closed control (dark) and the open list.
const STATUS_TEXT: Record<string, string> = {
  Booked:               '#E8C9A0',
  Confirmed:            '#34E2CC',
  InstructionsReceived: '#74D86E',
  AnimalIn:             '#85B6F0',
  Processing:           '#F2BC4D',
  Complete:             '#C2C8D2',
}
const STATUS_OPT_BG = '#2a1d16'
function statusColor(s: string) { return STATUS_TEXT[s] ?? 'var(--cream)' }

// A booking nobody on staff has looked at yet. The public /book page files
// these as 'PendingRequest'; the producer portal's schedule form files them as
// 'Tentative'. Both belong in the Booking Requests inbox, not the schedule —
// Rob Erickson's portal booking (2026-10-05) sat in the plain list for days
// because only the first spelling was caught (Charlie, 2026-10-09).
function isRequest(a: { status?: string }) { return a.status === 'PendingRequest' || a.status === 'Tentative' }

function speciesColor(s: string) { return SPECIES_CLR[s] ?? '#9CA3AF' }

// Encode: full days use "FULL|{note}", closed days use plain reason text
function encodeBlock(type: 'closed' | 'full', note: string) {
  return type === 'full' ? `FULL|${note}` : note
}
function decodeBlock(reason: string): { type: 'full' | 'closed'; note: string } {
  if (reason.startsWith('FULL|')) return { type: 'full', note: reason.slice(5) }
  if (reason === 'FULL')          return { type: 'full', note: '' }
  return { type: 'closed', note: reason }
}

function abbrevProducer(source: string): string {
  if (!source) return '?'
  const words = source.trim().split(/\s+/)
  if (words.length === 1) return words[0].slice(0, 11)
  if (words[0].length <= 7) return `${words[0]} ${words[1][0]}.`
  return words[0].slice(0, 11)
}

// ── Calendar helpers ──────────────────────────────────────────────────────────
function startOfMonth(y: number, m: number) { return new Date(y, m, 1) }
function daysInMonth(y: number, m: number)  { return new Date(y, m + 1, 0).getDate() }
const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December']
const DAY_NAMES   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']

function daysOut(dateStr: string) {
  const d = Math.ceil((new Date(dateStr + 'T12:00:00').getTime() - Date.now()) / 86400000)
  if (d < 0)   return `${Math.abs(d)}d ago`
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  return `${d} days`
}

// Ask history who pays for processing. Returns null when there's no clear
// pattern — the caller leaves the field alone in that case.
async function fetchPayerPrediction(customer: string, producer: string): Promise<'producer' | 'customer' | null> {
  const params = new URLSearchParams()
  if (customer.trim()) params.set('customer', customer.trim())
  if (producer.trim()) params.set('producer', producer.trim())
  if (![...params.keys()].length) return null
  try {
    const d = await fetch(`/api/appointments/predict-payer?${params}`).then(r => r.json())
    return d?.prediction === 'customer' || d?.prediction === 'producer' ? d.prediction : null
  } catch { return null }
}

function normalizeQuery(s: string): string[] {
  return s.toLowerCase().split(/\s+/).filter(Boolean)
}
// Every word typed has to land somewhere on the appointment — producer, any
// customer, contact, notes, species, status, or the harvest date.
function matchesQuery(a: HarvestAppointment, words: string[]): boolean {
  const hay = [
    a.source, a.producer_contact, a.notes, a.species, a.status, STATUS_LABELS[a.status],
    a.harvest_date, a.receive_date,
    new Date(a.harvest_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    ...(a.customers ?? []).flatMap(c => [c.customer_name, c.contact_value, c.portion]),
  ].filter(Boolean).join(' ').toLowerCase()
  return words.every(w => hay.includes(w))
}

function blankCustomer() {
  return { id: crypto.randomUUID(), customer_name: '', portion: 'Whole', payment_responsibility: 'producer' as const, contact_preference: 'Email', contact_value: '', linked_cutting_instruction_id: '', reminder_last_sent_at: null, reminder_count: 0 }
}
function blankAppt(date?: string): Partial<HarvestAppointment> {
  return { harvest_date: date ?? isoDate(), receive_date: '', species: 'Beef', head_count: 1, source: '', producer_contact: '', notes: '', status: 'Booked', linked_carcass_id: '', move_up: false, customers: [blankCustomer()] }
}

// The receiving default — day before harvest. Some producers bring in the day
// of harvest, so this is only the starting value; the field is editable.
function dayBefore(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

interface BlockedDate { date: string; reason: string }

// ── Main Page ─────────────────────────────────────────────────────────────────
export default function SchedulePage() {
  const [appointments, setAppointments] = useState<HarvestAppointment[]>([])
  const [blocked,      setBlocked]      = useState<BlockedDate[]>([])
  const [loading,      setLoading]      = useState(true)
  const [showForm,     setShowForm]     = useState(false)
  const [editing,      setEditing]      = useState<Partial<HarvestAppointment> | null>(null)
  const [saving,       setSaving]       = useState(false)
  const [filter,       setFilter]       = useState<'upcoming'|'complete'|'all'>('upcoming')
  const [query,        setQuery]        = useState('')
  // /pipeline sends an account here as ?q= — open already searched to it.
  useEffect(() => { const v = new URLSearchParams(window.location.search).get('q'); if (v) setQuery(v) }, [])
  const [view,         setView]         = useState<'list'|'calendar'>('calendar')
  const [calYear,      setCalYear]      = useState(new Date().getFullYear())
  const [calMonth,     setCalMonth]     = useState(new Date().getMonth())
  const [selectedDay,  setSelectedDay]  = useState<string | null>(null)
  const [multiSel,     setMultiSel]     = useState<Set<string>>(new Set())
  const [rangeAnchor,  setRangeAnchor]  = useState<string | null>(null)
  const [batchType,    setBatchType]    = useState<'closed' | 'full'>('closed')
  const [batchReason,  setBatchReason]  = useState('')
  const [capacity,     setCapacity]     = useState<{ days_on_hand: number; available_eq: number; settings: { max_cooler_days: number } } | null>(null)
  // The weekly limit, the open days and the cutting pace (/api/schedule/pace).
  const [rules,        setRules]        = useState<KillRules>(KILL_RULE_DEFAULTS)
  const [pace,         setPace]         = useState<PaceNumbers | null>(null)
  const [paceErr,      setPaceErr]      = useState('')
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [decliningId,  setDecliningId]  = useState<string | null>(null)
  // Drag and drop: the drop waiting for a yes, and the bar with Undo after it.
  const [pending,      setPending]      = useState<PendingMove | null>(null)
  const [moving,       setMoving]       = useState(false)
  const [moveErr,      setMoveErr]      = useState('')
  const [notice,       setNotice]       = useState<MoveNotice | null>(null)
  // Counts moves, so the dollars and projected kill dates are read again.
  const [moveCount,    setMoveCount]    = useState(0)

  useEffect(() => {
    fetch('/api/capacity').then(r => r.json()).then(d => setCapacity(d)).catch(() => {})
  }, [])

  async function loadPace() {
    try {
      const res = await fetch('/api/schedule/pace')
      const d   = await res.json()
      if (!res.ok) throw new Error(d?.error)
      setRules(d.rules); setPace(d.pace); setPaceErr('')
    } catch {
      setPaceErr('Could not read the weekly limit and cutting pace. The calendar is using 15 units a week and Thursdays. Press Refresh to try again.')
    }
  }

  async function load() {
    setLoading(true)
    loadPace()
    const [aRes, bRes] = await Promise.all([
      fetch('/api/appointments'),
      fetch('/api/schedule/blocked'),
    ])
    const aData = await aRes.json()
    const bData = await bRes.json()
    setAppointments(Array.isArray(aData) ? aData : [])
    setBlocked(Array.isArray(bData) ? bData : [])
    setLoading(false)
  }

  useEffect(() => { load() }, [])

  // Separate pending requests from regular appointments
  const pendingRequests = appointments
    .filter(isRequest)
    .sort((a, b) => a.harvest_date.localeCompare(b.harvest_date))

  // A search spans every status — last year's producer is findable without
  // flipping the list to "Complete" first.
  const words     = normalizeQuery(query)
  const searching = words.length > 0
  const hits      = searching ? appointments.filter(a => !isRequest(a) && matchesQuery(a, words)) : null

  const filtered = (hits ?? appointments)
    .filter(a => {
      if (isRequest(a)) return false   // handled separately above
      if (searching) return true
      if (filter === 'upcoming') return a.status !== 'Complete'
      if (filter === 'complete') return a.status === 'Complete'
      return true
    })
    .sort((a, b) => a.harvest_date.localeCompare(b.harvest_date) || byBookingOrder(a, b))

  const needInstruct = appointments.filter(a => a.status !== 'Complete' && !isRequest(a) && a.customers?.some(c => !c.linked_cutting_instruction_id)).length
  const readyCount   = appointments.filter(a => a.status !== 'Complete' && !isRequest(a) && a.customers?.every(c => !!c.linked_cutting_instruction_id)).length

  // A new booking, or an edit that adds to a week or changes the day, is held
  // against the weekly limit and the open days. Bookings already made are left
  // alone. It warns; the desk can still go ahead.
  function weekWarning(e: Partial<HarvestAppointment>): string {
    const date = e.harvest_date
    if (!date || date <= cal.today) return ''
    const orig  = e.id ? appointments.find(a => a.id === e.id) : undefined
    const units = unitsOf(e.species, e.head_count, rules)
    const had   = orig && mondayOfISO(orig.harvest_date) === mondayOfISO(date) ? unitsOf(orig.species, orig.head_count, rules) : 0
    const day   = checkDay(date, units, cal, e.id)
    const out: string[] = []
    if (orig?.harvest_date !== date) {
      if (day.why === 'holiday')        out.push(`${shortDay(date)} is a USDA holiday: ${HOLIDAYS[date]}.`)
      if (day.why === 'marked full')    out.push(`${shortDay(date)} is marked Full.`)
      if (day.why === 'marked closed')  out.push(`${shortDay(date)} is marked Closed.`)
      if (day.why === 'not a kill day') out.push(`${shortDay(date)} isn't open for kills.`)
    }
    if (units > had + 1e-6 && day.booked + units > day.limit + 1e-6) {
      out.push(`This puts the week of ${shortDay(mondayOfISO(date))} at ${fmtUnits(day.booked + units)} units. The limit is ${fmtUnits(day.limit)}.`)
    }
    if (!out.length) return ''
    const next = nextOpenDay(units, cal, addDaysISO(cal.today, 1), addDaysISO(cal.today, 365), e.id)
    return `${out.join(' ')} ${next ? `Next open day for it: ${shortDay(next)}.` : 'No open day has room for it in the next year.'}`
  }

  async function save() {
    if (!editing) return
    if (!editing.id && !editing.came_in_by) { alert('Tap how this booking came in: phone call, text, walk in, online or our own animals.'); return }
    const full = weekWarning(editing)
    if (full && !confirm(`${full}\n\nBook it anyway?`)) return
    const over = overbookedBy(editing)
    if (over > 0) {
      const head = editing.head_count ?? 1
      const sp   = (editing.species ?? 'animal').toLowerCase()
      if (!confirm(`The customers add up to ${fmtHead(claimedHead(editing.customers))} ${sp} but this appointment is ${head} head — that's ${fmtHead(over)} ${sp} too many.\n\nSave anyway?`)) return
    }
    setSaving(true)
    const method = editing.id ? 'PATCH' : 'POST'
    // The form stays open when a save fails, so a booking taken on the phone
    // is never lost without a word.
    let saved: (Partial<HarvestAppointment> & { booked_text?: boolean }) | null = null
    let why = 'No connection.'
    try {
      const res = await fetch('/api/appointments', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(editing) })
      const j = await res.json().catch(() => null)
      if (res.ok) saved = j ?? {}
      else why = j?.error ?? `HTTP ${res.status}`
    } catch { /* why already says it */ }
    setSaving(false)
    if (!saved) { alert(`This booking did not save. ${why}`); return }
    setShowForm(false); setEditing(null); load()
    if (saved.booked_text) setNotice({ text: 'Booked. Their date is written and ready to text.', link: { href: '/texts', label: 'Review and send' } })
  }

  async function deleteAppt(id: string) {
    if (!confirm('Delete this appointment?')) return
    await fetch(`/api/appointments?id=${id}`, { method: 'DELETE' })
    load()
  }

  async function confirmRequest(id: string) {
    setConfirmingId(id)
    await fetch('/api/appointments', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status: 'Booked' }),
    })
    setConfirmingId(null)
    load()
  }

  async function declineRequest(id: string, source: string) {
    if (!confirm(`Decline the request from ${source || 'this customer'}? This will delete it.`)) return
    setDecliningId(id)
    await fetch(`/api/appointments?id=${id}`, { method: 'DELETE' })
    setDecliningId(null)
    load()
  }

  async function blockDate(date: string, reason: string) {
    await fetch('/api/schedule/blocked', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date, reason }) })
    load()
  }

  async function unblockDate(date: string) {
    await fetch(`/api/schedule/blocked?date=${date}`, { method: 'DELETE' })
    load()
  }

  async function blockDatesBatch(dates: string[], reason: string) {
    if (dates.length === 0) return
    await fetch('/api/schedule/blocked', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dates, reason }) })
    setMultiSel(new Set()); setRangeAnchor(null); setBatchReason('')
    load()
  }

  async function unblockDatesBatch(dates: string[]) {
    if (dates.length === 0) return
    await fetch(`/api/schedule/blocked?dates=${dates.join(',')}`, { method: 'DELETE' })
    setMultiSel(new Set()); setRangeAnchor(null)
    load()
  }

  // Ctrl/Cmd+click toggles a day into the batch set; Shift+click extends a
  // contiguous range from the last click; a plain click is the old single-select.
  function handleDayClick(ds: string, mods: { toggle: boolean; range: boolean }) {
    if (mods.toggle) {
      setMultiSel(prev => {
        const next = new Set(prev)
        if (next.has(ds)) next.delete(ds); else next.add(ds)
        return next
      })
      setRangeAnchor(ds)
      return
    }
    if (mods.range && rangeAnchor) {
      const [a, b] = rangeAnchor <= ds ? [rangeAnchor, ds] : [ds, rangeAnchor]
      const range: string[] = []
      for (let cur = a; cur <= b; cur = addDaysISO(cur, 1)) range.push(cur)
      setMultiSel(prev => new Set([...prev, ...range]))
      return
    }
    setMultiSel(new Set())
    setRangeAnchor(ds)
    setSelectedDay(prev => prev === ds ? null : ds)
  }

  function openNew(date?: string) {
    setEditing(blankAppt(date))
    setShowForm(true)
  }
  function openEdit(a: HarvestAppointment) {
    setEditing({ ...a, customers: a.customers ? [...a.customers] : [blankCustomer()] })
    setShowForm(true)
  }

  function jumpTo(ds: string) {
    const dt = new Date(ds + 'T12:00:00')
    setCalYear(dt.getFullYear()); setCalMonth(dt.getMonth())
    setSelectedDay(ds); setMultiSel(new Set()); setRangeAnchor(ds)
  }

  const apptByDate: Record<string, HarvestAppointment[]> = {}
  for (const a of (hits ?? appointments)) {
    if (!apptByDate[a.harvest_date]) apptByDate[a.harvest_date] = []
    apptByDate[a.harvest_date].push(a)
  }

  // Each day in the order the bookings were made: the last ones in are the
  // first to move back (Charlie, 2026-12-26).
  for (const list of Object.values(apptByDate)) list.sort(byBookingOrder)

  const blockedSet: Record<string, string> = {}
  for (const b of blocked) blockedSet[b.date] = b.reason

  const cal: KillCalendar = { today: isoDate(), rules, bookings: appointments, marks: blockedSet }
  const moveUps = moveUpList(appointments, cal.today)
  const moveUpFits = Object.fromEntries(moveUps.map(a => [a.id, moveUpDay(a, cal)]))

  async function raiseLimit(n: number): Promise<string> {
    try {
      const res = await fetch('/api/capacity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ weekly_unit_limit: n }) })
      if (!res.ok) return `That did not save (HTTP ${res.status}).`
      await loadPace()
      return ''
    } catch { return 'No connection, so the limit is unchanged.' }
  }

  const stepMonth = useCallback((dir: number) => {
    const d = new Date(calYear, calMonth + dir, 1)
    setCalYear(d.getFullYear()); setCalMonth(d.getMonth())
  }, [calYear, calMonth])

  const drag = useBookingDrag({
    onStepMonth: stepMonth,
    onDrop: (appt, to) => {
      if (to < isoDate()) { setNotice({ bad: true, text: `${shortDay(to)} has already passed. ${apptName(appt)} stays on ${shortDay(appt.harvest_date)}.` }); return }
      setMoveErr(''); setPending({ appt, to })
    },
  })

  // Returns the saved booking, or the reason it could not be moved.
  async function postMove(id: string, from: string, to: string, moveUp?: boolean): Promise<HarvestAppointment | string> {
    try {
      const res  = await fetch('/api/appointments/move', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, from_date: from, to_date: to, ...(moveUp === undefined ? {} : { move_up: moveUp }) }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) return data?.error ?? `The move did not save (HTTP ${res.status}).`
      setAppointments(prev => prev.map(a => a.id === id ? data as HarvestAppointment : a))
      refreshKillDates(); setMoveCount(n => n + 1)
      return data as HarvestAppointment
    } catch {
      return 'No connection, so nothing was moved. Try again.'
    }
  }

  async function confirmMove(moveUp?: boolean) {
    if (!pending) return
    const { appt, to } = pending
    const from = appt.harvest_date
    setMoving(true); setMoveErr('')
    const saved = await postMove(appt.id, from, to, moveUp)
    setMoving(false)
    if (typeof saved === 'string') { setMoveErr(saved); return }
    setPending(null)
    setNotice({
      text: `Moved ${apptName(appt)} from ${shortDay(from)} to ${shortDay(to)}.`,
      undo: async () => {
        setMoving(true)
        const back = await postMove(appt.id, to, from, moveUp === undefined ? undefined : !!appt.move_up)
        setMoving(false)
        setNotice(typeof back === 'string'
          ? { bad: true, text: `Could not undo. ${back}` }
          : { text: `${apptName(appt)} is back on ${shortDay(from)}.` })
      },
    })
  }

  const dayAppts   = selectedDay ? (apptByDate[selectedDay] ?? []) : []
  const dayBlocked = selectedDay ? blockedSet[selectedDay] : undefined

  return (
    <div style={{ minHeight: '100vh', background: 'var(--dark-brown)', paddingBottom: '4rem' }}>

      <header style={{ background: 'var(--dark)', borderBottom: '1px solid rgba(166,120,90,0.3)', padding: '0 1.5rem', height: '64px', display: 'flex', alignItems: 'center', gap: '1rem' }}>
        <h1 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: 'var(--cream)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>📅 Harvest Calendar</h1>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: '1.5rem', fontSize: '0.8rem' }}>
          {needInstruct > 0 && <span style={{ color: '#f0c040' }}>⚠ {needInstruct} need instructions</span>}
          {readyCount   > 0 && <span style={{ color: '#6dbf6d' }}>✅ {readyCount} ready</span>}
        </div>
      </header>

      {/* Species legend */}
      <div style={{ background: 'rgba(0,0,0,0.25)', borderBottom: '1px solid rgba(166,120,90,0.12)', padding: '0.4rem 1.5rem', display: 'flex', gap: '1.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
        {SPECIES.map(s => (
          <span key={s} style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: 'var(--cream)' }}>
            <span style={{ width: 10, height: 10, borderRadius: '50%', background: speciesColor(s), display: 'inline-block' }} />
            {s}
          </span>
        ))}
        <span style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: '#9CA3AF' }}>
          <span style={{ width: 10, height: 10, borderRadius: '2px', background: 'rgba(200,50,50,0.4)', border: '1px solid rgba(200,50,50,0.6)', display: 'inline-block' }} />
          USDA Holiday
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: '#9CA3AF' }}>
          <span style={{ width: 10, height: 10, borderRadius: '2px', background: 'repeating-linear-gradient(45deg,rgba(120,120,120,0.4) 0px,rgba(120,120,120,0.4) 2px,transparent 2px,transparent 6px)', border: '1px solid rgba(150,150,150,0.3)', display: 'inline-block' }} />
          Closed
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: '#D97706' }}>
          <span style={{ width: 10, height: 10, borderRadius: '2px', background: 'rgba(217,119,6,0.35)', border: '1px solid rgba(217,119,6,0.6)', display: 'inline-block' }} />
          Full
        </span>
        <span style={{ fontSize: '0.75rem', color: '#6dbf6d' }}>
          <b>9 of {fmtUnits(rules.weekly_unit_limit)}</b> <span style={{ color: '#9CA3AF' }}>units booked that week (1 beef = {fmtUnits(rules.hogs_per_beef)} hogs = {fmtUnits(rules.lambs_per_beef)} lambs)</span>
        </span>
      </div>

      <div style={{ maxWidth: '1300px', margin: '0 auto', padding: '1.25rem 1.5rem' }}>

        {/* Dollars booked per harvest week vs what a week needs */}
        <BookedDollars key={moveCount} />

        {/* Ahead or behind, and who to move */}
        {!loading && pace && <PaceCard all={appointments} cal={cal} pace={pace} drag={drag} onOpenDay={d => { setView('calendar'); jumpTo(d) }} onLimit={raiseLimit} />}
        {paceErr && <p role="alert" style={{ color: '#F59E0B', fontSize: '0.82rem', margin: '0 0 1rem' }}>{paceErr}</p>}

        {/* Capacity mini-banner */}
        {capacity && (() => {
          const ratio = capacity.days_on_hand / capacity.settings.max_cooler_days
          const clr   = ratio >= 1 ? '#EF4444' : ratio >= 0.75 ? '#F59E0B' : '#4CAF50'
          const pct   = Math.min(100, ratio * 100)
          const avail = capacity.available_eq
          return (
            <Link href="/capacity" style={{ textDecoration: 'none', display: 'block', marginBottom: '1rem' }}>
              <div style={{ background: 'var(--dark)', border: `1px solid ${clr}33`, borderRadius: 4, padding: '0.65rem 1.1rem', display: 'flex', alignItems: 'center', gap: '1rem' }}>
                <span style={{ fontSize: '0.7rem', color: 'rgba(166,120,90,0.6)', textTransform: 'uppercase', letterSpacing: '0.1em', flexShrink: 0 }}>Cooler Load</span>
                {/* Mini gauge */}
                <div style={{ flex: '0 0 140px', height: 10, background: 'rgba(255,255,255,0.06)', borderRadius: 99, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${pct}%`, background: clr, borderRadius: 99, transition: 'width 0.4s' }} />
                </div>
                <span style={{ fontSize: '0.85rem', fontWeight: 700, color: clr, flexShrink: 0 }}>
                  {capacity.days_on_hand.toFixed(1)} / {capacity.settings.max_cooler_days} days
                </span>
                {avail <= 0 && <span style={{ fontSize: '0.78rem', color: '#EF4444', marginLeft: '0.25rem', fontWeight: 600 }}>⚠ At capacity</span>}
                <span style={{ marginLeft: 'auto', fontSize: '0.72rem', color: 'rgba(166,120,90,0.45)', flexShrink: 0 }}>View details →</span>
              </div>
            </Link>
          )
        })()}

        {/* ── Pending Requests Inbox ── */}
        {pendingRequests.length > 0 && (
          <div style={{ marginBottom: '1.25rem', background: 'rgba(232,136,58,0.06)', border: '1px solid rgba(232,136,58,0.3)', borderRadius: 6, overflow: 'hidden' }}>
            <div style={{ background: 'rgba(232,136,58,0.12)', borderBottom: '1px solid rgba(232,136,58,0.25)', padding: '0.6rem 1.1rem', display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <span style={{ fontSize: '1rem' }}>📬</span>
              <span style={{ color: '#E8883A', fontWeight: 700, fontSize: '0.85rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                Booking Requests
              </span>
              <span style={{ background: '#E8883A', color: '#1A0A04', borderRadius: 99, fontSize: '0.72rem', fontWeight: 700, padding: '1px 8px' }}>
                {pendingRequests.length}
              </span>
              <span style={{ marginLeft: 'auto', fontSize: '0.72rem', color: 'rgba(166,120,90,0.6)' }}>
                Confirm to add to the calendar · Decline to remove
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
              {pendingRequests.map((req, idx) => {
                const d = new Date(req.harvest_date + 'T12:00:00')
                const weekLabel = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                const isConfirming = confirmingId === req.id
                const isDeclining  = decliningId  === req.id
                // Parse contact info from notes
                const lines   = (req.notes ?? '').split('\n')
                const phone   = lines.find(l => l.startsWith('Phone:'))?.replace('Phone:', '').trim() ?? ''
                const email   = lines.find(l => l.startsWith('Email:'))?.replace('Email:', '').trim() ?? ''
                const noteText = [req.animal_description, ...lines.filter(l => !l.startsWith('Phone:') && !l.startsWith('Email:'))].filter(Boolean).join(' · ').trim()
                return (
                  <div key={req.id} style={{
                    display: 'flex', alignItems: 'center', gap: '1rem',
                    padding: '0.75rem 1.1rem',
                    borderTop: idx > 0 ? '1px solid rgba(166,120,90,0.12)' : 'none',
                    flexWrap: 'wrap',
                  }}>
                    <span style={{ fontSize: '1.1rem' }}>
                      {SPECIES_EMOJI[req.species] ?? '🐄'}
                    </span>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ color: 'var(--cream)', fontWeight: 600, fontSize: '0.9rem' }}>
                          {req.source || 'Unknown'}
                        </span>
                        <span style={{ color: 'var(--tan)', fontSize: '0.82rem' }}>
                          {req.head_count} {req.species} · week of {weekLabel}
                        </span>
                        {req.status === 'Tentative' && (
                          <span title="Booked by the producer in the portal" style={{ background: 'rgba(232,136,58,0.18)', color: '#E8883A', borderRadius: 99, fontSize: '0.68rem', fontWeight: 700, padding: '1px 7px', letterSpacing: '0.04em' }}>
                            PORTAL
                          </span>
                        )}
                        {req.move_up && <MoveUpBadge />}
                      </div>
                      <div style={{ fontSize: '0.78rem', color: 'rgba(166,120,90,0.7)', marginTop: '0.15rem', display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                        {phone && <span>📞 {phone}</span>}
                        {email && <span>✉ {email}</span>}
                        {noteText && <span>💬 {noteText}</span>}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem', flexShrink: 0 }}>
                      <button
                        onClick={() => confirmRequest(req.id)}
                        disabled={isConfirming || isDeclining}
                        style={{ background: '#4CAF50', color: '#1A0A04', border: 'none', borderRadius: 3, padding: '0.4rem 0.9rem', fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer' }}
                      >
                        {isConfirming ? '…' : '✓ Confirm'}
                      </button>
                      <button
                        onClick={() => declineRequest(req.id, req.source ?? '')}
                        disabled={isConfirming || isDeclining}
                        style={{ background: 'rgba(239,68,68,0.15)', color: '#fca5a5', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 3, padding: '0.4rem 0.9rem', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}
                      >
                        {isDeclining ? '…' : 'Decline'}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '1.25rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <button onClick={() => openNew()} style={btnStyle('var(--med-brown)')}>+ New Appointment</button>

          <div style={{ display: 'flex', border: '1px solid rgba(166,120,90,0.3)', borderRadius: '3px', overflow: 'hidden' }}>
            <button onClick={() => setView('calendar')} style={{ ...btnStyle(view==='calendar' ? 'var(--med-brown)':'transparent', view==='calendar' ? 'var(--cream)':'var(--tan)'), borderRadius:0, padding:'0.45rem 1rem' }}>📅 Calendar</button>
            <button onClick={() => setView('list')}     style={{ ...btnStyle(view==='list'     ? 'var(--med-brown)':'transparent', view==='list'     ? 'var(--cream)':'var(--tan)'), borderRadius:0, padding:'0.45rem 1rem', borderLeft:'1px solid rgba(166,120,90,0.3)' }}>☰ List</button>
          </div>

          <div style={{ position: 'relative', flex: '1 1 220px', minWidth: 180, maxWidth: 360 }}>
            <input
              value={query} onChange={e => setQuery(e.target.value)}
              placeholder="Search producer, customer, notes…"
              style={{ ...inputStyle(), padding: '0.45rem 2rem 0.45rem 0.75rem', fontSize: '0.82rem' }}
            />
            {query && (
              <button onClick={() => setQuery('')} title="Clear search"
                style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', color: 'var(--tan)', cursor: 'pointer', fontSize: '0.9rem', lineHeight: 1 }}>✕</button>
            )}
          </div>
          {searching && (
            <span style={{ fontSize: '0.78rem', color: 'var(--tan)' }}>
              {(hits ?? []).length} match{(hits ?? []).length === 1 ? '' : 'es'} across all appointments
            </span>
          )}

          {view === 'list' && !searching && (['upcoming','complete','all'] as const).map(f => (
            <button key={f} onClick={() => setFilter(f)} style={btnStyle(filter===f ? 'var(--light-brown)':'rgba(166,120,90,0.15)', filter===f ? 'var(--dark)':'var(--tan)')}>
              {f.charAt(0).toUpperCase()+f.slice(1)}
            </button>
          ))}

          {view === 'calendar' && (
            <button onClick={() => {
              const ds = nextOpenDay(1, cal, addDaysISO(cal.today, 1), addDaysISO(cal.today, 365))
              if (ds) jumpTo(ds)
              else setNotice({ bad: true, text: 'No open kill day has room for a beef in the next year.' })
            }} title="First open kill day with room for a beef" style={{ ...btnStyle('rgba(76,175,80,0.15)', '#4CAF50'), border: '1px solid rgba(76,175,80,0.3)' }}>
              → Next Open
            </button>
          )}
          <button onClick={load} style={{ ...btnStyle('transparent','var(--tan)'), marginLeft:'auto', border:'1px solid rgba(166,120,90,0.3)' }}>↺ Refresh</button>
        </div>

        {/* Batch action bar — appears when days are Ctrl/Shift-clicked */}
        {view === 'calendar' && multiSel.size > 0 && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap',
            background: 'rgba(117,71,27,0.22)', border: '1px solid rgba(166,120,90,0.4)',
            borderRadius: '4px', padding: '0.55rem 0.85rem', marginBottom: '0.9rem',
          }}>
            <span style={{ fontWeight: 700, color: 'var(--cream)', fontSize: '0.85rem' }}>
              {multiSel.size} day{multiSel.size === 1 ? '' : 's'} selected
            </span>
            <div style={{ display: 'flex', gap: '0.25rem' }}>
              {(['closed', 'full'] as const).map(t => (
                <button key={t} onClick={() => setBatchType(t)} style={{
                  background: batchType === t ? (t === 'full' ? 'rgba(217,119,6,0.3)' : 'rgba(100,100,100,0.3)') : 'rgba(255,255,255,0.04)',
                  border: `1px solid ${batchType === t ? (t === 'full' ? 'rgba(217,119,6,0.5)' : 'rgba(150,150,150,0.4)') : 'rgba(166,120,90,0.2)'}`,
                  color: batchType === t ? (t === 'full' ? '#D97706' : '#9CA3AF') : 'var(--tan)',
                  borderRadius: '3px', padding: '0.25rem 0.65rem', fontSize: '0.73rem', cursor: 'pointer', fontWeight: batchType === t ? 700 : 400,
                }}>
                  {t === 'closed' ? '🔒 Closed' : '⚠ Full'}
                </button>
              ))}
            </div>
            <input
              value={batchReason} onChange={e => setBatchReason(e.target.value)}
              placeholder="Note (optional)"
              style={{ flex: '1 1 140px', minWidth: '120px', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: '3px', padding: '0.3rem 0.5rem', color: 'var(--cream)', fontSize: '0.75rem' }}
            />
            <button onClick={() => blockDatesBatch([...multiSel], encodeBlock(batchType, batchReason))}
              style={{ ...btnStyle(batchType === 'full' ? 'rgba(217,119,6,0.25)' : 'rgba(180,60,60,0.3)', batchType === 'full' ? '#D97706' : '#fca5a5'), fontSize: '0.78rem', padding: '0.35rem 0.8rem', whiteSpace: 'nowrap' }}>
              Mark {multiSel.size}
            </button>
            <button onClick={() => unblockDatesBatch([...multiSel])}
              style={{ ...btnStyle('rgba(100,100,100,0.3)', '#9CA3AF'), fontSize: '0.78rem', padding: '0.35rem 0.8rem', whiteSpace: 'nowrap' }}>
              ✓ Mark Available
            </button>
            <button onClick={() => { setMultiSel(new Set()); setRangeAnchor(null) }}
              style={{ ...btnStyle('transparent', 'var(--tan)'), fontSize: '0.78rem', padding: '0.35rem 0.7rem', border: '1px solid rgba(166,120,90,0.3)' }}>
              Clear
            </button>
          </div>
        )}

        {searching && !loading && view === 'calendar' && (
          <div style={{ marginBottom: '0.9rem', background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: 4, padding: '0.6rem 0.85rem' }}>
            {(hits ?? []).length === 0 ? (
              <span style={{ color: 'var(--tan)', fontSize: '0.82rem' }}>No appointments match “{query.trim()}”.</span>
            ) : (
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <span style={{ fontSize: '0.7rem', color: 'rgba(166,120,90,0.6)', textTransform: 'uppercase', letterSpacing: '0.1em', marginRight: '0.25rem' }}>Jump to</span>
                {[...(hits ?? [])].sort((a, b) => a.harvest_date.localeCompare(b.harvest_date)).slice(0, 24).map(a => (
                  <button key={a.id} onClick={() => jumpTo(a.harvest_date)} style={{
                    background: `${speciesColor(a.species)}22`, border: `1px solid ${speciesColor(a.species)}66`,
                    color: 'var(--cream)', borderRadius: 3, padding: '0.25rem 0.6rem', fontSize: '0.75rem', cursor: 'pointer',
                    boxShadow: a.harvest_date === selectedDay ? 'inset 0 0 0 1px var(--cream)' : undefined,
                  }}>
                    {new Date(a.harvest_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                    {' · '}{a.source || a.customers?.[0]?.customer_name || '?'}
                    {' · '}{a.head_count} {a.species}
                  </button>
                ))}
                {(hits ?? []).length > 24 && <span style={{ fontSize: '0.75rem', color: 'var(--tan)' }}>+{(hits ?? []).length - 24} more — narrow the search</span>}
              </div>
            )}
          </div>
        )}

        {loading ? (
          <p style={{ color: 'var(--tan)', textAlign: 'center', padding: '3rem' }}>Loading…</p>
        ) : view === 'calendar' ? (
          <CalendarView
            year={calYear} month={calMonth}
            apptByDate={apptByDate} blockedSet={blockedSet}
            selectedDay={selectedDay} multiSel={multiSel}
            onPrev={() => stepMonth(-1)}
            onNext={() => stepMonth(1)}
            onToday={() => { setCalYear(new Date().getFullYear()); setCalMonth(new Date().getMonth()) }}
            onSelectDay={handleDayClick}
            onNewOnDay={d => openNew(d)}
            dayAppts={dayAppts}
            dayBlocked={dayBlocked}
            onEdit={openEdit} onDelete={deleteAppt}
            onBlock={blockDate} onUnblock={unblockDate}
            drag={drag} moveCount={moveCount}
            moveUps={moveUps} moveUpFits={moveUpFits} onJumpTo={jumpTo}
            cal={cal} cutDays={pace?.cut_weekdays.length ?? 3} onOpenDays={load}
          />
        ) : (
          <ListView filtered={filtered} onEdit={openEdit} onDelete={deleteAppt} onNew={() => openNew()} />
        )}
      </div>

      {showForm && editing && (
        <Modal
          editing={editing} saving={saving} weekWarning={weekWarning(editing)}
          onChange={setEditing}
          onSave={save}
          onClose={() => { setShowForm(false); setEditing(null) }}
          onMoved={summary => { setShowForm(false); setEditing(null); load(); alert(summary) }}
        />
      )}

      {/* The booking in hand, following the mouse or finger */}
      {drag.dragging && (
        <div ref={drag.ghostRef} style={{
          position: 'fixed', left: 0, top: 0, zIndex: 80, pointerEvents: 'none', transform: 'translate(-9999px, 0)',
          background: '#2A1408', borderLeft: `4px solid ${speciesColor(drag.dragging.species)}`, borderRadius: 4,
          padding: '0.4rem 0.7rem', color: 'var(--cream)', fontSize: '0.82rem', fontWeight: 600, whiteSpace: 'nowrap', boxShadow: '0 6px 20px rgba(0,0,0,0.55)',
        }}>
          {apptName(drag.dragging)} · {drag.dragging.head_count} {drag.dragging.species}
          {drag.over && drag.over !== drag.dragging.harvest_date && <span style={{ color: 'var(--tan)' }}> → {shortDay(drag.over)}</span>}
        </div>
      )}
      {pending && (
        <MoveConfirm
          move={pending} all={appointments} cal={cal}
          block={blockedSet[pending.to] !== undefined ? decodeBlock(blockedSet[pending.to]) : null}
          holiday={HOLIDAYS[pending.to]}
          busy={moving} error={moveErr}
          onCancel={() => setPending(null)} onConfirm={confirmMove}
        />
      )}
      {notice && !pending && <MoveBar notice={notice} busy={moving} onClose={() => setNotice(null)} />}
    </div>
  )
}

// ── Calendar View ─────────────────────────────────────────────────────────────

function CalendarView({
  year, month, apptByDate, blockedSet, selectedDay, multiSel,
  onPrev, onNext, onToday, onSelectDay, onNewOnDay,
  dayAppts, dayBlocked, onEdit, onDelete, onBlock, onUnblock,
  drag, moveCount, moveUps, moveUpFits, onJumpTo, cal, cutDays, onOpenDays,
}: {
  year: number; month: number
  apptByDate:  Record<string, HarvestAppointment[]>
  blockedSet:  Record<string, string>
  selectedDay: string | null
  multiSel:    Set<string>
  onPrev: () => void; onNext: () => void; onToday: () => void
  onSelectDay:  (d: string, mods: { toggle: boolean; range: boolean }) => void
  onNewOnDay:   (d: string) => void
  dayAppts:    HarvestAppointment[]
  dayBlocked:  string | undefined
  onEdit:      (a: HarvestAppointment) => void
  onDelete:    (id: string) => void
  onBlock:     (date: string, reason: string) => void
  onUnblock:   (date: string) => void
  drag:        BookingDrag
  /** Goes up each time a booking moves. */
  moveCount:   number
  moveUps:     HarvestAppointment[]
  moveUpFits:  Record<string, string | null>
  onJumpTo:    (date: string) => void
  /** The weekly limit, open days, marks and every booking (not just search hits). */
  cal:         KillCalendar
  cutDays:     number
  /** An extra kill day was opened or closed. */
  onOpenDays:  () => void
}) {
  // Billed or not, for bookings on or before today (later ones can't be billed yet).
  const billing = useBilling(dayAppts.filter(a => a.harvest_date <= shopToday()).map(a => a.id))
  const today    = isoDate()
  const firstDow = startOfMonth(year, month).getDay()
  const numDays  = daysInMonth(year, month)
  const cells: (number|null)[] = [...Array(firstDow).fill(null), ...Array.from({length: numDays}, (_,i)=>i+1)]
  while (cells.length % 7 !== 0) cells.push(null)
  const [blockReason, setBlockReason] = useState('')
  const [blockType,   setBlockType]   = useState<'closed' | 'full'>('closed')

  function dateStr(day: number) {
    return `${year}-${String(month+1).padStart(2,'0')}-${String(day).padStart(2,'0')}`
  }

  // Monthly species totals for the header
  const monthTotals: Record<string, number> = {}
  for (const [date, appts] of Object.entries(apptByDate)) {
    if (!date.startsWith(`${year}-${String(month+1).padStart(2,'0')}`)) continue
    for (const a of appts) {
      monthTotals[a.species] = (monthTotals[a.species] ?? 0) + (a.head_count ?? 1)
    }
  }

  return (
    <div style={{ display: 'flex', gap: '1.25rem', alignItems: 'flex-start', flexWrap: 'wrap' }}>

      {/* Calendar grid */}
      <div style={{ flex: '1 1 520px', minWidth: 0, background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.2)', borderRadius: '4px', overflow: 'hidden' }}>

        {/* Month nav */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.9rem 1.25rem', borderBottom: '1px solid rgba(166,120,90,0.15)' }}>
          <button data-cal-step="-1" onClick={onPrev} aria-label="Previous month" style={navBtn()}>‹</button>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontFamily: 'Georgia, serif', fontSize: '1.15rem', fontWeight: 700, color: 'var(--cream)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
              {MONTH_NAMES[month]} {year}
            </div>
            {/* Monthly species counts */}
            {Object.keys(monthTotals).length > 0 && (
              <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'center', marginTop: '0.3rem', flexWrap: 'wrap' }}>
                {SPECIES.filter(s => monthTotals[s]).map(s => (
                  <span key={s} style={{ fontSize: '0.7rem', color: speciesColor(s), fontWeight: 600 }}>
                    {SPECIES_EMOJI[s]} {monthTotals[s]} {s}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button onClick={onToday} style={{ ...navBtn(), fontSize: '0.7rem', padding: '0.3rem 0.7rem' }}>Today</button>
            <button data-cal-step="1" onClick={onNext} aria-label="Next month" style={navBtn()}>›</button>
          </div>
        </div>

        {/* Day-of-week headers */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', background: 'rgba(0,0,0,0.3)' }}>
          {DAY_NAMES.map(d => (
            <div key={d} style={{ textAlign: 'center', padding: '0.45rem', fontSize: '0.68rem', color: 'var(--light-brown)', letterSpacing: '0.1em', textTransform: 'uppercase' }}>{d}</div>
          ))}
        </div>

        {/* Week cells */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)' }}>
          {cells.map((day, i) => {
            if (!day) return <div key={`e${i}`} style={{ minHeight: '95px', borderRight: '1px solid rgba(166,120,90,0.08)', borderBottom: '1px solid rgba(166,120,90,0.08)', background: 'rgba(0,0,0,0.15)' }} />

            const ds         = dateStr(day)
            const appts      = apptByDate[ds] ?? []
            const isToday    = ds === today
            const isSel      = ds === selectedDay
            const isMulti    = multiSel.has(ds)
            const isDrop     = drag.over === ds && drag.dragging?.harvest_date !== ds
            const isHoliday  = !!HOLIDAYS[ds]
            const isBlocked  = blockedSet[ds] !== undefined
            const blockInfo  = isBlocked ? decodeBlock(blockedSet[ds]) : null
            const isFull     = blockInfo?.type === 'full'
            const isClosed   = isBlocked && !isFull
            // Days still to come: open for kills or not, and the week's count.
            const ahead      = ds > today
            const killDay    = ahead && isKillDay(ds, cal.rules) && !isHoliday && !isClosed
            const week       = killDay ? checkDay(ds, 0, cal) : null
            const noRoom     = !!week && !roomInHead(week.room, cal.rules)
            const notOpen    = ahead && !isKillDay(ds, cal.rules) && !isBlocked && !isHoliday

            // Species counts for this day
            const dayCounts: Record<string, number> = {}
            for (const a of appts) dayCounts[a.species] = (dayCounts[a.species] ?? 0) + (a.head_count ?? 1)

            const baseBg = isSel ? 'rgba(117,71,27,0.4)' : isToday ? 'rgba(117,71,27,0.18)' : 'transparent'
            const cellBg = isFull || noRoom
              ? `linear-gradient(rgba(217,119,6,0.18),rgba(217,119,6,0.18)),${baseBg}`
              : isClosed
              ? `repeating-linear-gradient(45deg,rgba(80,80,80,0.25) 0px,rgba(80,80,80,0.25) 3px,${baseBg} 3px,${baseBg} 9px)`
              : isHoliday
              ? `linear-gradient(rgba(200,50,50,0.08),rgba(200,50,50,0.08)),${baseBg}`
              : notOpen && !isSel
              ? 'rgba(0,0,0,0.18)'
              : baseBg

            return (
              <div key={ds} data-day={ds}
                onMouseDown={e => { if (e.shiftKey) e.preventDefault() }}
                onClick={e => onSelectDay(ds, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })} style={{
                minHeight: '95px', padding: '0.35rem 0.4rem',
                borderRight: '1px solid rgba(166,120,90,0.08)',
                borderBottom: '1px solid rgba(166,120,90,0.08)',
                cursor: 'pointer', position: 'relative', transition: 'background 0.15s',
                background: isDrop ? 'rgba(201,168,130,0.28)' : cellBg,
                boxShadow: isDrop ? `inset 0 0 0 2px ${ds < today ? '#EF4444' : isBlocked || isHoliday || notOpen || noRoom ? '#F59E0B' : 'var(--cream)'}` : isMulti ? 'inset 0 0 0 2px #4CAF50' : undefined,
                userSelect: isMulti ? 'none' : undefined,
              }}>
                {/* Date number */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.2rem' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: isToday ? 700 : 400, color: isToday ? 'var(--tan)' : 'var(--off-white)' }}>
                    {isToday
                      ? <span style={{ background: 'var(--med-brown)', borderRadius: '50%', width: '20px', height: '20px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{day}</span>
                      : day}
                  </span>
                  {isHoliday && (
                    <span title={HOLIDAYS[ds]} style={{ fontSize: '0.58rem', background: 'rgba(200,50,50,0.35)', color: '#fca5a5', borderRadius: '2px', padding: '0 3px', lineHeight: '14px', cursor: 'help' }}>
                      USDA
                    </span>
                  )}
                </div>

                {/* Blocked label */}
                {(isFull || noRoom) && (
                  <div style={{ fontSize: '0.58rem', color: '#D97706', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '0.2rem', fontWeight: 700 }}>
                    Full
                  </div>
                )}
                {isClosed && (
                  <div style={{ fontSize: '0.58rem', color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '0.2rem' }}>
                    Closed
                  </div>
                )}

                {week && (
                  <div title="Animal units booked this week, and the week's limit" style={{ fontSize: '0.62rem', fontWeight: 700, marginBottom: '0.2rem', color: noRoom ? '#D97706' : '#6dbf6d' }}>
                    {fmtUnits(week.booked)} of {fmtUnits(week.limit)}
                    {cal.rules.open_kill_days[ds] !== undefined && ' · opened'}
                  </div>
                )}

                {/* Species count badges */}
                {Object.keys(dayCounts).length > 0 && (
                  <div style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap', marginBottom: '0.25rem' }}>
                    {SPECIES.filter(s => dayCounts[s]).map(s => (
                      <span key={s} style={{ fontSize: '0.6rem', background: `${speciesColor(s)}22`, border: `1px solid ${speciesColor(s)}66`, color: speciesColor(s), borderRadius: '3px', padding: '0 4px', lineHeight: '14px', fontWeight: 700 }}>
                        {dayCounts[s]}×{s[0]}
                      </span>
                    ))}
                  </div>
                )}

                {/* Appointment pills — producer name colored by species */}
                {appts.slice(0, 3).map(a => {
                  const src = canMove(a) ? drag.source(a) : null
                  return (
                  <div key={a.id} {...src} style={{
                    ...src?.style, opacity: drag.dragging?.id === a.id ? 0.45 : 1,
                    fontSize: '0.67rem',
                    background: `${speciesColor(a.species)}22`,
                    borderLeft: `2px solid ${speciesColor(a.species)}`,
                    padding: '0.12rem 0.3rem', marginBottom: '0.18rem',
                    borderRadius: '2px', color: 'var(--cream)',
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  }}>
                    {a.kill_only && <span title="Kill only — not processed here" style={{ color: KILL_ONLY_CLR, fontWeight: 700 }}>🔪 </span>}
                    {a.move_up && <span title="Asked to move up if possible" style={{ color: MOVE_UP_CLR }}>⏫ </span>}
                    {abbrevProducer(a.source || a.customers?.[0]?.customer_name || '')}
                    {a.head_count > 1 ? ` ×${a.head_count}` : ''}
                  </div>
                  )
                })}
                {appts.length > 3 && <div style={{ fontSize: '0.62rem', color: 'var(--tan)' }}>+{appts.length - 3} more</div>}

                {/* Quick-add */}
                {appts.length === 0 && !isBlocked && !notOpen && (
                  <button onClick={e => { e.stopPropagation(); onNewOnDay(ds) }} title="Add appointment"
                    style={{ position: 'absolute', bottom: '4px', right: '4px', background: 'transparent', border: 'none', color: 'rgba(166,120,90,0.35)', fontSize: '1rem', cursor: 'pointer', lineHeight: 1, padding: '2px' }}>
                    +
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <div style={{ flex: '0 0 300px', maxWidth: '100%', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Day detail panel */}
      <div style={{ background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.2)', borderRadius: '4px', overflow: 'hidden' }}>
        {selectedDay ? (
          <>
            {/* Panel header */}
            <div style={{ padding: '0.9rem 1.1rem', borderBottom: '1px solid rgba(166,120,90,0.15)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.3rem' }}>
                <span style={{ fontFamily: 'Georgia, serif', fontSize: '0.9rem', fontWeight: 700, color: 'var(--cream)' }}>
                  {new Date(selectedDay + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
                </span>
                <button onClick={() => onNewOnDay(selectedDay)} style={btnStyle('var(--med-brown)','var(--cream)')}>+ Add</button>
              </div>

              {/* USDA holiday notice */}
              {HOLIDAYS[selectedDay] && (
                <div style={{ fontSize: '0.75rem', color: '#fca5a5', background: 'rgba(200,50,50,0.15)', border: '1px solid rgba(200,50,50,0.3)', borderRadius: '3px', padding: '0.3rem 0.6rem', marginBottom: '0.4rem' }}>
                  🚫 USDA Holiday: {HOLIDAYS[selectedDay]}
                </div>
              )}

              {/* Species totals for day */}
              {dayAppts.length > 0 && (
                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.4rem' }}>
                  {SPECIES.filter(s => dayAppts.some(a => a.species === s)).map(s => {
                    const total = dayAppts.filter(a => a.species === s).reduce((n, a) => n + (a.head_count ?? 1), 0)
                    return (
                      <span key={s} style={{ fontSize: '0.75rem', color: speciesColor(s), fontWeight: 700 }}>
                        {SPECIES_EMOJI[s]} {total} {s}
                      </span>
                    )
                  })}
                </div>
              )}

              <WeekRoom key={selectedDay} date={selectedDay} cal={cal} cutDays={cutDays} onChanged={onOpenDays} />

              {/* Block / Unblock */}
              {dayBlocked !== undefined ? (() => {
                const info = decodeBlock(dayBlocked)
                return (
                  <div>
                    <div style={{ fontSize: '0.75rem', marginBottom: '0.4rem',
                      color: info.type === 'full' ? '#D97706' : '#9CA3AF' }}>
                      {info.type === 'full' ? '⚠ Full' : '🔒 Closed'}
                      {info.note ? `: ${info.note}` : ''}
                    </div>
                    <button onClick={() => onUnblock(selectedDay)} style={{ ...btnStyle('rgba(100,100,100,0.3)','#9CA3AF'), fontSize: '0.75rem', padding: '0.3rem 0.7rem' }}>
                      ✓ Mark Available
                    </button>
                  </div>
                )
              })() : (
                <div>
                  <div style={{ display: 'flex', gap: '0.25rem', marginBottom: '0.4rem' }}>
                    {(['closed', 'full'] as const).map(t => (
                      <button key={t} onClick={() => setBlockType(t)} style={{
                        background: blockType === t ? (t === 'full' ? 'rgba(217,119,6,0.3)' : 'rgba(100,100,100,0.3)') : 'rgba(255,255,255,0.04)',
                        border: `1px solid ${blockType === t ? (t === 'full' ? 'rgba(217,119,6,0.5)' : 'rgba(150,150,150,0.4)') : 'rgba(166,120,90,0.2)'}`,
                        color: blockType === t ? (t === 'full' ? '#D97706' : '#9CA3AF') : 'var(--tan)',
                        borderRadius: '3px', padding: '0.25rem 0.65rem', fontSize: '0.73rem', cursor: 'pointer', fontWeight: blockType === t ? 700 : 400,
                      }}>
                        {t === 'closed' ? '🔒 Closed' : '⚠ Full'}
                      </button>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                    <input
                      value={blockReason} onChange={e => setBlockReason(e.target.value)}
                      placeholder="Note (optional)"
                      style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(166,120,90,0.25)', borderRadius: '3px', padding: '0.3rem 0.5rem', color: 'var(--cream)', fontSize: '0.75rem' }}
                    />
                    <button onClick={() => { onBlock(selectedDay, encodeBlock(blockType, blockReason)); setBlockReason('') }}
                      style={{ ...btnStyle(blockType === 'full' ? 'rgba(217,119,6,0.25)' : 'rgba(180,60,60,0.3)', blockType === 'full' ? '#D97706' : '#fca5a5'), fontSize: '0.75rem', padding: '0.3rem 0.6rem', whiteSpace: 'nowrap' }}>
                      Mark
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Appointment cards */}
            {dayAppts.length === 0 ? (
              <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--tan)', fontSize: '0.85rem' }}>No appointments this day</div>
            ) : (
              <div style={{ padding: '0.75rem', maxHeight: '60vh', overflowY: 'auto' }}>
                {dayAppts.length > 1 && (
                  <div style={{ fontSize: '0.72rem', color: 'var(--light-brown)', marginBottom: '0.5rem' }}>First booked at the top. Move the bottom ones back first.</div>
                )}
                {dayAppts.map(a => (
                  <div key={a.id} style={{ display: 'flex', background: `${speciesColor(a.species)}11`, border: `1px solid ${speciesColor(a.species)}44`, borderRadius: '4px', marginBottom: '0.5rem', overflow: 'hidden', opacity: drag.dragging?.id === a.id ? 0.45 : 1 }}>
                  {canMove(a) && <Grip source={drag.source(a, { grip: true })} label={apptName(a)} />}
                  <div style={{ flex: 1, minWidth: 0, padding: '0.75rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.3rem' }}>
                      <div>
                        <span style={{ fontWeight: 700, color: speciesColor(a.species), fontSize: '0.88rem' }}>{a.species}</span>
                        <span style={{ color: 'var(--cream)', fontSize: '0.88rem' }}> · {a.head_count} head</span>
                        {a.kill_only && <KillOnlyBadge />}
                        {a.move_up && <MoveUpBadge />}
                        <BilledBadge b={billing[a.id]} />
                      </div>
                      <div style={{ display: 'flex', gap: '0.35rem' }}>
                        <button onClick={() => onEdit(a)} style={smallBtn()}>✎</button>
                        <button onClick={() => onDelete(a.id)} style={smallBtn('rgba(180,60,60,0.3)','#f08080')}>✕</button>
                      </div>
                    </div>
                    {a.source && <div style={{ fontSize: '0.75rem', color: 'var(--tan)', marginBottom: '0.25rem' }}>📍 {a.source}</div>}
                    {a.customers?.map(c => (
                      <div key={c.id} style={{ fontSize: '0.75rem', color: 'var(--off-white)', display: 'flex', justifyContent: 'space-between' }}>
                        <span>{c.customer_name} <span style={{ color: 'var(--tan)' }}>({c.portion})</span>{c.payment_responsibility === 'customer' && <span title="This customer pays for processing" style={{ marginLeft: '0.35rem' }}>💳</span>}</span>
                        <span>{c.linked_cutting_instruction_id ? <span style={{ color: '#6dbf6d' }}>✅</span> : <span style={{ color: '#f0c040' }}>⚠</span>}</span>
                      </div>
                    ))}
                    <div style={{ marginTop: '0.4rem' }}>
                      <span style={{ fontSize: '0.68rem', padding: '0.12rem 0.45rem', borderRadius: '3px', background: 'rgba(0,0,0,0.3)', color: 'var(--cream)' }}>
                        {STATUS_LABELS[a.status] ?? a.status}
                      </span>
                      {a.booking_no && <span title="Booking number. Type it on the QuickBooks invoice to tie the two together." style={{ fontSize: '0.68rem', color: 'var(--tan)', marginLeft: '0.5rem' }}>{a.booking_no}</span>}
                    </div>
                    {a.created_at && <div style={{ fontSize: '0.72rem', color: 'var(--off-white)', marginTop: '0.35rem' }}>Booked on {new Date(bookedOn(a) + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</div>}
                    <KillDateLine appointmentId={a.id} version={moveCount} />
                  </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div style={{ padding: '2.5rem 1.5rem', textAlign: 'center', color: 'var(--tan)', fontSize: '0.85rem' }}>
            <div style={{ fontSize: '2rem', marginBottom: '0.75rem' }}>📅</div>
            Click a day to see appointments
            <div style={{ fontSize: '0.72rem', color: 'var(--light-brown)', marginTop: '0.9rem', lineHeight: 1.5 }}>
              Tip: <b>Ctrl/⌘-click</b> to pick multiple days,<br/><b>Shift-click</b> for a range — then batch-close them.<br/>
              <b>Drag</b> a booking to another day to move it.
            </div>
          </div>
        )}
      </div>
      <MoveUpList list={moveUps} fits={moveUpFits} drag={drag} onOpenDay={onJumpTo} />
      </div>
    </div>
  )
}

// ── List View ─────────────────────────────────────────────────────────────────

function ListView({ filtered, onEdit, onDelete, onNew }: {
  filtered: HarvestAppointment[]
  onEdit:   (a: HarvestAppointment) => void
  onDelete: (id: string) => void
  onNew:    () => void
}) {
  const billing = useBilling(filtered.filter(a => a.harvest_date <= shopToday()).slice(0, 150).map(a => a.id))
  if (filtered.length === 0) return (
    <div style={{ textAlign: 'center', padding: '4rem', color: 'var(--tan)' }}>
      <p style={{ fontSize: '1.1rem', marginBottom: '1rem' }}>No appointments found.</p>
      <button onClick={onNew} style={btnStyle('var(--med-brown)')}>+ New Appointment</button>
    </div>
  )
  return (
    <div style={{ background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.2)', borderRadius: '4px', overflow: 'hidden' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
        <thead>
          <tr style={{ background: 'rgba(0,0,0,0.4)' }}>
            {['Harvest Date','Species','Head','Producer / Source','Customer(s)','Status','Instructions','Days Out',''].map(h => (
              <th key={h} style={{ padding: '0.75rem 1rem', textAlign: 'left', color: 'var(--light-brown)', fontSize: '0.68rem', letterSpacing: '0.12em', textTransform: 'uppercase', fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {filtered.map((a, i) => {
            const allReady = a.customers?.every(c => !!c.linked_cutting_instruction_id)
            const someNeed = a.customers?.some(c => !c.linked_cutting_instruction_id)
            return (
              <tr key={a.id} style={{ borderTop: i>0 ? '1px solid rgba(166,120,90,0.1)' : undefined, background: STATUS_COLORS[a.status] ?? 'transparent' }}>
                <td style={td()}>{new Date(a.harvest_date+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}
                  {a.created_at && <div style={{ fontSize: '0.72rem', color: 'var(--tan)', marginTop: '0.15rem' }}>booked {new Date(bookedOn(a)+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}</div>}
                </td>
                <td style={td()}><span style={{ color: speciesColor(a.species), fontWeight: 700 }}>{SPECIES_EMOJI[a.species] ?? ''} {a.species}</span></td>
                <td style={td()}>{a.head_count}</td>
                <td style={td()}>{a.source || '—'}{a.kill_only && <KillOnlyBadge />}{a.move_up && <MoveUpBadge />}</td>
                <td style={td()}>{a.customers?.map(c=>`${c.customer_name}${c.portion!=='Whole'?` (${c.portion})`:''}`).join(', ') || '—'}</td>
                <td style={td()}><span style={{ padding:'0.2rem 0.55rem', borderRadius:'3px', fontSize:'0.73rem', background:'rgba(0,0,0,0.3)', color:'var(--cream)' }}>{STATUS_LABELS[a.status]??a.status}</span><BilledBadge b={billing[a.id]} /></td>
                <td style={td()}>{allReady ? <span style={{ color:'#6dbf6d' }}>✅ Ready</span> : someNeed ? <span style={{ color:'#f0c040' }}>⚠ Needed</span> : '—'}</td>
                <td style={td()}>{daysOut(a.harvest_date)}</td>
                <td style={{ ...td(), whiteSpace:'nowrap' }}>
                  <button onClick={() => onEdit(a)} style={{ ...smallBtn(), marginRight:'0.4rem' }}>✎ Edit</button>
                  <button onClick={() => onDelete(a.id)} style={smallBtn('rgba(180,60,60,0.3)','#f08080')}>✕</button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Edit Modal ────────────────────────────────────────────────────────────────

function Modal({ editing, saving, weekWarning, onChange, onSave, onClose, onMoved }: {
  editing:  Partial<HarvestAppointment>
  saving:   boolean
  /** Over the weekly limit or not an open day; blank when it fits. */
  weekWarning: string
  // Dispatch (not a plain setter) so async who-pays predictions can merge via
  // functional updates without clobbering fields typed in the meantime.
  onChange: React.Dispatch<React.SetStateAction<Partial<HarvestAppointment> | null>>
  onSave:   () => void
  onClose:  () => void
  /** Part of this booking was moved to another day; close and reload. */
  onMoved:  (summary: string) => void
}) {
  // Producer-level who-pays default, learned from this producer's history.
  // Applied to rows with no name yet and to newly added rows; a named row
  // either carries its own history or a deliberate choice.
  const [producerDefault, setProducerDefault] = useState<'producer' | 'customer' | null>(null)
  const src = (editing.source ?? '').trim()
  useEffect(() => {
    if (src.length < 2) { setProducerDefault(null); return }
    const t = setTimeout(async () => {
      const p = await fetchPayerPrediction('', src)
      setProducerDefault(p)
      if (!p) return
      onChange(prev => prev
        ? { ...prev, customers: (prev.customers ?? []).map(c => c.customer_name.trim() === '' ? { ...c, payment_responsibility: p } : c) }
        : prev)
    }, 400)
    return () => clearTimeout(t)
  }, [src, onChange])

  return (
    <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.7)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:50, padding:'1rem' }} onClick={onClose}>
      <div style={{ background:'var(--dark)', border:'1px solid rgba(166,120,90,0.3)', borderRadius:'6px', padding:'2rem', width:'100%', maxWidth:'640px', maxHeight:'90vh', overflowY:'auto' }} onClick={e=>e.stopPropagation()}>
        <h2 style={{ margin:'0 0 1.5rem', color:'var(--cream)', fontSize:'1.1rem', textTransform:'uppercase', letterSpacing:'0.08em' }}>
          {editing.id ? 'Edit Appointment' : 'New Appointment'}
        </h2>

        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'1rem', marginBottom:'1rem' }}>
          <Field label="Harvest Date">
            <input type="date" value={editing.harvest_date??''} onChange={e=>onChange({...editing,harvest_date:e.target.value})} style={inputStyle()} />
          </Field>
          <Field label="Receive Date">
            <input type="date" value={editing.receive_date || dayBefore(editing.harvest_date ?? '')} onChange={e=>onChange({...editing,receive_date:e.target.value})} style={inputStyle()} />
          </Field>
          <Field label="Species">
            <select value={editing.species??'Beef'} onChange={e=>onChange({...editing,species:e.target.value as any})} style={{ ...inputStyle(), color: speciesColor(editing.species??'') }}>
              {SPECIES.map(s=><option key={s}>{s}</option>)}
            </select>
          </Field>
          <Field label="Head Count">
            <input type="number" min={1} value={editing.head_count??1} onChange={e=>onChange({...editing,head_count:parseInt(e.target.value)})} style={inputStyle()} />
          </Field>
          <Field label="Status">
            <select value={editing.status??'Booked'} onChange={e=>onChange({...editing,status:e.target.value as any})} style={{ ...inputStyle(), color: statusColor(editing.status??'Booked'), fontWeight: 600 }}>
              {STATUSES.map(s=><option key={s} value={s} style={{ color: statusColor(s), background: STATUS_OPT_BG, fontWeight: 600 }}>{STATUS_LABELS[s]}</option>)}
            </select>
          </Field>
          {/* Charlie, 2026-10-01: "Need a kill only indicator. Something we
              don't intend on processing." The carcass leaves whole; it never
              goes on the cut schedule. */}
          <Field label="Kill Only">
            <label style={{ display:'flex', alignItems:'center', gap:'0.5rem', cursor:'pointer', color: editing.kill_only ? KILL_ONLY_CLR : 'var(--cream)', fontSize:'0.88rem', minHeight: 36 }}>
              <input type="checkbox" checked={!!editing.kill_only} onChange={e=>onChange({...editing,kill_only:e.target.checked})} style={{ width: 16, height: 16, accentColor: KILL_ONLY_CLR }} />
              {editing.kill_only ? '🔪 Kill only — not processed here' : 'Slaughter only, no processing'}
            </label>
          </Field>
          {/* Charlie, 2026-12-26: "when we are booking I think we should add a
              move forward if possible option? We get asked this so much." */}
          <Field label="Earlier Day">
            <label style={{ display:'flex', alignItems:'center', gap:'0.5rem', cursor:'pointer', color: editing.move_up ? MOVE_UP_CLR : 'var(--cream)', fontSize:'0.88rem', minHeight: 36 }}>
              <input type="checkbox" checked={!!editing.move_up} onChange={e=>onChange({...editing,move_up:e.target.checked})} style={{ width: 16, height: 16, accentColor: MOVE_UP_CLR }} />
              Move up if possible
            </label>
          </Field>
          {/* Charlie, 2026-11-11: flagged at booking, billed as flat fees from
              the price list (Outdoor Kill Fee, Rush Order Fee). */}
          <Field label="Extra Fees">
            <div style={{ display:'flex', gap:'1rem', flexWrap:'wrap', minHeight: 36, alignItems:'center' }}>
              <label style={{ display:'flex', alignItems:'center', gap:'0.4rem', cursor:'pointer', color:'var(--cream)', fontSize:'0.88rem' }}>
                <input type="checkbox" checked={!!editing.outdoor_kill} onChange={e=>onChange({...editing,outdoor_kill:e.target.checked})} style={{ width: 16, height: 16 }} />
                Outdoor kill
              </label>
              <label style={{ display:'flex', alignItems:'center', gap:'0.4rem', cursor:'pointer', color:'var(--cream)', fontSize:'0.88rem' }}>
                <input type="checkbox" checked={!!editing.rush} onChange={e=>onChange({...editing,rush:e.target.checked})} style={{ width: 16, height: 16 }} />
                Rush order
              </label>
            </div>
          </Field>
        </div>

        {/* Charlie, 2026-12-26: count who books by text for 30 days before
            building anything that answers them. Asked once per new booking. */}
        <Field label="How did it come in?">
          <div style={{ display:'flex', gap:'0.4rem', flexWrap:'wrap', marginBottom:'1rem' }}>
            {CAME_IN_BY.map(o => {
              const on = editing.came_in_by === o.key
              return (
                <button key={o.key} type="button" aria-pressed={on} onClick={()=>onChange(prev=>prev ? {...prev, came_in_by: o.key} : prev)}
                  style={{ ...btnStyle(on ? 'var(--med-brown)' : 'transparent', on ? 'var(--cream)' : 'var(--tan)'), border:`1px solid ${on ? 'var(--light-brown)' : 'rgba(166,120,90,0.3)'}`, minHeight: 40 }}>
                  {o.label}
                </button>
              )
            })}
          </div>
        </Field>

        {weekWarning && (
          <div style={{ margin:'0 0 1rem', padding:'0.6rem 0.85rem', background:'rgba(245,158,11,0.12)', border:'1px solid rgba(245,158,11,0.45)', borderRadius:'4px', color:'#F59E0B', fontSize:'0.83rem', lineHeight:1.4 }}>
            ⚠️ {weekWarning} Saving will ask you to confirm.
          </div>
        )}

        <Field label="Source / Ranch / Producer">
          <SourceInput value={editing.source??''} onChange={v=>onChange({...editing,source:v})} />
        </Field>
        {/* Who the producer's share is invoiced to in QuickBooks — so In the
            Building finds the invoice by customer, not spelling (2026-09-14). */}
        <QboPicker
          label="Producer's QuickBooks customer"
          scope="producer"
          name={editing.source ?? ''}
          value={editing.producer_qbo_customer_id ? { id: editing.producer_qbo_customer_id, name: editing.producer_qbo_name ?? editing.producer_qbo_customer_id } : null}
          onChange={v=>onChange(prev=>prev ? {...prev, producer_qbo_customer_id: v?.id ?? null, producer_qbo_name: v?.name ?? null} : prev)}
        />
        <div style={{height:'0.75rem'}}/>
        <Field label="Producer Phone / Email">
          <input value={editing.producer_contact??''} onChange={e=>onChange({...editing,producer_contact:e.target.value})} style={inputStyle()} placeholder="Phone or email — for scheduling contact" />
          {!editing.id && (editing.came_in_by === 'phone' || editing.came_in_by === 'walk_in') && (
            <div style={{ marginTop:'0.35rem', fontSize:'0.76rem', color:'var(--tan)' }}>
              With a cell number here, the app writes a text with their date for you to send.
            </div>
          )}
        </Field>
        <div style={{height:'0.75rem'}}/>
        <Field label="Notes">
          <textarea value={editing.notes??''} onChange={e=>onChange({...editing,notes:e.target.value})} style={{...inputStyle(),minHeight:'70px',resize:'vertical'}} />
        </Field>

        {/* Customers */}
        <div style={{ marginTop:'1.5rem' }}>
          <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'0.75rem' }}>
            <span style={{ color:'var(--light-brown)', fontSize:'0.73rem', letterSpacing:'0.12em', textTransform:'uppercase' }}>Customers</span>
            <button onClick={()=>onChange({...editing,customers:[...(editing.customers??[]),{...blankCustomer(),payment_responsibility:producerDefault ?? 'producer'}]})} style={smallBtn()}>+ Add</button>
          </div>
          {(editing.customers??[]).map((c,idx)=>(
            <div key={c.id} style={{ background:'rgba(255,255,255,0.04)', border:'1px solid rgba(166,120,90,0.15)', borderRadius:'4px', padding:'1rem', marginBottom:'0.75rem' }}>
              <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'0.75rem' }}>
                <Field label="Name">
                  <CustomerNameInput
                    customer={c}
                    producerSource={editing.source ?? ''}
                    onChange={updates=>onChange(prev=>{if(!prev)return prev;const cs=[...(prev.customers??[])];cs[idx]={...cs[idx],...updates};return {...prev,customers:cs}})}
                  />
                </Field>
                <Field label="Portion">
                  <select value={c.portion} onChange={e=>{const cs=[...(editing.customers??[])];cs[idx]={...c,portion:e.target.value};onChange({...editing,customers:cs})}} style={inputStyle()}>
                    {PORTIONS.map(p=><option key={p}>{p}</option>)}
                  </select>
                </Field>
                <Field label="Who Pays for Processing">
                  <select value={c.payment_responsibility ?? 'producer'} onChange={e=>{const cs=[...(editing.customers??[])];cs[idx]={...c,payment_responsibility:e.target.value as 'producer'|'customer'};onChange({...editing,customers:cs})}} style={inputStyle()}>
                    <option value="producer">Producer pays</option>
                    <option value="customer">This customer pays</option>
                  </select>
                </Field>
                <Field label="Contact">
                  <select value={c.contact_preference} onChange={e=>{const cs=[...(editing.customers??[])];cs[idx]={...c,contact_preference:e.target.value};onChange({...editing,customers:cs})}} style={inputStyle()}>
                    {CONTACTS.map(p=><option key={p}>{p}</option>)}
                  </select>
                </Field>
                <Field label="Contact Value">
                  <input value={c.contact_value} onChange={e=>{const cs=[...(editing.customers??[])];cs[idx]={...c,contact_value:e.target.value};onChange({...editing,customers:cs})}} style={inputStyle()} placeholder="email or phone" />
                </Field>
              </div>
              {/* The buyer on a fair animal, or any customer billed for their own share. */}
              <QboPicker
                label={c.payment_responsibility === 'customer' ? "This customer's QuickBooks customer — billed here" : "QuickBooks customer (if they're billed)"}
                scope="customer"
                name={c.customer_name ?? ''}
                value={c.qbo_customer_id ? { id: c.qbo_customer_id, name: c.qbo_display_name ?? c.qbo_customer_id } : null}
                onChange={v=>onChange(prev=>{if(!prev)return prev;const cs=[...(prev.customers??[])];cs[idx]={...cs[idx],qbo_customer_id:v?.id??null,qbo_display_name:v?.name??null};return {...prev,customers:cs}})}
              />
              {(editing.customers??[]).length > 1 && (
                <button onClick={()=>onChange({...editing,customers:(editing.customers??[]).filter((_,i)=>i!==idx)})} style={{...smallBtn('rgba(180,60,60,0.2)','#f08080'),marginTop:'0.5rem',fontSize:'0.75rem'}}>Remove customer</button>
              )}
            </div>
          ))}
        </div>

        {/* Jill, 2026-10-14: "Move one animal from an appointment to the next
            day's kill." Only a saved booking with more than one head has
            anything to peel off. */}
        {editing.id && editing.harvest_date && (editing.head_count ?? 1) > 1 && (
          <MoveHeadPanel
            appointmentId={editing.id}
            harvestDate={editing.harvest_date}
            headCount={editing.head_count ?? 1}
            customers={editing.customers ?? []}
            onMoved={onMoved}
          />
        )}

        {overbookedBy(editing) > 0 && (
          <div style={{ marginTop:'1.25rem', padding:'0.6rem 0.85rem', background:'rgba(245,158,11,0.12)', border:'1px solid rgba(245,158,11,0.45)', borderRadius:'4px', color:'#F59E0B', fontSize:'0.83rem', lineHeight:1.4 }}>
            ⚠️ Customers add up to <strong>{fmtHead(claimedHead(editing.customers))} {(editing.species ?? 'animal').toLowerCase()}</strong> on a <strong>{editing.head_count ?? 1}-head</strong> appointment
            {' '}— {fmtHead(overbookedBy(editing))} too many. Raise the head count or trim a portion. Saving will ask you to confirm.
          </div>
        )}

        <div style={{ display:'flex', gap:'0.75rem', marginTop:'1.5rem', justifyContent:'flex-end' }}>
          <button onClick={onClose} style={btnStyle('transparent','var(--tan)')}>Cancel</button>
          <button onClick={onSave} disabled={saving} style={btnStyle(overbookedBy(editing) > 0 ? '#B45309' : 'var(--med-brown)')}>{saving?'Saving…':'Save Appointment'}</button>
        </div>
      </div>
    </div>
  )
}

// ── Customer name autocomplete ────────────────────────────────────────────────
function CustomerNameInput({
  customer, producerSource, onChange,
}: {
  customer: AppointmentCustomer
  producerSource: string
  onChange: (updated: Partial<AppointmentCustomer>) => void
}) {
  const [suggestions, setSuggestions] = useState<Customer[]>([])
  const [open,        setOpen]        = useState(false)
  const [timer,       setTimer]       = useState<ReturnType<typeof setTimeout> | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  function handleInput(val: string) {
    onChange({ customer_name: val, customer_id: null })  // clear link when typing
    if (timer) clearTimeout(timer)
    if (val.trim().length < 2) { setSuggestions([]); setOpen(false); return }
    const t = setTimeout(async () => {
      const data = await fetch(`/api/customers?search=${encodeURIComponent(val)}`).then(r => r.json()).catch(() => [])
      setSuggestions(Array.isArray(data) ? data.slice(0, 6) : [])
      setOpen(true)
    }, 220)
    setTimer(t)
  }

  function selectCustomer(c: Customer) {
    onChange({
      customer_id:        c.id,
      customer_name:      c.name,
      contact_preference: c.preferred_contact || 'Phone Call',
      contact_value:      c.phone || c.email || '',
    })
    setOpen(false)
    setSuggestions([])
    // Predict who pays from this customer's history (falling back to the
    // producer's pattern). Safe to land late: the parent merges functionally.
    fetchPayerPrediction(c.name, producerSource).then(p => {
      if (p) onChange({ payment_responsibility: p })
    })
  }

  return (
    <div ref={wrapRef} style={{ position: 'relative' }}>
      <div style={{ position: 'relative' }}>
        <input
          value={customer.customer_name}
          onChange={e => handleInput(e.target.value)}
          onFocus={() => { if (suggestions.length) setOpen(true) }}
          style={inputStyle()}
          placeholder="Customer name"
        />
        {customer.customer_id && (
          <span style={{ position: 'absolute', right: '0.5rem', top: '50%', transform: 'translateY(-50%)', fontSize: '0.7rem', color: '#4CAF50', pointerEvents: 'none' }}>
            ✓ linked
          </span>
        )}
      </div>
      {open && suggestions.length > 0 && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 100, background: '#2A1408', border: '1px solid rgba(166,120,90,0.4)', borderRadius: '0 0 4px 4px', boxShadow: '0 4px 16px rgba(0,0,0,0.5)', maxHeight: 220, overflowY: 'auto' }}>
          {suggestions.map(c => (
            <div
              key={c.id}
              onMouseDown={() => selectCustomer(c)}
              style={{ padding: '0.55rem 0.85rem', cursor: 'pointer', borderBottom: '1px solid rgba(166,120,90,0.1)' }}
              onMouseEnter={e => (e.currentTarget.style.background = 'rgba(232,136,58,0.1)')}
              onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
            >
              <div style={{ color: 'var(--cream)', fontSize: '0.85rem', fontWeight: 600 }}>{c.name}</div>
              <div style={{ color: 'var(--light-brown)', fontSize: '0.75rem' }}>
                {[c.ranch_name, c.phone, c.email].filter(Boolean).join(' · ')}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Source / ranch / producer autocomplete ───────────────────────────────────
// Free text, unlike the customer field — there is no producers table to link
// to. Suggestions come from names already in use, so variants like "Coffee
// Cattle Co" vs "Coffee Cattle Company" stop multiplying.
function SourceInput({
  value, onChange,
}: {
  value: string
  onChange: (val: string) => void
}) {
  const [suggestions, setSuggestions] = useState<{ name: string; uses: number }[]>([])
  const [open,        setOpen]        = useState(false)
  const [timer,       setTimer]       = useState<ReturnType<typeof setTimeout> | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  function handleInput(val: string) {
    onChange(val)
    if (timer) clearTimeout(timer)
    if (val.trim().length < 2) { setSuggestions([]); setOpen(false); return }
    const t = setTimeout(async () => {
      const data = await fetch(`/api/producers?search=${encodeURIComponent(val)}`).then(r => r.json()).catch(() => [])
      setSuggestions(Array.isArray(data) ? data : [])
      setOpen(true)
    }, 220)
    setTimer(t)
  }

  // An exact match is already the canonical spelling — nothing left to pick.
  const exact = suggestions.length === 1 && suggestions[0].name.toLowerCase() === value.trim().toLowerCase()

  return (
    <div ref={wrapRef} style={{ position: 'relative' }}>
      <input
        value={value}
        onChange={e => handleInput(e.target.value)}
        onFocus={() => { if (suggestions.length) setOpen(true) }}
        style={inputStyle()}
        placeholder="Ranch or producer name (shown on calendar)"
      />
      {open && suggestions.length > 0 && !exact && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 100, background: '#2A1408', border: '1px solid rgba(166,120,90,0.4)', borderRadius: '0 0 4px 4px', boxShadow: '0 4px 16px rgba(0,0,0,0.5)', maxHeight: 220, overflowY: 'auto' }}>
          {suggestions.map(s => (
            <div
              key={s.name}
              onMouseDown={() => { onChange(s.name); setOpen(false); setSuggestions([]) }}
              style={{ padding: '0.55rem 0.85rem', cursor: 'pointer', borderBottom: '1px solid rgba(166,120,90,0.1)', display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}
              onMouseEnter={e => (e.currentTarget.style.background = 'rgba(232,136,58,0.1)')}
              onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ color: 'var(--cream)', fontSize: '0.85rem', fontWeight: 600 }}>{s.name}</span>
              <span style={{ color: 'var(--light-brown)', fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                {s.uses}×
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Style helpers ─────────────────────────────────────────────────────────────

const KILL_ONLY_CLR = '#F97316'

/** Slaughter only — the carcass leaves whole, nothing to cut, nothing to
 *  schedule. Loud on purpose: a booking read as a cut job by mistake is a
 *  cut sheet somebody chases that was never coming. */
function KillOnlyBadge() {
  return (
    <span title="Kill only — not processed here" style={{
      marginLeft: '0.45rem', padding: '0.1rem 0.45rem', borderRadius: 3, fontSize: '0.66rem', fontWeight: 700,
      letterSpacing: '0.08em', textTransform: 'uppercase', whiteSpace: 'nowrap', verticalAlign: 'middle',
      background: `${KILL_ONLY_CLR}22`, border: `1px solid ${KILL_ONLY_CLR}88`, color: KILL_ONLY_CLR,
    }}>🔪 Kill only</span>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label style={{ display:'block', fontSize:'0.7rem', color:'var(--light-brown)', letterSpacing:'0.12em', textTransform:'uppercase', marginBottom:'0.35rem' }}>{label}</label>
      {children}
    </div>
  )
}

const inputStyle  = (): React.CSSProperties => ({ width:'100%', background:'rgba(255,255,255,0.06)', border:'1px solid rgba(166,120,90,0.3)', borderRadius:'3px', padding:'0.5rem 0.75rem', color:'var(--cream)', fontSize:'0.88rem', boxSizing:'border-box' })
const td          = (): React.CSSProperties => ({ padding:'0.75rem 1rem', color:'var(--off-white)', verticalAlign:'middle' })
const btnStyle    = (bg: string, color = 'var(--cream)'): React.CSSProperties => ({ background:bg, color, border:'none', borderRadius:'3px', padding:'0.5rem 1.1rem', fontSize:'0.82rem', fontWeight:600, cursor:'pointer', letterSpacing:'0.04em' })
const smallBtn    = (bg = 'rgba(166,120,90,0.2)', color = 'var(--tan)'): React.CSSProperties => ({ background:bg, color, border:'none', borderRadius:'3px', padding:'0.3rem 0.7rem', fontSize:'0.78rem', cursor:'pointer' })
const navBtn      = (): React.CSSProperties => ({ background:'rgba(166,120,90,0.15)', border:'1px solid rgba(166,120,90,0.2)', color:'var(--tan)', borderRadius:'3px', padding:'0.3rem 0.7rem', cursor:'pointer', fontSize:'1rem' })
