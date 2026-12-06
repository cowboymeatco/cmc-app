import { qboFetch } from '@/lib/qbo'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// A copy of every QuickBooks invoice (and the payments against it) in the app.
//
// Charlie (2026-12-03): "We want all the old invoices on the portal so customers
// have a full history of transactions", and the front desk should find and
// print any invoice even when QuickBooks is slow or down. So the app keeps its
// own copy (qbo_invoices / qbo_invoice_lines / qbo_invoice_payments, see
// scripts/2026-12-06_qbo_invoice_mirror.sql) and every screen reads that.
//
// READ ONLY toward QuickBooks: this file only runs queries. Nothing here
// creates, changes or deletes anything in QuickBooks.
//
// Two ways in:
//   backfillStep()  the one-time copy of all ~11,100 invoices and their
//                   payments, 1,000 at a time, resumable (position kept in
//                   qbo_sync_state)
//   syncChanges()   every 30 minutes: invoices and payments changed since the
//                   last run, plus deletes from QuickBooks' change feed

// ── QuickBooks shapes (only what we read) ──────────────────────────────────

interface QboRef { value: string; name?: string }

interface QboLine {
  Id?: string
  LineNum?: number
  Description?: string
  Amount?: number
  DetailType: string
  SalesItemLineDetail?: { ItemRef?: QboRef; Qty?: number; UnitPrice?: number; ServiceDate?: string }
}

export interface QboInvoiceRecord {
  Id: string
  DocNumber?: string
  TxnDate?: string
  DueDate?: string
  CustomerRef?: QboRef
  TotalAmt?: number
  Balance?: number
  EmailStatus?: string
  BillEmail?: { Address?: string }
  PrivateNote?: string
  CustomerMemo?: { value?: string }
  CustomField?: { Name?: string; StringValue?: string }[]
  Line?: QboLine[]
  MetaData?: { CreateTime?: string; LastUpdatedTime?: string }
  status?: string // 'Deleted' in the change feed
}

interface QboPaymentRecord {
  Id: string
  TxnDate?: string
  PaymentRefNum?: string
  PaymentMethodRef?: QboRef
  Line?: { Amount?: number; LinkedTxn?: { TxnId: string; TxnType: string }[] }[]
  status?: string
}

interface QueryResponse<K extends string, T> { QueryResponse: Partial<Record<K, T[]>> & { maxResults?: number } }

const PAGE = 1000

// ── Booking numbers on an invoice ──────────────────────────────────────────

// BK1001, BK 1001, bk-1001. Word boundaries so "BK10012" in a phone number
// style string does not count twice.
const BOOKING_NO = /\bBK[\s-]?(\d{4,6})\b/gi

/** Every booking number written anywhere on the invoice: custom fields, memo, message, lines. */
export function findBookingNumbers(inv: QboInvoiceRecord): string[] {
  const texts = [
    inv.PrivateNote, inv.CustomerMemo?.value,
    ...(inv.CustomField ?? []).map(f => f.StringValue),
    ...(inv.Line ?? []).map(l => l.Description),
  ]
  const found = new Set<string>()
  for (const t of texts) {
    if (!t) continue
    for (const m of t.matchAll(BOOKING_NO)) found.add(`BK${Number(m[1])}`)
  }
  return [...found]
}

// ── Mapping ────────────────────────────────────────────────────────────────

function invoiceStatus(inv: QboInvoiceRecord): 'open' | 'paid' | 'voided' {
  const total = Number(inv.TotalAmt ?? 0)
  const balance = Number(inv.Balance ?? 0)
  // QuickBooks voids keep the invoice with every amount zeroed and "Voided" in the note.
  if (total === 0 && /\bvoided\b/i.test(inv.PrivateNote ?? '')) return 'voided'
  return balance > 0.004 ? 'open' : 'paid'
}

