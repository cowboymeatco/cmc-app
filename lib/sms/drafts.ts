// Finds the events that earn a customer a text and writes one draft for each.
// Nothing here sends: drafts wait on /texts for the desk to approve, edit or
// skip (Charlie, Dec 8: "AI drafts, desk approves").
//
// Phase 1 events (Charlie, Dec 8: ready, picked up and paid first):
//   ready_release       invoiced (session `complete`) and 24 hours since its
//                       last box was packed
//   picked_up           the order's last box left (session `picked_up`)
//   producer_picked_up  every share cut from the producer's animal is picked
//                       up (Charlie, Dec 9: "Producer too")
//   paid                a QuickBooks invoice went to paid on a later day than
//                       it was written (a counter sale paid on the spot isn't news)
//   retail_ready        a pickup retail order is `ready`
//
// One draft per event: dedupe_key is unique in sms_outbox, and keys are
// checked before any phone lookup so a busy cron stays cheap.

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate } from '@/lib/dates'
import { normName, resolveCuttingInstruction } from '@/lib/cutCardLookup'
import { findPhone, isOptedOut, type PhoneResult } from '@/lib/sms/phone'
import {
  readyReleaseText, pickedUpText, producerPickedUpText, paidText, paidLine,
  retailReadyText, insertBeforeStop,
} from '@/lib/sms/templates'
import { RELEASE_FREEZE_HOURS } from '@/lib/sms/config'

export type SmsKind = 'ready_release' | 'picked_up' | 'producer_picked_up' | 'paid' | 'retail_ready'

interface Draft {
  kind: SmsKind
  source_type: 'processing_session' | 'harvest_log' | 'qbo_invoice' | 'retail_order'
  source_id: string
  dedupe_key: string
  customer_name: string
  customer_id?: string | null
  phone: PhoneResult
  body: string
  why: string
  meta?: Record<string, unknown>
}

interface SessionRow {
  id: string
  customer_name: string
  session_date: string
  status: string
  cmc: boolean | null
  updated_at: string | null
  linked_appointment_id: string | null
}

const CMC_NAME = /cowboy\s*meat|^cmc\b/i

async function existingKeys(keys: string[]): Promise<Set<string>> {
  const have = new Set<string>()
  for (let i = 0; i < keys.length; i += 200) {
    const { data } = await supabaseAdmin.from('sms_outbox').select('dedupe_key').in('dedupe_key', keys.slice(i, i + 200))
    for (const r of data ?? []) have.add(r.dedupe_key)
  }
  return have
}

/** Insert one draft. An opted-out number is recorded as skipped so the event is not drafted again. */
async function writeDraft(d: Draft): Promise<'drafted' | 'opted_out' | 'exists'> {
  const optedOut = d.phone.phone ? await isOptedOut(d.phone.phone) : false
  const { data, error } = await supabaseAdmin.from('sms_outbox').upsert([{
    kind: d.kind,
    source_type: d.source_type,
    source_id: d.source_id,
    dedupe_key: d.dedupe_key,
    customer_name: d.customer_name,
    customer_id: d.customer_id ?? null,
    phone: d.phone.phone,
    phone_source: d.phone.source,
    phone_choices: d.phone.choices.length ? d.phone.choices : null,
    body: d.body,
    why: d.why,
    meta: d.meta ?? null,
    status: optedOut ? 'skipped' : 'draft',
    error: optedOut ? 'opted out (replied STOP)' : null,
  }], { onConflict: 'dedupe_key', ignoreDuplicates: true }).select('id')
  if (error) throw new Error(`sms_outbox: ${error.message}`)
  if (!data?.length) return 'exists'
  return optedOut ? 'opted_out' : 'drafted'
}

// ── What we know about one packing session ──────────────────────────────────

interface SessionContext {
  harvestIds: string[]
  appointmentIds: string[]
  species: string | null
  cardPhones: { phone: unknown; source: string }[]
  customerId: string | null
  boxCount: number
  pickedUpBoxes: number
  lastPackedAt: number | null
  invoiceDoc: string | null
}

