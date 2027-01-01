export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

export const dynamic = 'force-dynamic'

// A session whose packing was called done. New packing into one of these moves
// it back to Scanning; anything else keeps the status it has.
const FINISHED = ['ready_to_invoice', 'complete', 'baker_storage', 'picked_up']

// Supabase hands back at most 1000 rows per read and says nothing, and the
// session list was at 950 on 2027-01-01. Past the cap the oldest records drop
// off, and their boxes would then read as sessions still scanning.
const PAGE = 1000
async function readAll<T>(read: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await read(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    const page = (data ?? []) as T[]
    rows.push(...page)
    if (page.length < PAGE) return rows
  }
}

interface StatRow { customer_name: string; session_date: string; box_count: number; closed_count: number; total_weight: number; total_cuts: number }

/** Box stats per session, summed in the database over EVERY box
 *  (v_box_session_stats). This used to add up the newest 500 boxes only, so any
 *  session older than about two weeks read "0 boxes" on the scanner and on Load
 *  Out (Jill, 2026-09-09). A year back is as far as the list itself reaches. */
function readStats(): Promise<StatRow[]> {
  const since = new Date(Date.now() - 365 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
  return readAll<StatRow>((from, to) => supabaseAdmin
    .from('v_box_session_stats')
    .select('customer_name, session_date, box_count, closed_count, total_weight, total_cuts')
    .gte('session_date', since)
    .order('session_date', { ascending: false })
    .order('customer_name', { ascending: true })
    .range(from, to))
}

/** A short code that changes whenever anything the list shows does, so a
 *  scanner can ask "anything new?" every 15 seconds without downloading the
 *  list. Box numbers go in whole: a box moved between two sessions changes no
 *  count and stamps no session. Session records stamp updated_at on every
 *  write, and the count catches a delete; the newest 20 stamps rather than the
 *  newest one, so two saves landing out of order can't hide each other. */
async function listVersion(stats: StatRow[]): Promise<string> {
  const [recent, inputs] = await Promise.all([
    supabaseAdmin.from('processing_sessions')
      .select('id, updated_at', { count: 'exact' })
      .order('updated_at', { ascending: false }).limit(20),
    supabaseAdmin.from('processing_inputs')
      .select('id', { count: 'exact' })
      .eq('input_type', 'carcass')
      .order('created_at', { ascending: false }).limit(5),
  ])
  if (recent.error) throw new Error(recent.error.message)
  if (inputs.error) throw new Error(inputs.error.message)
  const text = JSON.stringify([
    recent.count, recent.data, inputs.count, inputs.data,
    stats.map(r => [r.customer_name, r.session_date, r.box_count, r.closed_count, r.total_weight, r.total_cuts]),
  ])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(hash)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('')
}

// GET - merged list of sessions (processing_sessions records + derived from boxes).
// ?since=<x-list-version of the list you hold> answers { unchanged: true } when
// nothing on the list has moved. A failed read is an error, never an empty list:
// an empty list on a scanner looks like every order is gone.
export async function GET(req: NextRequest) {
  try {
    const since = new URL(req.url).searchParams.get('since')
    // The version is taken before the records are read. Anything saved in
    // between is in the list already and just costs one extra download.
    const stats   = await readStats()
    const version = await listVersion(stats)
    if (since && since === version) {
      return NextResponse.json({ unchanged: true }, { headers: { 'x-list-version': version } })
    }
    return NextResponse.json(await buildList(stats), { headers: { 'x-list-version': version } })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not read the sessions' }, { status: 500 })
  }
}

async function buildList(statRows: StatRow[]) {
  // 1. Fetch session records
  const sessions = await readAll<{
    id: string; customer_name: string; session_date: string
    status: string; notes: string; created_at: string; box_type: string | null; pickup_date: string | null
    cmc?: boolean
  }>((from, to) => supabaseAdmin
    .from('processing_sessions')
    .select('*')
    .order('session_date', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to))

  // 2. Box stats per session
  const boxGroups = new Map<string, {
    customer_name: string; session_date: string
    box_count: number; closed_count: number; total_weight: number; total_cuts: number
  }>()
  for (const r of statRows) {
    boxGroups.set(`${r.customer_name}|${r.session_date}`, {
      customer_name: r.customer_name, session_date: r.session_date,
      box_count: Number(r.box_count) || 0, closed_count: Number(r.closed_count) || 0,
      total_weight: Number(r.total_weight) || 0, total_cuts: Number(r.total_cuts) || 0,
    })
  }

  // 3. Carcass inputs per session — so the freezer list shows which animals
  // are in each customer's boxes (e.g. "Beef — Tag 06 (Holdbrook)")
  const { data: carcassRows, error: carcassErr } = await supabaseAdmin
    .from('processing_inputs')
    .select('customer_name, session_date, description, weight_lbs')
    .eq('input_type', 'carcass')
    .order('created_at', { ascending: false })
    .limit(500)
  if (carcassErr) throw new Error(carcassErr.message)

  const animalGroups  = new Map<string, string[]>()
  const carcassWeight = new Map<string, number>()
  for (const r of (carcassRows ?? []) as { customer_name: string | null; session_date: string; description: string; weight_lbs: number | null }[]) {
    if (!r.customer_name || !r.description) continue
    const key = `${r.customer_name}|${r.session_date}`
    if (!animalGroups.has(key)) animalGroups.set(key, [])
    // Both halves of one animal scan in as the same description bar the side —
    // collapse "Beef — Tag 06 L Half" / "R Half" into one animal entry.
    const desc = r.description.replace(/ [LR] Half/, '')
    const list = animalGroups.get(key)!
    if (!list.includes(desc)) list.push(desc)
    // Hanging weight sums per half, so two halves read as the whole animal.
    carcassWeight.set(key, (carcassWeight.get(key) ?? 0) + (Number(r.weight_lbs) || 0))
  }

  // 4. Merge
  const result: Array<{
    id: string | null; customer_name: string; session_date: string
    status: string; notes: string; box_type: string | null; cmc: boolean; pickup_date: string | null
    box_count: number; closed_count: number; total_weight: number; total_cuts: number
    animals: string[]; carcass_weight: number
  }> = []
  const seen = new Set<string>()

  for (const s of sessions) {
    const key   = `${s.customer_name}|${s.session_date}`
    const stats = boxGroups.get(key) ?? { box_count: 0, closed_count: 0, total_weight: 0, total_cuts: 0 }
    result.push({ id: s.id, customer_name: s.customer_name, session_date: s.session_date, status: s.status, notes: s.notes, box_type: s.box_type ?? null, cmc: s.cmc ?? false, pickup_date: s.pickup_date ?? null, ...stats, animals: animalGroups.get(key) ?? [], carcass_weight: carcassWeight.get(key) ?? 0 })
    seen.add(key)
  }
  // Box groups with no session record yet â†’ derive status
  for (const [key, stats] of boxGroups) {
    if (!seen.has(key)) {
      const { customer_name, session_date, ...rest } = stats
      result.push({ id: null, customer_name, session_date, status: 'scanning', notes: '', box_type: null, cmc: false, pickup_date: null, ...rest, animals: animalGroups.get(key) ?? [], carcass_weight: carcassWeight.get(key) ?? 0 })
    }
  }

  result.sort((a, b) => b.session_date.localeCompare(a.session_date))
  return result
}

// POST - open a session: make its record if it has none, and hand back the record
// as it stands (by customer_name + session_date).
//
// On a session that already exists this never touches status or notes. It used
// to save both, so opening a session off an hour-old list put its old status
// back over another computer's move and blanked the pack-out note (CRG,
// 2026-12-29). `status` in the body is only the status a NEW record starts on.
// Moving a session is PATCH's job.
//
// `start: true` is New Session / Scan this order: more is being packed, so a
// session already called done goes back to Scanning, as it always has. One in
// Burger or Value Add stays there.
export async function POST(req: NextRequest) {
  const body = await req.json()
  const { session_date, status = 'scanning', notes = '' } = body
  // Trim: a stray trailing space would upsert a phantom twin session
  const customer_name = typeof body.customer_name === 'string' ? body.customer_name.trim() : body.customer_name
  const now = new Date().toISOString()

  // What the caller actually said about the session. Reopens leave these out,
  // and must NOT null out a type or CMC flag set earlier.
  const said: Record<string, unknown> = {}
  if (body.box_type != null) said.box_type = body.box_type
  if (body.cmc != null) said.cmc = Boolean(body.cmc)
  // The animal this session works — sent when it was started off a carcass tag,
  // a cut card or the cooler list (lib/sessionLinks.ts). Reopens omit them.
  if (body.linked_appointment_id) said.linked_appointment_id = body.linked_appointment_id
  if (body.linked_cutting_instruction_id) said.linked_cutting_instruction_id = body.linked_cutting_instruction_id

  // New record, or nothing at all if there already is one.
  const { data: made, error: madeErr } = await supabaseAdmin
    .from('processing_sessions')
    .upsert(
      [{ customer_name, session_date, status, notes, ...said, updated_at: now }],
      { onConflict: 'customer_name,session_date', ignoreDuplicates: true }
    )
    .select()
  if (madeErr) return NextResponse.json({ error: madeErr.message }, { status: 500 })
  if (made?.length) return NextResponse.json(made[0])

  if (Object.keys(said).length) {
    const { error } = await supabaseAdmin
      .from('processing_sessions')
      .update({ ...said, updated_at: now })
      .eq('customer_name', customer_name).eq('session_date', session_date)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }
  if (body.start === true) {
    const { error } = await supabaseAdmin
      .from('processing_sessions')
      .update({ status: 'scanning', updated_at: now })
      .eq('customer_name', customer_name).eq('session_date', session_date)
      .in('status', FINISHED)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  const { data, error } = await supabaseAdmin
    .from('processing_sessions')
    .select()
    .eq('customer_name', customer_name).eq('session_date', session_date)
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(data)
}

// PATCH â€” update status / notes (by id OR customer_name+session_date)
export async function PATCH(req: NextRequest) {
  const body = await req.json()
  const { id, customer_name, session_date, ...updates } = body

  let query = supabaseAdmin
    .from('processing_sessions')
    .update({ ...updates, updated_at: new Date().toISOString() })

  if (id) {
    query = query.eq('id', id)
  } else if (customer_name && session_date) {
    query = query.eq('customer_name', customer_name).eq('session_date', session_date)
  } else {
    return NextResponse.json({ error: 'id or customer_name+session_date required' }, { status: 400 })
  }

  const { data, error } = await query.select().single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(data)
}

// DELETE — remove a session record (by id OR customer_name+session_date).
// Only deletes the processing_sessions row; boxes are untouched.
export async function DELETE(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const id            = searchParams.get('id')
  const customer_name = searchParams.get('customer_name')
  const session_date  = searchParams.get('session_date')

  let query = supabaseAdmin.from('processing_sessions').delete()
  if (id) {
    query = query.eq('id', id)
  } else if (customer_name && session_date) {
    query = query.eq('customer_name', customer_name).eq('session_date', session_date)
  } else {
    return NextResponse.json({ error: 'id or customer_name+session_date required' }, { status: 400 })
  }

  const { error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