function lineKind(l: QboLine): 'item' | 'text' | 'subtotal' | 'discount' | 'other' {
  switch (l.DetailType) {
    case 'SalesItemLineDetail':
    case 'GroupLineDetail':
      return 'item'
    case 'DescriptionOnly':
      // The office writes per-animal subtotals as text lines ("Subtotal: $479.73")
      // because the API drops QuickBooks' own mid-invoice subtotals.
      return /^\s*sub\s*total\b/i.test(l.Description ?? '') ? 'subtotal' : 'text'
    case 'SubTotalLineDetail':
      return 'subtotal'
    case 'DiscountLineDetail':
      return 'discount'
    default:
      return 'other'
  }
}

function toInvoiceRow(inv: QboInvoiceRecord) {
  return {
    qbo_id: inv.Id,
    doc_number: inv.DocNumber ?? null,
    txn_date: inv.TxnDate ?? null,
    due_date: inv.DueDate ?? null,
    qbo_customer_id: inv.CustomerRef?.value ?? null,
    customer_name: inv.CustomerRef?.name ?? null,
    total: Number(inv.TotalAmt ?? 0),
    balance: Number(inv.Balance ?? 0),
    status: invoiceStatus(inv),
    email_status: inv.EmailStatus ?? null,
    bill_email: inv.BillEmail?.Address ?? null,
    private_note: inv.PrivateNote ?? null,
    customer_memo: inv.CustomerMemo?.value ?? null,
    booking_nos: findBookingNumbers(inv),
    qbo_created_at: inv.MetaData?.CreateTime ?? null,
    qbo_updated_at: inv.MetaData?.LastUpdatedTime ?? null,
    raw: inv,
    synced_at: new Date().toISOString(),
  }
}

function toLineRows(inv: QboInvoiceRecord) {
  // The trailing SubTotalLineDetail (the invoice total) carries no LineNum and
  // repeats TotalAmt; it is kept as the last line so nothing QuickBooks sent is lost.
  const lines = [...(inv.Line ?? [])].sort((a, b) => (a.LineNum ?? 1e9) - (b.LineNum ?? 1e9))
  return lines.map((l, i) => ({
    qbo_invoice_id: inv.Id,
    position: i + 1,
    kind: lineKind(l),
    description: l.Description ?? null,
    item_name: l.SalesItemLineDetail?.ItemRef?.name ?? null,
    qty: l.SalesItemLineDetail?.Qty ?? null,
    rate: l.SalesItemLineDetail?.UnitPrice ?? null,
    amount: l.Amount ?? null,
    service_date: l.SalesItemLineDetail?.ServiceDate ?? null,
  }))
}

function toPaymentRows(p: QboPaymentRecord) {
  const applied = new Map<string, number>()
  for (const line of p.Line ?? []) {
    for (const link of line.LinkedTxn ?? []) {
      if (link.TxnType !== 'Invoice') continue
      applied.set(link.TxnId, (applied.get(link.TxnId) ?? 0) + Number(line.Amount ?? 0))
    }
  }
  return [...applied].map(([invoiceId, amount]) => ({
    qbo_payment_id: p.Id,
    qbo_invoice_id: invoiceId,
    txn_date: p.TxnDate ?? null,
    amount: Math.round(amount * 100) / 100,
    method: p.PaymentMethodRef?.name ?? null,
    reference: p.PaymentRefNum ?? null,
    synced_at: new Date().toISOString(),
  }))
}

// ── Writes to the app's copy ───────────────────────────────────────────────

async function chunked<T>(rows: T[], size: number, fn: (part: T[]) => Promise<void>) {
  for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size))
}