async function sessionContext(s: SessionRow): Promise<SessionContext> {
  const target = normName(s.customer_name)

  const { data: boxes } = await supabaseAdmin
    .from('boxes').select('id, created_at, picked_up_at')
    .eq('customer_name', s.customer_name).eq('pack_date', s.session_date)
  const boxRows = boxes ?? []

  // Last box packed: the newest scan into any of its boxes (a box is "packed"
  // as cuts go in; the app keeps no separate into-the-freezer time).
  let lastPackedAt: number | null = null
  if (boxRows.length) {
    const { data: scan } = await supabaseAdmin
      .from('box_scans').select('created_at').in('box_id', boxRows.map(b => b.id))
      .order('created_at', { ascending: false }).limit(1)
    const t = scan?.[0]?.created_at ?? boxRows.map(b => b.created_at).sort().pop()
    lastPackedAt = t ? Date.parse(t) : null
  }

  const { data: inputs } = await supabaseAdmin
    .from('processing_inputs').select('linked_harvest_id')
    .eq('customer_name', s.customer_name).eq('session_date', s.session_date)
    .not('linked_harvest_id', 'is', null)
  const harvestIds = [...new Set((inputs ?? []).map(r => r.linked_harvest_id as string))]

  let species: string | null = null
  const appts = new Set<string>()
  if (s.linked_appointment_id) appts.add(s.linked_appointment_id)
  if (harvestIds.length) {
    const { data: hl } = await supabaseAdmin.from('harvest_log').select('appointment_id, species').in('id', harvestIds)
    for (const h of hl ?? []) {
      if (h.appointment_id) appts.add(h.appointment_id)
      species = species ?? h.species ?? null
    }
  }

  const cardPhones: { phone: unknown; source: string }[] = []
  let customerId: string | null = null
  try {
    const ci = await resolveCuttingInstruction(s.customer_name, s.session_date)
    for (const c of ci?.cards ?? []) {
      cardPhones.push({ phone: (c.data as Record<string, unknown>)?.customerPhone, source: 'cut card' })
      species = species ?? c.species ?? null
      customerId = customerId ?? c.customerId ?? null
    }
  } catch { /* no card is fine: other sources follow */ }

  // Invoice number for the ready text, only when the booking's link names this customer.
  let invoiceDoc: string | null = null
  if (appts.size) {
    const { data: links } = await supabaseAdmin
      .from('appointment_invoice_links').select('doc_number, customer_name').in('appointment_id', [...appts])
    const mine = (links ?? []).filter(l => normName(l.customer_name ?? '') === target)
    const pick = mine.length === 1 ? mine[0] : (links?.length === 1 ? links[0] : null)
    invoiceDoc = pick?.doc_number ?? null
  }

  return {
    harvestIds,
    appointmentIds: [...appts],
    species,
    cardPhones,
    customerId,
    boxCount: boxRows.length,
    pickedUpBoxes: boxRows.filter(b => b.picked_up_at).length,
    lastPackedAt,
    invoiceDoc,
  }
}

async function sessionPhone(s: SessionRow, ctx: SessionContext): Promise<PhoneResult> {
  return findPhone(s.customer_name, {
    direct: ctx.cardPhones,
    appointmentIds: ctx.appointmentIds,
    customerId: ctx.customerId,
  })
}

// ── Events ──────────────────────────────────────────────────────────────────

async function sessionsSince(status: string, since: string): Promise<SessionRow[]> {
  const { data, error } = await supabaseAdmin
    .from('processing_sessions')
    .select('id, customer_name, session_date, status, cmc, updated_at, linked_appointment_id')
    .eq('status', status).gte('updated_at', since)
    .order('updated_at', { ascending: true }).limit(300)
  if (error) throw new Error(`processing_sessions: ${error.message}`)
  return ((data ?? []) as SessionRow[]).filter(s => !s.cmc && !CMC_NAME.test(s.customer_name ?? ''))
}

