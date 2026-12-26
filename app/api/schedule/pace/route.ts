import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { addDaysISO, isoDate, mondayOfISO } from '@/lib/dates'
import { resolveSettings } from '@/lib/killDate'
import { resolveKillRules, type KillRules } from '@/lib/killWeek'
import type { PaceNumbers } from '@/lib/cutPace'

export const dynamic = 'force-dynamic'

// GET /api/schedule/pace
// What the Harvest Calendar needs for the weekly limit and the ahead or behind
// lists: the limit settings, what is hanging, and how fast the crew is cutting.
// Read only. The sums are in lib/killWeek.ts and lib/cutPace.ts.
//
// Same reading as the Monday look-ahead check: the "chilling" flag is left on
// some carcasses that are long gone, so kill-only carcasses and anything killed
// more than 45 days ago are not counted as waiting.
const STALE_DAYS = 45

export interface PaceResponse { rules: KillRules; pace: PaceNumbers }

async function all<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
    if (!data || data.length < 1000) return out
  }
}

export async function GET() {
  const today  = isoDate()
  const from28 = addDaysISO(today, -28)
  const week0  = mondayOfISO(today)
  const from   = [from28, addDaysISO(week0, -14)].sort()[0]
  try {
    const [settingsRes, rail, boxes, weights] = await Promise.all([
      supabaseAdmin.from('capacity_settings').select('*').eq('id', 1).maybeSingle(),
      all<{ species: string; hot_carcass_weight_lbs: number | null; appointment_id: string | null }>((f, t) => supabaseAdmin.from('harvest_log')
        .select('species, hot_carcass_weight_lbs, appointment_id')
        .eq('status', 'chilling').gte('harvest_date', addDaysISO(today, -STALE_DAYS)).lte('harvest_date', today)
        .order('id').range(f, t)),
      all<{ pack_date: string; total_weight_lbs: number | null }>((f, t) => supabaseAdmin.from('boxes')
        .select('pack_date, total_weight_lbs').gte('pack_date', from).lt('pack_date', today)
        .order('id').range(f, t)),
      all<{ species: string; hot_carcass_weight_lbs: number | null }>((f, t) => supabaseAdmin.from('harvest_log')
        .select('species, hot_carcass_weight_lbs').gte('harvest_date', addDaysISO(today, -60))
        .gt('hot_carcass_weight_lbs', 0).order('id').range(f, t)),
    ])
    if (settingsRes.error) throw new Error(settingsRes.error.message)
    const settings = resolveSettings(settingsRes.data as Record<string, unknown> | null)

    const ids = [...new Set(rail.map(r => r.appointment_id).filter(Boolean))] as string[]
    const killOnly = new Set<string>()
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabaseAdmin.from('harvest_appointments')
        .select('id').in('id', ids.slice(i, i + 100)).eq('kill_only', true)
      if (error) throw new Error(error.message)
      for (const a of data ?? []) killOnly.add(a.id as string)
    }

    const sum = new Map<string, { n: number; lbs: number }>()
    for (const w of weights) {
      const e = sum.get(w.species) ?? { n: 0, lbs: 0 }
      e.n++; e.lbs += Number(w.hot_carcass_weight_lbs)
      sum.set(w.species, e)
    }
    const avg_hcw = Object.fromEntries([...sum].map(([sp, e]) => [sp, Math.round(e.lbs / e.n)]))

    const packed = (a: string, b: string) => boxes
      .filter(x => x.pack_date >= a && x.pack_date < b)
      .reduce((n, x) => n + (Number(x.total_weight_lbs) || 0), 0) / settings.packed_to_hcw
    const beef = avg_hcw.Beef || 740

    const waiting = rail.filter(r => !(r.appointment_id && killOnly.has(r.appointment_id)))
    const body: PaceResponse = {
      rules: resolveKillRules(settingsRes.data as Record<string, unknown> | null),
      pace: {
        pace_lbs:     Math.round(settings.cut_hcw_lbs_per_week || packed(from28, today) / 4),
        waiting_lbs:  Math.round(waiting.reduce((n, r) => n + (Number(r.hot_carcass_weight_lbs) || avg_hcw[r.species] || 0), 0)),
        waiting_head: waiting.length,
        avg_hcw,
        cut_weekdays: settings.cut_weekdays,
        killed_ids:   ids,
        cut_weeks: [2, 1].map(w => {
          const monday = addDaysISO(week0, -7 * w)
          return { monday, units: Math.round(packed(monday, addDaysISO(monday, 7)) / beef * 10) / 10 }
        }),
      },
    }
    return NextResponse.json(body)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
