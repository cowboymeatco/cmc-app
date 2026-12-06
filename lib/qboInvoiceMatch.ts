import { supabaseAdmin } from '@/lib/supabaseAdmin'

// Ties copied QuickBooks invoices to bookings (harvest_appointments).
//
// Charlie (2026-12-06): auto-link only the sure matches; the front desk
// confirms the rest. "How do we make 100% sure matches?"
//
// SURE (written to appointment_invoice_links, no person needed):
//   1. booking_no    the invoice carries the booking's number (BK1234) in its
//                    memo, message, a custom field or any line.
//   2. tag_customer  a line names a kill tag AND kill date ("tag 15 (Oct 29)")
//                    that is one carcass in harvest_log, AND the invoice is
//                    billed to that booking's QuickBooks customer (producer or
//                    a listed customer). Tags restart every kill day, so tag +
//                    day + who pays is one animal.
//
// SUGGESTED (qbo_invoice_link_suggestions, front desk accepts or rejects):
//   - tag + kill date found, but billed to someone else (score 0.8)
//   - billed to the booking's QuickBooks customer, invoice dated 7 days before
//     to 120 days after the kill, no tag on the invoice: one such booking 0.6,
//     several 0.4 each. Only invoices from May 2026 on (the app's bookings
//     start in spring 2026).
//
// A name alone never links anything.

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
}

// "tag 15 (Oct 29)", "Tag 05 (Nov 3)", "tag 7 (10/29)"
const TAG_WITH_DATE = /\btag\s*#?\s*(\d{1,3})\s*\(\s*(?:([A-Za-z]{3,4})\.?\s+(\d{1,2})|(\d{1,2})\/(\d{1,2}))\s*\)/gi

export interface TagOnInvoice { tag: string; killDate: string }

function pad2(n: number) { return String(n).padStart(2, '0') }

/** Kill tags with their kill day, read from the invoice's lines. The year comes from the invoice date. */
export function findTags(lines: (string | null)[], txnDate: string | null): TagOnInvoice[] {
  if (!txnDate) return []
  const [ty, tm] = txnDate.split('-').map(Number)
  const out = new Map<string, TagOnInvoice>()
  for (const text of lines) {
    if (!text) continue
    for (const m of text.matchAll(TAG_WITH_DATE)) {
      const month = m[2] ? MONTHS[m[2].toLowerCase()] : Number(m[4])
      const day = Number(m[3] ?? m[5])
      if (!month || !day || day > 31) continue
      // An invoice is written after the kill: a later month means last year.
      const year = month > tm ? ty - 1 : ty
      const t = { tag: pad2(Number(m[1])), killDate: `${year}-${pad2(month)}-${pad2(day)}` }
      out.set(`${t.tag}|${t.killDate}`, t)
    }
  }
  return [...out.values()]
}

interface InvoiceRow {
  qbo_id: string
  txn_date: string | null
  qbo_customer_id: string | null
  booking_nos: string[]
  status: string
}

interface ApptRow {
  id: string
  booking_no: string
  harvest_date: string | null
  producer_qbo_customer_id: string | null
  customers: { qbo_customer_id?: string | null; customer_name?: string | null }[] | null
  status: string | null
}

function payerIds(a: ApptRow): Set<string> {
  const ids = new Set<string>()
  if (a.producer_qbo_customer_id) ids.add(String(a.producer_qbo_customer_id))
  for (const c of Array.isArray(a.customers) ? a.customers : []) if (c?.qbo_customer_id) ids.add(String(c.qbo_customer_id))
  return ids
}