async function draftReadyRelease(since: string, out: Tally) {
  const sessions = await sessionsSince('complete', since)
  const have = await existingKeys(sessions.map(s => `ready_release:${s.id}`))
  for (const s of sessions) {
    const key = `ready_release:${s.id}`
    if (have.has(key)) continue
    const ctx = await sessionContext(s)
    if (!ctx.boxCount || ctx.lastPackedAt == null) continue
    const hoursFrozen = (Date.now() - ctx.lastPackedAt) / 3_600_000
    if (hoursFrozen < RELEASE_FREEZE_HOURS) continue // not yet; the next run looks again
    const r = await writeDraft({
      kind: 'ready_release', source_type: 'processing_session', source_id: s.id, dedupe_key: key,
      customer_name: s.customer_name, customer_id: ctx.customerId,
      phone: await sessionPhone(s, ctx),
      body: readyReleaseText({ name: s.customer_name, species: ctx.species, boxCount: ctx.boxCount, invoiceDoc: ctx.invoiceDoc }),
      why: `Invoiced, last box packed ${Math.floor(hoursFrozen)} hours ago`,
      meta: { box_count: ctx.boxCount, session_date: s.session_date, invoice_doc: ctx.invoiceDoc },
    })
    out[r]++
  }
}

async function draftPickedUp(since: string, out: Tally) {
  const sessions = await sessionsSince('picked_up', since)
  const have = await existingKeys(sessions.map(s => `picked_up:${s.id}`))
  for (const s of sessions) {
    const key = `picked_up:${s.id}`
    if (have.has(key)) continue
    const ctx = await sessionContext(s)
    const phone = await sessionPhone(s, ctx)
    const n = ctx.pickedUpBoxes || ctx.boxCount
    let body = pickedUpText({ name: s.customer_name, boxCount: n })
    const meta: Record<string, unknown> = { box_count: n, session_date: s.session_date }
    // A paid text drafted earlier today for the same number rides on this one.
    if (phone.phone) {
      const merged = await absorbSameDayPaid(phone.phone)
      if (merged) { body = insertBeforeStop(body, merged.line); meta.paid = merged.meta }
    }
    const r = await writeDraft({
      kind: 'picked_up', source_type: 'processing_session', source_id: s.id, dedupe_key: key,
      customer_name: s.customer_name, customer_id: ctx.customerId, phone, body,
      why: `All ${n} box${n === 1 ? '' : 'es'} picked up`, meta,
    })
    out[r]++
    await draftProducer(s, ctx, out)
  }
}

