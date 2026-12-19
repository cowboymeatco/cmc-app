export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { sheetDemand } from '@/lib/smokehouseBook'
import { isoDate, addDaysISO } from '@/lib/dates'
import { projectedHangDays } from '@/lib/cutSchedule'
import {
  RACK_PRODUCTS, RECENT_CUT_DAYS, type RackInputs, type RackCard, type RecentCarcass,
} from '@/lib/smokeRacks'

export const dynamic = 'force-dynamic'

// POST /api/smoke-racks  { cards: string[] }
//
// Everything the cut schedule needs to build smokehouse rack cards (Charlie,
// 2026-12-19: "placeholders for hams and bacons ... go by smokehouse rack").
//
//   cards  — the ham/bacon pieces on each cut card asked for. The planner sends
//            the cards of every carcass still on the rail; it knows which day
//            each one is planned for, so it dates the pieces itself.
//   recent — carcasses already marked cut in the last RECENT_CUT_DAYS days whose
//            cards call for hams or bacons. Off the rail, but their pieces are
//            still in cure or waiting on the house, so their racks must stay.
//   capacity — rack size off the cook profiles (24 hams, 72 bacon combs).
//
// Read-only. Pieces come off the cut card, not the seals: the floor hasn't
// sealed a piece since Nov 23, so seals would miss everything cut since.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({})) as { cards?: unknown }
  const asked = Array.isArray(body.cards) ? [...new Set(body.cards.map(String).filter(Boolean))].slice(0, 1000) : []
  const today = isoDate()

  const [{ data: profiles }, { data: logs }] = await Promise.all([
    supabaseAdmin.from('cook_profile').select('profile_key, units_per_batch').in('profile_key', ['BONE IN HAM', 'SMKD BACON']),
    supabaseAdmin.from('harvest_log')
      .select('id, appointment_id, carcass_tag, producer, species, harvest_date, status')
      .eq('status', 'cut')
      .gte('harvest_date', addDaysISO(today, -(RECENT_CUT_DAYS + 30))),
  ])

  const cap = (key: string, fallback: number) => {
    const n = Number((profiles ?? []).find(p => p.profile_key === key)?.units_per_batch)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }

  // ── Recently cut carcasses → their cards ──────────────────────────────────
  type LogRow = { id: string; appointment_id: string | null; carcass_tag: string | null; producer: string | null; species: string; harvest_date: string }
  const cutLogs = (logs ?? []) as LogRow[]
  const logIds  = cutLogs.map(l => l.id)
  const apptIds = [...new Set(cutLogs.map(l => l.appointment_id).filter((v): v is string => !!v))]

  const [{ data: inputs }, { data: assigns }, { data: appts }] = await Promise.all([
    logIds.length
      ? supabaseAdmin.from('processing_inputs').select('linked_harvest_id, session_date, pack_date').in('linked_harvest_id', logIds)
      : Promise.resolve({ data: [] as { linked_harvest_id: string; session_date: string | null; pack_date: string | null }[] }),
    logIds.length
      ? supabaseAdmin.from('carcass_assignments').select('harvest_log_id, appointment_customer_id, linked_cutting_instruction_id').in('harvest_log_id', logIds)
      : Promise.resolve({ data: [] as { harvest_log_id: string; appointment_customer_id: string; linked_cutting_instruction_id: string | null }[] }),
    apptIds.length
      ? supabaseAdmin.from('harvest_appointments').select('id, customers').in('id', apptIds)
      : Promise.resolve({ data: [] as { id: string; customers: unknown }[] }),
  ])

  // The day it was cut: its earliest scan into a packing session, the same
  // evidence the schedule's "Past days" uses. Never scanned → kill day plus the
  // usual hang for the species, flagged as a guess.
  const cutDay = new Map<string, string>()
  for (const r of (inputs ?? []) as { linked_harvest_id: string; session_date: string | null; pack_date: string | null }[]) {
    const d = r.session_date ?? r.pack_date
    if (!d) continue
    const prev = cutDay.get(r.linked_harvest_id)
    if (!prev || d < prev) cutDay.set(r.linked_harvest_id, d)
  }

  type Cust = { id?: string; customer_name?: string; linked_cutting_instruction_id?: string | null }
  const custByAppt = new Map<string, Cust[]>()
  for (const a of (appts ?? []) as { id: string; customers: unknown }[]) {
    custByAppt.set(a.id, Array.isArray(a.customers) ? a.customers as Cust[] : [])
  }
  const assignByLog = new Map<string, { appointment_customer_id: string; linked_cutting_instruction_id: string | null }[]>()
  for (const a of (assigns ?? []) as { harvest_log_id: string; appointment_customer_id: string; linked_cutting_instruction_id: string | null }[]) {
    assignByLog.set(a.harvest_log_id, [...(assignByLog.get(a.harvest_log_id) ?? []), a])
  }

  const recentCardsByLog = new Map<string, string[]>()
  const recentBase: Omit<RecentCarcass, 'card_ids'>[] = []
  for (const l of cutLogs) {
    const scanned = cutDay.get(l.id)
    const day = scanned ?? addDaysISO(l.harvest_date, projectedHangDays(l.species))
    if (day < addDaysISO(today, -RECENT_CUT_DAYS)) continue
    const custs = custByAppt.get(l.appointment_id ?? '') ?? []
    const asg   = assignByLog.get(l.id) ?? []
    let cards: string[] = []
    if (asg.length) {
      cards = asg.map(a => custs.find(c => c.id === a.appointment_customer_id)?.linked_cutting_instruction_id || a.linked_cutting_instruction_id || '')
    } else if (custs.length === 1) {
      // Same fallback the schedule uses: a booking with one buyer is that
      // buyer's card on every animal. A split booking nobody assigned can't be
      // read without guessing, so it's left out.
      cards = [custs[0].linked_cutting_instruction_id || '']
    }
    cards = [...new Set(cards.filter(Boolean))]
    if (!cards.length) continue
    recentCardsByLog.set(l.id, cards)
    recentBase.push({
      harvest_log_id: l.id, carcass_tag: l.carcass_tag ?? '', producer: l.producer ?? '',
      species: l.species, cut_day: day, cut_day_estimated: !scanned,
    })
  }

  // ── Cards → ham and bacon pieces ──────────────────────────────────────────
  const allCards = [...new Set([...asked, ...[...recentCardsByLog.values()].flat()])]
  const cards: Record<string, RackCard> = {}
  for (let i = 0; i < allCards.length; i += 200) {
    const { data: sheets, error } = await supabaseAdmin.from('cutting_instructions')
      .select('id, species, data, customer_name')
      .in('id', allCards.slice(i, i + 200))
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    for (const s of (sheets ?? []) as { id: string; species: string | null; data: unknown; customer_name: string | null }[]) {
      const pieces: Record<string, number> = {}
      for (const [product, n] of Object.entries(sheetDemand(s.species, s.data).pieces)) {
        if (RACK_PRODUCTS[product] && n > 0) pieces[product] = n
      }
      if (Object.keys(pieces).length) cards[s.id] = { id: s.id, customer: s.customer_name ?? '', pieces }
    }
  }

  const recent: RecentCarcass[] = recentBase
    .map(r => ({ ...r, card_ids: (recentCardsByLog.get(r.harvest_log_id) ?? []).filter(id => cards[id]) }))
    .filter(r => r.card_ids.length > 0)

  const out: RackInputs = {
    capacity: { ham: cap('BONE IN HAM', 24), bacon: cap('SMKD BACON', 72) },
    cards,
    recent,
  }
  return NextResponse.json(out)
}
