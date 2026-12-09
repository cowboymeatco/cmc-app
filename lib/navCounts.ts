'use client'
// The live numbers on the menu (what used to sit on the home tiles): one shared
// store so the sidebar and the home page make one set of requests, not two.
// Refreshed when the menu first shows, then at most every REFRESH_MS while the
// tab is open and visible.

import { useEffect, useSyncExternalStore } from 'react'
import { isoDate } from '@/lib/dates'
import type { NavBadgeKey } from '@/lib/nav'

export type NavCounts = Partial<Record<NavBadgeKey, number | null>> & { newCutInstr?: number }

const REFRESH_MS = 2 * 60 * 1000

let counts: NavCounts = {}
let loadedAt = 0
let inFlight = false
const listeners = new Set<() => void>()

function set(next: NavCounts) {
  counts = { ...counts, ...next }
  listeners.forEach(l => l())
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

const EMPTY: NavCounts = {}
const getSnapshot = () => counts
const getServerSnapshot = () => EMPTY

async function json(url: string): Promise<unknown> {
  const r = await fetch(url)
  return r.json()
}

// Red bubble: cutting instructions submitted since the Cutting Instructions
// page was last opened on this device. First visit just starts the clock so
// the bubble only ever counts genuinely new arrivals.
async function loadNewCutInstr() {
  let seenAt: string | null = null
  try { seenAt = localStorage.getItem('cutInstrSeenAt') } catch { return }
  if (!seenAt) {
    try { localStorage.setItem('cutInstrSeenAt', new Date().toISOString()) } catch { /* private browsing */ }
    return
  }
  try {
    const rows = await json(`/api/cutting-instructions?new_since=${encodeURIComponent(seenAt)}`)
    if (Array.isArray(rows)) set({ newCutInstr: rows.length })
  } catch { /* leave as is */ }
}

export async function refreshNavCounts(force = false) {
  if (inFlight) return
  if (!force && Date.now() - loadedAt < REFRESH_MS) return
  inFlight = true
  loadedAt = Date.now()
  const todayISO = isoDate()
  try {
    loadNewCutInstr()
    const [apptRes, procRes, delivRes, ordersRes, vaRes, cleanRes, kanbanRes, demandRes, textsRes] = await Promise.allSettled([
      json('/api/appointments'),
      json(`/api/processing/records?date=${todayISO}`),
      json(`/api/delivery?date=${todayISO}`),
      json('/api/orders'),
      json('/api/value-add'),
      // peek=1 — reading the menu must not open tonight's cleaning shift.
      json('/api/cleaning/shift?peek=1'),
      json('/api/kanban?count=1'),
      json('/api/demand?count=1'),
      json('/api/texts?view=drafts'),
    ])
    const arr = (r: PromiseSettledResult<unknown>): unknown[] | null =>
      r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : null
    const num = (r: PromiseSettledResult<unknown>, key: string): number | null => {
      if (r.status !== 'fulfilled' || !r.value || typeof r.value !== 'object') return null
      const v = (r.value as Record<string, unknown>)[key]
      return typeof v === 'number' ? v : null
    }

    type Appt  = { status: string; harvest_date: string; customers?: { linked_cutting_instruction_id: string }[] }
    const appts  = arr(apptRes) as Appt[] | null
    const procs  = arr(procRes)
    const deliv  = arr(delivRes)
    const ords   = arr(ordersRes) as { status: string }[] | null
    const vaJobs = arr(vaRes) as { status: string }[] | null

    const todayHarvest = appts ? appts.filter(a => a.harvest_date === todayISO && a.status !== 'Complete').length : null

    // Null until a shift exists for the night, so the menu shows nothing
    // rather than a misleading zero on a day nobody has started cleaning.
    const clean = cleanRes.status === 'fulfilled' ? cleanRes.value as { shift?: unknown; items?: { status: string }[] } | null : null

    set({
      schedule:   appts ? appts.filter(a => a.status !== 'Complete').length : null,
      receiving:  todayHarvest,
      harvest:    todayHarvest,
      cutInstr:   appts ? appts.filter(a => a.status !== 'Complete' && a.customers?.some(c => !c.linked_cutting_instruction_id)).length : null,
      processing: procs ? procs.length : null,
      delivery:   deliv ? deliv.length : null,
      orders:     ords ? ords.filter(o => o.status !== 'fulfilled').length : null,
      valueAdd:   vaJobs ? vaJobs.filter(j => j.status !== 'complete').length : null,
      cleaning:   clean?.shift && Array.isArray(clean.items) ? clean.items.filter(i => i.status === 'pending').length : null,
      // Kanban cards pulled and waiting on someone to place the order.
      kanban:     num(kanbanRes, 'count'),
      // Items the open orders are short that neither the freezer nor our own animals cover.
      demand:     num(demandRes, 'count'),
      // Customer texts drafted and waiting on the desk's yes.
      texts:      num(textsRes, 'drafts'),
    })
  } finally {
    inFlight = false
  }
}

/** Live menu counts. Starts loading on first use and refreshes while the tab is visible. */
export function useNavCounts(): NavCounts {
  const value = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  useEffect(() => {
    refreshNavCounts()
    const tick = () => { if (document.visibilityState === 'visible') refreshNavCounts() }
    const id = window.setInterval(tick, 30_000)
    document.addEventListener('visibilitychange', tick)
    return () => { window.clearInterval(id); document.removeEventListener('visibilitychange', tick) }
  }, [])
  return value
}

/** The Cutting Instructions page was just opened: nothing is new any more. */
export function clearNewCutInstr() {
  if (counts.newCutInstr) set({ newCutInstr: 0 })
}