/** The producer's text, once every share cut from their animal(s) is picked up. */
async function draftProducer(s: SessionRow, ctx: SessionContext, out: Tally) {
  for (const harvestId of ctx.harvestIds) {
    const key = `producer_picked_up:${harvestId}`
    if ((await existingKeys([key])).has(key)) continue

    const { data: hl } = await supabaseAdmin
      .from('harvest_log').select('id, appointment_id, species, producer, carcass_tag, ear_tag').eq('id', harvestId).maybeSingle()
    if (!hl) continue

    // Every session cut from this carcass must be picked up (Baker Storage waits).
    const { data: inputs } = await supabaseAdmin
      .from('processing_inputs').select('customer_name, session_date').eq('linked_harvest_id', harvestId)
    const shares = [...new Map((inputs ?? []).map(i => [`${i.customer_name}|${i.session_date}`, i])).values()]
    if (!shares.length) continue
    let allOut = true
    const holders = new Set<string>()
    for (const sh of shares) {
      holders.add(normName(sh.customer_name ?? ''))
      const { data: ss } = await supabaseAdmin
        .from('processing_sessions').select('status').eq('customer_name', sh.customer_name).eq('session_date', sh.session_date).maybeSingle()
      if (ss?.status !== 'picked_up') { allOut = false; break }
    }
    if (!allOut) continue

    let appt: { producer_contact: string | null; producer_qbo_customer_id: string | null; producer_qbo_name: string | null; producer_id: string | null } | null = null
    if (hl.appointment_id) {
      const { data } = await supabaseAdmin
        .from('harvest_appointments').select('producer_contact, producer_qbo_customer_id, producer_qbo_name, producer_id')
        .eq('id', hl.appointment_id).maybeSingle()
      appt = data
    }
    const producer = (appt?.producer_qbo_name || hl.producer || '').trim()
    if (!producer || CMC_NAME.test(producer)) continue
    // The producer is also a share holder: their own picked-up text covers it.
    if (holders.has(normName(producer))) continue

    const phone = await findPhone(producer, {
      direct: appt?.producer_contact ? [{ phone: appt.producer_contact, source: 'booking (producer)' }] : [],
      customerId: appt?.producer_id ?? null,
      qboCustomerId: appt?.producer_qbo_customer_id ?? null,
    })
    const tag = (hl.ear_tag || hl.carcass_tag || '').trim() || null
    const r = await writeDraft({
      kind: 'producer_picked_up', source_type: 'harvest_log', source_id: harvestId, dedupe_key: key,
      customer_name: producer, customer_id: appt?.producer_id ?? null, phone,
      body: producerPickedUpText({ name: producer, species: hl.species, tag }),
      why: `Every share of ${tag ? `tag ${tag}` : 'their animal'} picked up (${shares.length} order${shares.length === 1 ? '' : 's'})`,
      meta: { harvest_log_id: harvestId, shares: shares.length },
    })
    out[r]++
  }
}

/** A paid draft from today for this number, folded into the text being written now. */
async function absorbSameDayPaid(phone: string): Promise<{ line: string; meta: unknown } | null> {
  const { data } = await supabaseAdmin
    .from('sms_outbox').select('id, created_at, meta')
    .eq('phone', phone).eq('kind', 'paid').eq('status', 'draft')
    .order('created_at', { ascending: false }).limit(1)
  const row = data?.[0]
  if (!row || isoDate(new Date(row.created_at)) !== isoDate()) return null
  const m = (row.meta ?? {}) as { amount?: number; doc?: string | null }
  if (typeof m.amount !== 'number') return null
  const { data: claimed } = await supabaseAdmin
    .from('sms_outbox').update({ status: 'merged', updated_at: new Date().toISOString(), error: 'combined with the picked-up text' })
    .eq('id', row.id).eq('status', 'draft').select('id')
  if (!claimed?.length) return null
  return { line: paidLine({ amount: m.amount, doc: m.doc }), meta: { outbox_id: row.id, ...m } }
}