/** Upsert invoices and replace their lines. Returns the ids written. */
export async function saveInvoices(invoices: QboInvoiceRecord[]): Promise<string[]> {
  const live = invoices.filter(i => i.status !== 'Deleted')
  if (!live.length) return []
  await chunked(live.map(toInvoiceRow), 200, async part => {
    const { error } = await supabaseAdmin.from('qbo_invoices').upsert(part, { onConflict: 'qbo_id' })
    if (error) throw new Error(`qbo_invoices upsert: ${error.message}`)
  })
  const ids = live.map(i => i.Id)
  // Lines are replaced whole: an edited invoice can gain, lose or reorder lines.
  await chunked(ids, 200, async part => {
    const { error } = await supabaseAdmin.from('qbo_invoice_lines').delete().in('qbo_invoice_id', part)
    if (error) throw new Error(`qbo_invoice_lines delete: ${error.message}`)
  })
  await chunked(live.flatMap(toLineRows), 1000, async part => {
    const { error } = await supabaseAdmin.from('qbo_invoice_lines').insert(part)
    if (error) throw new Error(`qbo_invoice_lines insert: ${error.message}`)
  })
  return ids
}

/** Upsert payments; a payment re-applied to other invoices drops its old rows first. */
export async function savePayments(payments: QboPaymentRecord[]): Promise<number> {
  const live = payments.filter(p => p.status !== 'Deleted')
  const ids = payments.map(p => p.Id)
  await chunked(ids, 200, async part => {
    const { error } = await supabaseAdmin.from('qbo_invoice_payments').delete().in('qbo_payment_id', part)
    if (error) throw new Error(`qbo_invoice_payments delete: ${error.message}`)
  })
  const rows = live.flatMap(toPaymentRows)
  await chunked(rows, 1000, async part => {
    const { error } = await supabaseAdmin.from('qbo_invoice_payments').insert(part)
    if (error) throw new Error(`qbo_invoice_payments insert: ${error.message}`)
  })
  return rows.length
}

async function markInvoicesDeleted(ids: string[]) {
  if (!ids.length) return
  const { error } = await supabaseAdmin.from('qbo_invoices')
    .update({ status: 'deleted', balance: 0, synced_at: new Date().toISOString() }).in('qbo_id', ids)
  if (error) throw new Error(`mark deleted: ${error.message}`)
}

// ── Sync state ─────────────────────────────────────────────────────────────

export async function getState(key: string): Promise<string | null> {
  const { data } = await supabaseAdmin.from('qbo_sync_state').select('value').eq('key', key).maybeSingle()
  return (data?.value as string | undefined) ?? null
}

export async function setState(key: string, value: string) {
  const { error } = await supabaseAdmin.from('qbo_sync_state')
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) throw new Error(`qbo_sync_state: ${error.message}`)
}

// ── QuickBooks reads ───────────────────────────────────────────────────────

async function queryPage<K extends 'Invoice' | 'Payment', T>(entity: K, where: string, order: string, start: number): Promise<T[]> {
  const q = `select * from ${entity}${where ? ` where ${where}` : ''} orderby ${order} startposition ${start} maxresults ${PAGE}`
  const res = await qboFetch<QueryResponse<K, T>>(`query?query=${encodeURIComponent(q)}`)
  return (res.QueryResponse[entity] ?? []) as T[]
}

// ── One-time copy ──────────────────────────────────────────────────────────

export interface BackfillResult {
  entity: 'Invoice' | 'Payment'
  pages: number
  rows: number
  nextPosition: number | null // null once that entity is done
}

/**
 * Copy up to `maxPages` pages (1,000 each) of invoices, then payments, from
 * where the last run stopped. Safe to run again and again; already copied rows
 * are upserted, not duplicated. Returns what it did and touched invoice ids.
 */