function addDays(iso: string, n: number) {
  const d = new Date(iso + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

const APPT_COLS = 'id, booking_no, harvest_date, producer_qbo_customer_id, customers, status'
const SUGGEST_FROM = '2026-05-01'

export interface MatchSummary { invoices: number; linked: number; suggested: number }

/**
 * Match the given invoices (by QuickBooks id). Safe to re-run: links and
 * suggestions are upserted on their unique pair, and a suggestion the front
 * desk already decided is never reopened.
 */
export async function matchInvoices(invoiceIds: string[]): Promise<MatchSummary> {
  const summary: MatchSummary = { invoices: 0, linked: 0, suggested: 0 }
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const part = invoiceIds.slice(i, i + 200)
    const r = await matchBatch(part)
    summary.invoices += r.invoices
    summary.linked += r.linked
    summary.suggested += r.suggested
  }
  return summary
}

async function matchBatch(ids: string[]): Promise<MatchSummary> {
  const { data: invData, error: invErr } = await supabaseAdmin.from('qbo_invoices')
    .select('qbo_id, txn_date, qbo_customer_id, booking_nos, status').in('qbo_id', ids)
  if (invErr) throw new Error(`match read invoices: ${invErr.message}`)
  const invoices = ((invData ?? []) as InvoiceRow[]).filter(v => v.status !== 'voided' && v.status !== 'deleted')
  if (!invoices.length) return { invoices: 0, linked: 0, suggested: 0 }

  const { data: lineData } = await supabaseAdmin.from('qbo_invoice_lines')
    .select('qbo_invoice_id, description').in('qbo_invoice_id', invoices.map(v => v.qbo_id))
  const linesBy = new Map<string, string[]>()
  for (const l of (lineData ?? []) as { qbo_invoice_id: string; description: string | null }[]) {
    if (!linesBy.has(l.qbo_invoice_id)) linesBy.set(l.qbo_invoice_id, [])
    if (l.description) linesBy.get(l.qbo_invoice_id)!.push(l.description)
  }

  // Existing links, so a booking already tied to an invoice is not suggested again.
  const { data: linkData } = await supabaseAdmin.from('appointment_invoice_links')
    .select('appointment_id, qbo_invoice_id').in('qbo_invoice_id', invoices.map(v => v.qbo_id))
  const linked = new Set(((linkData ?? []) as { appointment_id: string; qbo_invoice_id: string }[]).map(l => `${l.qbo_invoice_id}|${l.appointment_id}`))

  const links: { appointment_id: string; qbo_invoice_id: string; method: string }[] = []
  const suggestions: { qbo_invoice_id: string; appointment_id: string; reason: string; score: number }[] = []
  const addLink = (inv: string, appt: string, method: string) => {
    const k = `${inv}|${appt}`
    if (linked.has(k)) return
    linked.add(k)
    links.push({ appointment_id: appt, qbo_invoice_id: inv, method })
  }
  const addSuggestion = (inv: string, appt: string, reason: string, score: number) => {
    if (linked.has(`${inv}|${appt}`)) return
    if (suggestions.some(s => s.qbo_invoice_id === inv && s.appointment_id === appt)) return
    suggestions.push({ qbo_invoice_id: inv, appointment_id: appt, reason, score })
  }

  for (const inv of invoices) {
    let sure = false

    // 1. Booking number on the invoice.
    if (inv.booking_nos?.length) {
      const { data } = await supabaseAdmin.from('harvest_appointments').select('id, booking_no').in('booking_no', inv.booking_nos)
      for (const a of (data ?? []) as { id: string }[]) { addLink(inv.qbo_id, a.id, 'booking_no'); sure = true }
    }

    // 2. Kill tag + kill date, and who pays.
    const tags = findTags(linesBy.get(inv.qbo_id) ?? [], inv.txn_date)
    for (const t of tags) {
      const { data: hl } = await supabaseAdmin.from('harvest_log')
        .select('appointment_id').eq('carcass_tag', t.tag).eq('harvest_date', t.killDate).not('appointment_id', 'is', null)
      const apptIds = [...new Set(((hl ?? []) as { appointment_id: string }[]).map(h => h.appointment_id))]
      if (!apptIds.length) continue
      const { data: appts } = await supabaseAdmin.from('harvest_appointments').select(APPT_COLS).in('id', apptIds)
      for (const a of (appts ?? []) as ApptRow[]) {
        if (inv.qbo_customer_id && payerIds(a).has(inv.qbo_customer_id)) {
          addLink(inv.qbo_id, a.id, 'tag_customer'); sure = true
        } else {
          addSuggestion(inv.qbo_id, a.id, `Tag ${t.tag} killed ${t.killDate} is on this invoice, but it is billed to a different QuickBooks customer than the booking.`, 0.8)
        }
      }
    }

    // 3. Same QuickBooks customer, near the kill date. Suggestion only.
    if (!sure && !tags.length && inv.qbo_customer_id && inv.txn_date && inv.txn_date >= SUGGEST_FROM) {
      const from = addDays(inv.txn_date, -120)
      const to = addDays(inv.txn_date, 7)
      const { data: near } = await supabaseAdmin.from('harvest_appointments').select(APPT_COLS)
        .gte('harvest_date', from).lte('harvest_date', to)
      const hits = ((near ?? []) as ApptRow[]).filter(a =>
        !['cancelled', 'canceled'].includes((a.status ?? '').toLowerCase()) && payerIds(a).has(inv.qbo_customer_id!))
      const score = hits.length === 1 ? 0.6 : 0.4
      for (const a of hits) {
        addSuggestion(inv.qbo_id, a.id,
          `Billed to the booking's QuickBooks customer ${hits.length === 1 ? '' : `(one of ${hits.length} bookings) `}and dated within 120 days after the kill on ${a.harvest_date}. No tag or booking number on the invoice.`,
          score)
      }
    }
  }

  if (links.length) {
    const { error } = await supabaseAdmin.from('appointment_invoice_links')
      .upsert(links, { onConflict: 'appointment_id,qbo_invoice_id', ignoreDuplicates: true })
    if (error) throw new Error(`write links: ${error.message}`)
  }
  if (suggestions.length) {
    // ignoreDuplicates: a suggestion already accepted or rejected stays as decided.
    const { error } = await supabaseAdmin.from('qbo_invoice_link_suggestions')
      .upsert(suggestions, { onConflict: 'qbo_invoice_id,appointment_id', ignoreDuplicates: true })
    if (error) throw new Error(`write suggestions: ${error.message}`)
  }
  return { invoices: invoices.length, linked: links.length, suggested: suggestions.length }
}