async function draftPaid(since: string, out: Tally) {
  const { data, error } = await supabaseAdmin
    .from('qbo_invoices').select('qbo_id, doc_number, txn_date, qbo_customer_id, customer_name, total, qbo_updated_at')
    .eq('status', 'paid').gte('qbo_updated_at', since).gt('total', 0)
    .order('qbo_updated_at', { ascending: true }).limit(300)
  if (error) throw new Error(`qbo_invoices: ${error.message}`)
  // Paid on a later day than it was written. A counter sale paid on the spot
  // already got its receipt.
  const invoices = (data ?? []).filter(i => i.qbo_updated_at && i.txn_date && isoDate(new Date(i.qbo_updated_at)) > i.txn_date)
    .filter(i => !CMC_NAME.test(i.customer_name ?? ''))
  const have = await existingKeys(invoices.map(i => `paid:${i.qbo_id}`))
  for (const inv of invoices) {
    const key = `paid:${inv.qbo_id}`
    if (have.has(key)) continue
    const name = inv.customer_name ?? ''
    const phone = await findPhone(name, { qboCustomerId: inv.qbo_customer_id })
    const amount = Number(inv.total) || 0
    const meta = { amount, doc: inv.doc_number ?? null, qbo_id: inv.qbo_id }

    // Same day as a picked-up text to the same number that is still a draft:
    // one thank-you, not two.
    if (phone.phone) {
      const { data: pu } = await supabaseAdmin
        .from('sms_outbox').select('id, created_at, body, meta')
        .eq('phone', phone.phone).in('kind', ['picked_up', 'producer_picked_up']).eq('status', 'draft')
        .order('created_at', { ascending: false }).limit(1)
      const host = pu?.[0]
      if (host && isoDate(new Date(host.created_at)) === isoDate()) {
        const { error: insErr, data: ins } = await supabaseAdmin.from('sms_outbox').upsert([{
          kind: 'paid', source_type: 'qbo_invoice', source_id: inv.qbo_id, dedupe_key: key,
          customer_name: name, phone: phone.phone, phone_source: phone.source,
          body: paidText({ name, amount, doc: inv.doc_number }), why: 'Paid; combined with the picked-up text',
          meta, status: 'merged', merged_into: host.id,
        }], { onConflict: 'dedupe_key', ignoreDuplicates: true }).select('id')
        if (insErr) throw new Error(`sms_outbox: ${insErr.message}`)
        if (ins?.length) {
          await supabaseAdmin.from('sms_outbox').update({
            body: insertBeforeStop(host.body, paidLine({ amount, doc: inv.doc_number })),
            meta: { ...(host.meta ?? {}), paid: meta },
            updated_at: new Date().toISOString(),
          }).eq('id', host.id).eq('status', 'draft')
          out.merged++
        }
        continue
      }
    }

    const r = await writeDraft({
      kind: 'paid', source_type: 'qbo_invoice', source_id: inv.qbo_id, dedupe_key: key,
      customer_name: name, phone,
      body: paidText({ name, amount, doc: inv.doc_number }),
      why: `Invoice ${inv.doc_number ?? inv.qbo_id} paid in QuickBooks`,
      meta,
    })
    out[r]++
  }
}

async function draftRetailReady(since: string, out: Tally) {
  const { data, error } = await supabaseAdmin
    .from('retail_orders').select('id, customer_name, customer_phone, fulfillment_type, updated_at')
    .eq('status', 'ready').gte('updated_at', since).limit(200)
  if (error) throw new Error(`retail_orders: ${error.message}`)
  const orders = (data ?? []).filter(o => (o.fulfillment_type ?? 'pickup') === 'pickup')
  const have = await existingKeys(orders.map(o => `retail_ready:${o.id}`))
  for (const o of orders) {
    const key = `retail_ready:${o.id}`
    if (have.has(key)) continue
    const name = o.customer_name ?? ''
    const phone = await findPhone(name, { direct: [{ phone: o.customer_phone, source: 'retail order' }] })
    const r = await writeDraft({
      kind: 'retail_ready', source_type: 'retail_order', source_id: o.id, dedupe_key: key,
      customer_name: name, phone, body: retailReadyText({ name }), why: 'Retail order marked ready',
    })
    out[r]++
  }
}

export interface Tally { drafted: number; opted_out: number; exists: number; merged: number; errors: string[] }

/** One pass over every event kind. Each kind runs on its own so one failure doesn't stop the rest. */
export async function draftAll(since: string): Promise<Tally> {
  const out: Tally = { drafted: 0, opted_out: 0, exists: 0, merged: 0, errors: [] }
  const steps: [string, (s: string, o: Tally) => Promise<void>][] = [
    ['ready_release', draftReadyRelease],
    // Paid before picked-up: a picked-up text written later in the day folds
    // a same-day paid draft into itself (absorbSameDayPaid), and a paid one
    // written later folds into a picked-up draft (draftPaid).
    ['paid', draftPaid],
    ['picked_up', draftPickedUp],
    ['retail_ready', draftRetailReady],
  ]
  for (const [name, fn] of steps) {
    try { await fn(since, out) } catch (e) { out.errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`) }
  }
  return out
}
