export const runtime = 'edge'
export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { requireExec } from '@/lib/execGate'
import { SETTING_FIELDS, SPECIES_FIELDS, sourceSpecies, type SettingField } from '@/lib/sourcing'
import { fillBeefChoiceDays } from '@/lib/beefChoice'

// The numbers a person sets on /demand's "By source" section — see lib/sourcing.ts.
//
// POST { action: 'set', species, subprimal, field, value }   value null or '' clears it
// POST { action: 'refresh' }                                 recompute yields from the scanner
// POST { action: 'fetch_choice' }                            save the USDA Choice cutout for our own
//                                                            beef harvest days (lib/beefChoice.ts)
//
// Writes cut_source_settings only (and, for refresh, the three tables
// refresh_cut_source_yields() owns; for fetch_choice, beef_choice_days). Nothing here touches an order, a price
// list or QuickBooks. Until scripts/2026-11-29_cut_sourcing.sql has run, both
// actions answer that sourcing isn't set up.
//
// Exec session only (lib/execGate): these are what we pay for meat and the
// numbers the plan rests on, so the crew reads them and Charlie sets them.

const bad = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status })

/** What each field may hold. A typo should bounce, not quietly price a carcass at $3,000/lb. */
const LIMITS: Record<SettingField, { min: number; max: number; label: string }> = {
  animal_cost_per_hang_lb: { min: 0.01, max: 50,   label: 'Animal cost per hanging lb' },
  animal_cost_per_head:    { min: 1,    max: 20000, label: 'Animal cost per head' },
  choice_discount_per_lb:  { min: 0,    max: 5,    label: 'Discount off Choice per hanging lb' },
  hang_weight_lbs:         { min: 20,   max: 2000, label: 'Carcass weight' },
  boxed_price_per_lb:      { min: 0.01, max: 200,  label: 'Boxed price per lb' },
  boxed_yield:             { min: 0.1,  max: 1.5,  label: 'Boxed yield (retail lb per boxed lb)' },
  yield_pct_override:      { min: 0.01, max: 100,  label: 'Yield, % of hanging' },
}

const notSetUp = (e: { code?: string; message?: string }) =>
  e.code === '42P01' || e.code === 'PGRST205' || e.code === 'PGRST202' || /does not exist|could not find/i.test(e.message ?? '')

export async function POST(req: NextRequest) {
  const gate = await requireExec(req)
  if (!gate.ok) return gate.response
  try {
    const body = await req.json()

    if (body.action === 'refresh') {
      const { data, error } = await supabaseAdmin.rpc('refresh_cut_source_yields')
      if (error) return notSetUp(error) ? bad('Sourcing is not set up yet: run scripts/2026-11-29_cut_sourcing.sql first', 409) : bad(error.message, 500)
      return NextResponse.json({ ok: true, rows: data })
    }

    if (body.action === 'fetch_choice') {
      try {
        return NextResponse.json({ ok: true, ...(await fillBeefChoiceDays()) })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return /beef_choice_days|does not exist|could not find/i.test(msg)
          ? bad('Sourcing is not set up yet: run scripts/2026-11-29_cut_sourcing.sql first', 409)
          : bad(msg, 502)
      }
    }

    if (body.action !== 'set') return bad('Unknown action')

    const species = sourceSpecies(body.species)
    if (!species) return bad('Species must be Beef, Hog or Lamb')
    const field = String(body.field ?? '') as SettingField
    if (!SETTING_FIELDS.includes(field)) return bad(`Unknown field "${body.field}"`)
    if (field === 'choice_discount_per_lb' && species !== 'Beef') return bad('The Choice discount is for beef only')
    const subprimal = SPECIES_FIELDS.includes(field) ? '' : String(body.subprimal ?? '').trim()
    if (!SPECIES_FIELDS.includes(field)) {
      if (!subprimal) return bad('Say which subprimal')
      const { data: known, error } = await supabaseAdmin.from('cut_sources').select('plu_number')
        .eq('species', species).eq('subprimal', subprimal).limit(1)
      if (error) return notSetUp(error) ? bad('Sourcing is not set up yet: run scripts/2026-11-29_cut_sourcing.sql first', 409) : bad(error.message, 500)
      if (!known?.length) return bad(`No ${species} subprimal "${subprimal}"`)
    }
    const by = typeof body.changedBy === 'string' && body.changedBy.trim() ? body.changedBy.trim().slice(0, 80) : 'demand page'

    const raw = body.value
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      const { error } = await supabaseAdmin.from('cut_source_settings').delete()
        .eq('species', species).eq('subprimal', subprimal).eq('field', field)
      if (error) return notSetUp(error) ? bad('Sourcing is not set up yet: run scripts/2026-11-29_cut_sourcing.sql first', 409) : bad(error.message, 500)
      return NextResponse.json({ ok: true, cleared: true })
    }

    const value = Number(String(raw).replace(/[$,%\s]/g, ''))
    const lim = LIMITS[field]
    if (!Number.isFinite(value) || value < lim.min || value > lim.max) {
      return bad(`${lim.label} must be between ${lim.min} and ${lim.max}`)
    }
    const { error } = await supabaseAdmin.from('cut_source_settings').upsert(
      { species, subprimal, field, value, updated_by: by, updated_at: new Date().toISOString() },
      { onConflict: 'species,subprimal,field' },
    )
    if (error) return notSetUp(error) ? bad('Sourcing is not set up yet: run scripts/2026-11-29_cut_sourcing.sql first', 409) : bad(error.message, 500)
    return NextResponse.json({ ok: true, value })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