export async function backfillStep(maxPages = 3): Promise<{ results: BackfillResult[]; invoiceIds: string[] }> {
  const results: BackfillResult[] = []
  const invoiceIds: string[] = []
  let budget = maxPages

  for (const entity of ['Invoice', 'Payment'] as const) {
    const key = `backfill_${entity.toLowerCase()}_position`
    const saved = await getState(key)
    if (saved === 'done') continue
    let start = Number(saved ?? 1) || 1
    const r: BackfillResult = { entity, pages: 0, rows: 0, nextPosition: start }
    while (budget > 0) {
      budget--
      // Oldest first, so a run that stops halfway leaves a clean "copied up to" line.
      if (entity === 'Invoice') {
        const batch = await queryPage<'Invoice', QboInvoiceRecord>('Invoice', '', 'MetaData.CreateTime', start)
        invoiceIds.push(...await saveInvoices(batch))
        r.rows += batch.length
        r.pages++
        if (batch.length < PAGE) { r.nextPosition = null; break }
      } else {
        const batch = await queryPage<'Payment', QboPaymentRecord>('Payment', '', 'MetaData.CreateTime', start)
        r.rows += await savePayments(batch)
        r.pages++
        if (batch.length < PAGE) { r.nextPosition = null; break }
      }
      start += PAGE
      r.nextPosition = start
    }
    await setState(key, r.nextPosition === null ? 'done' : String(r.nextPosition))
    results.push(r)
    if (budget <= 0) break
  }
  return { results, invoiceIds }
}

// ── Every 30 minutes ───────────────────────────────────────────────────────

interface CdcResponse {
  CDCResponse: { QueryResponse: { Invoice?: QboInvoiceRecord[]; Payment?: QboPaymentRecord[] }[] }[]
}

/**
 * Pull invoices and payments changed since the last run. Overlaps the last run
 * by 5 minutes so an edit saved during a run is not missed. Deletes come from
 * QuickBooks' change feed, which only reaches back 30 days.
 */
export async function syncChanges(now = new Date()): Promise<{ since: string; invoices: number; payments: number; deleted: number; invoiceIds: string[] }> {
  const last = await getState('sync_changed_since')
  const sinceDate = last ? new Date(Date.parse(last) - 5 * 60_000) : new Date(now.getTime() - 24 * 3600_000)
  const since = sinceDate.toISOString()
  const where = `MetaData.LastUpdatedTime >= '${since}'`

  const invoiceIds: string[] = []
  let invoices = 0
  for (let start = 1; ; start += PAGE) {
    const batch = await queryPage<'Invoice', QboInvoiceRecord>('Invoice', where, 'MetaData.LastUpdatedTime', start)
    invoiceIds.push(...await saveInvoices(batch))
    invoices += batch.length
    if (batch.length < PAGE) break
  }

  let payments = 0
  const paymentRecords: QboPaymentRecord[] = []
  for (let start = 1; ; start += PAGE) {
    const batch = await queryPage<'Payment', QboPaymentRecord>('Payment', where, 'MetaData.LastUpdatedTime', start)
    paymentRecords.push(...batch)
    payments += await savePayments(batch)
    if (batch.length < PAGE) break
  }

  let deleted = 0
  if (now.getTime() - sinceDate.getTime() < 29 * 86_400_000) {
    const cdc = await qboFetch<CdcResponse>(`cdc?entities=Invoice,Payment&changedSince=${encodeURIComponent(since)}`)
    const deletedInvoices: string[] = []
    const deletedPayments: QboPaymentRecord[] = []
    for (const block of cdc.CDCResponse ?? []) {
      for (const qr of block.QueryResponse ?? []) {
        for (const inv of qr.Invoice ?? []) if (inv.status === 'Deleted') deletedInvoices.push(inv.Id)
        for (const p of qr.Payment ?? []) if (p.status === 'Deleted') deletedPayments.push(p)
      }
    }
    await markInvoicesDeleted(deletedInvoices)
    await savePayments(deletedPayments) // drops their rows
    deleted = deletedInvoices.length + deletedPayments.length
  }

  // Invoices whose balance moved because of a payment are re-read by the
  // invoice query above (a payment updates the invoice's LastUpdatedTime).
  await setState('sync_changed_since', now.toISOString())
  return { since, invoices, payments, deleted, invoiceIds }
}
