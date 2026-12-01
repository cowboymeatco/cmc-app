// ──────────────────────────────────────────────────────────────────────────────
// Register sync: keep the Clover register holding a current order for every
// open QuickBooks invoice, so a customer who walks in unannounced is already
// rung up and nobody has to go to the app first.
//
// Pairs with ringUpSweep.ts, which handles removal. Together, one scheduled run
// reconciles three ways:
//
//   create  — open invoice with no order on the register yet
//   update  — order exists but the balance has moved
//   remove  — invoice settled in QuickBooks            (the sweep)
//
// UPDATE MATTERS MORE THAN IT LOOKS. Billing accumulates dated service lines
// onto open invoices as work happens, so an invoice pushed Monday at $180 can
// genuinely be $340 by Thursday. The Send to Register button re-reads the
// balance when it's pressed; a preloaded order has no such protection, so
// something has to keep it honest.
//
// An update changes the amount on the existing order, keeping its id. It used to be
// delete-then-recreate, which made every QuickBooks late fee show up at the
// counter as a brand-new ticket for the same invoice. Only ever applied to an
// order that is unpaid and untouched.
//
// Same gates as the sweep — never modify an order carrying payments or a
// cashier's added items. Those get logged for a person instead, because
// correcting an amount underneath someone mid-transaction is worse than a
// stale number.
//
// REGISTER CHANGED. An order a cashier has changed (items rung on, or the
// invoice line taken off) is still never edited, but it is no longer skipped
// blind: its live Clover total is compared with the QuickBooks balance, and a
// mismatch is flagged with both amounts so Billing can show it in its own list.
// James Wilk's 2999C was the case: $360 invoice line gone, $23.06 of pork chops
// rung on, and nothing anywhere said so. Each new mismatch is written to the
// log once (action 'flagged'), not every morning.
// ──────────────────────────────────────────────────────────────────────────────

import {
  getRingUpOrders,
  getOrderPayments,
  lineItemsOf,
  createRingUpOrder,
  updateRingUpAmount,
  parseRingUpDocNumber,
  type CloverOrder,
} from '@/lib/cloverOrders'
import { getOpenInvoices, type OpenInvoice } from '@/lib/qboInvoices'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { ordersWithRecordedPayment } from '@/lib/ringUpPayments'

// Each create costs 2 Clover calls and each update 3, all sequential to stay
// under Clover's rate limit. Cap the work per run so a first sync of a large
// backlog can't run past the function timeout and leave the register in a
// half-built state. Anything skipped is reported, never silently dropped.
const MAX_WRITES_PER_RUN = 25

export interface SyncDecision {
  docNumber: string
  customerName: string
  title: string
  amountCents: number
  action: 'create' | 'update' | 'skip'
  reason: string
  orderId?: string
  lineItemId?: string
  lineName?: string
  // Set when a cashier changed the order and it no longer matches QuickBooks.
  registerChanged?: RegisterChange
}

export interface RegisterChange {
  registerCents: number      // Clover's live order total
  qboCents: number           // open balance in QuickBooks
  invoiceLineMissing: boolean // the line the sync put on the order is gone
  extras: string[]           // names of lines a cashier added
}

// Clover's own total when it has one (it stays null until a device opens the
// order), otherwise the sum of the line prices.
function registerTotalCents(order: CloverOrder): number {
  if (typeof order.total === 'number') return order.total
  return lineItemsOf(order).reduce((s, li) => s + (li.price ?? 0), 0)
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`

function registerChangeReason(c: RegisterChange): string {
  const what = c.invoiceLineMissing
    ? 'invoice line missing'
    : `counter added ${c.extras.join(', ') || 'items'}`
  return `Register ${dollars(c.registerCents)} / QuickBooks ${dollars(c.qboCents)}, ${what}`
}

async function classify(inv: OpenInvoice, order: CloverOrder | undefined, recordedOrders: Set<string>): Promise<SyncDecision> {
  const base = {
    docNumber: inv.docNumber,
    customerName: inv.customerName,
    title: `${inv.customerName.toUpperCase()} — INV ${inv.docNumber}`,
    amountCents: inv.balanceCents,
  }

  if (!order) {
    return { ...base, action: 'create', reason: `not on the register yet` }
  }

  const skip = (reason: string): SyncDecision =>
    ({ ...base, action: 'skip', reason, orderId: order.id })

  try {
    // Line items came back with the order list, so the common case — order
    // exists and the amount already matches — costs no API calls at all.
    const lineItems = lineItemsOf(order)
    const extras = lineItems.filter(li => li.name !== order.title)
    const invoiceLineMissing = !lineItems.some(li => li.name === order.title)

    // A cashier changed the order. Never touch it, but compare what the
    // register would charge with what QuickBooks says is owed, and say so
    // with both amounts. No API call: the total came back with the order list.
    if (extras.length > 0 || invoiceLineMissing) {
      const registerCents = registerTotalCents(order)
      if (invoiceLineMissing || registerCents !== inv.balanceCents) {
        const change: RegisterChange = {
          registerCents,
          qboCents: inv.balanceCents,
          invoiceLineMissing,
          extras: extras.map(li => li.name ?? 'unnamed'),
        }
        return { ...skip(registerChangeReason(change)), registerChanged: change }
      }
    }

    if (extras.length > 0) {
      return skip(`cashier added ${extras.map(li => li.name ?? 'unnamed').join(', ')} — needs a person`)
    }
    if (lineItems.length !== 1) {
      return skip(`expected 1 line item, found ${lineItems.length} — needs a person`)
    }

    const onRegister = lineItems[0].price ?? 0
    if (onRegister === inv.balanceCents) return skip('already on the register, amount current')

    // Only now, with a real amount discrepancy to act on, is the payment check
    // worth a call. A paid order is a sales record and must not be replaced.
    const payments = await getOrderPayments(order.id)
    if (payments.length > 0) {
      const total = payments.reduce((s, p) => s + (p.amount ?? 0), 0)
      // Paid short at the counter, and the app has recorded that payment in
      // QuickBooks (lib/ringUpPayments): the balance left is real, so it goes
      // back on the register as a new ticket. Only on the app's own record —
      // a paid ticket whose payment nobody recorded yet may just be waiting,
      // and a second ticket then would invite charging the customer twice.
      if (recordedOrders.has(order.id)) {
        return { ...base, action: 'create', reason: `remaining balance after $${(total / 100).toFixed(2)} paid on the register` }
      }
      return skip(`paid on the register ($${(total / 100).toFixed(2)})`)
    }

    return {
      ...base,
      action: 'update',
      orderId: order.id,
      lineItemId: lineItems[0].id,
      lineName: lineItems[0].name,
      reason: `register has $${(onRegister / 100).toFixed(2)}, QuickBooks says $${inv.balance.toFixed(2)}`,
    }
  } catch (e) {
    return skip(`could not verify (${e instanceof Error ? e.message : String(e)})`)
  }
}

// Everything both halves of the reconcile need, fetched once: two API calls
// total, regardless of how many orders are on the register.
export interface ReconcileContext {
  invoices: OpenInvoice[]
  orders: CloverOrder[]
  openDocNumbers: Set<string>
}

export async function loadContext(): Promise<ReconcileContext> {
  const [invoices, orders] = await Promise.all([getOpenInvoices(), getRingUpOrders()])
  return { invoices, orders, openDocNumbers: new Set(invoices.map(i => i.docNumber)) }
}

export async function planSync(ctx?: ReconcileContext): Promise<SyncDecision[]> {
  const { invoices, orders } = ctx ?? (await loadContext())

  // The NEWEST order per invoice is the live one (orders come back newest
  // first), the same one the sweep keeps when it clears duplicates. That
  // matters once a partly paid ticket has a remaining-balance ticket after it:
  // the old, paid one is history. Any other duplicate surfaces through the
  // sweep rather than being silently reconciled here.
  const byDoc = new Map<string, CloverOrder>()
  for (const o of orders) {
    const doc = parseRingUpDocNumber(o.title)
    if (doc && !byDoc.has(doc)) byDoc.set(doc, o)
  }
  // Empty until the payment recorder is live (its log table doesn't exist in
  // test mode), so until then this changes nothing.
  const recordedOrders = await ordersWithRecordedPayment([...byDoc.values()].map(o => o.id))

  const decisions: SyncDecision[] = []
  for (const inv of invoices) {
    decisions.push(await classify(inv, byDoc.get(inv.docNumber), recordedOrders))
  }
  return decisions
}

export interface SyncResult {
  created: SyncDecision[]
  updated: SyncDecision[]
  skipped: SyncDecision[]
  flagged: SyncDecision[] // register-changed orders logged for the first time this run
  errors: { decision: SyncDecision; error: string }[]
  deferred: number // work left for the next run because of the per-run cap
}

export async function runSync(triggeredBy: 'cron' | 'manual', ctx?: ReconcileContext): Promise<SyncResult> {
  const decisions = await planSync(ctx)
  const result: SyncResult = { created: [], updated: [], skipped: [], flagged: [], errors: [], deferred: 0 }
  const rows: Record<string, unknown>[] = []
  let writes = 0

  for (const d of decisions) {
    if (d.action === 'skip') {
      result.skipped.push(d)
      continue // skips are the steady state — logging them every run would bury the real events
    }
    if (writes >= MAX_WRITES_PER_RUN) {
      result.deferred++
      continue
    }
    writes++

    try {
      // An update keeps the same order and changes only its amount. Safe
      // only because the gates above proved it unpaid and untouched.
      let orderId = d.orderId
      if (d.action === 'update') {
        // Never fall through to a create here — that would put the invoice on
        // the register twice.
        if (!d.orderId || !d.lineItemId || !d.lineName) throw new Error(`update for INV ${d.docNumber} is missing its order or line item id`)
        await updateRingUpAmount({
          orderId: d.orderId,
          lineItemId: d.lineItemId,
          lineName: d.lineName,
          docNumber: d.docNumber,
          amountCents: d.amountCents,
        })
      } else {
        const order = await createRingUpOrder({
          customerName: d.customerName,
          docNumber: d.docNumber,
          amountCents: d.amountCents,
        })
        orderId = order.id
      }
      const done = { ...d, orderId }
      ;(d.action === 'create' ? result.created : result.updated).push(done)
      rows.push(logRow(done, triggeredBy, d.action === 'create' ? 'created' : 'updated', 'ok', ''))
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      result.errors.push({ decision: d, error })
      rows.push(logRow(d, triggeredBy, d.action === 'create' ? 'created' : 'updated', 'error', error))
    }
  }

  // Register changes: skips are not logged, but a mismatch a cashier made is
  // worth a record. Log each one the first time it shows up. Same order and
  // same wording (which carries both amounts) means it was already written,
  // so the 5am run doesn't add the same row every day. If the log can't be
  // read, write nothing rather than risk a duplicate every run; the live list
  // on Billing still shows it.
  const changed = result.skipped.filter(d => d.registerChanged && d.orderId)
  if (changed.length > 0) {
    const { data: seen, error } = await supabaseAdmin
      .from('clover_ringup_sweep_log')
      .select('clover_order_id, reason')
      .eq('action', 'flagged')
      .in('clover_order_id', changed.map(d => d.orderId as string))
    if (error) {
      console.error(`register sync flag lookup failed: ${error.message}`)
    } else {
      const already = new Set((seen ?? []).map(r => `${r.clover_order_id}|${r.reason}`))
      for (const d of changed) {
        if (already.has(`${d.orderId}|${d.reason}`)) continue
        result.flagged.push(d)
        rows.push(logRow(d, triggeredBy, 'flagged', 'ok', ''))
      }
    }
  }

  if (result.deferred > 0) {
    rows.push({
      clover_order_id: '', doc_number: '', title: `${result.deferred} invoice(s) deferred`,
      amount_cents: null, action: 'deferred', status: 'ok', error: '',
      reason: `per-run cap of ${MAX_WRITES_PER_RUN} reached — the next run picks these up`,
      triggered_by: triggeredBy,
    })
  }

  if (rows.length > 0) {
    const { error } = await supabaseAdmin.from('clover_ringup_sweep_log').insert(rows)
    if (error) console.error(`register sync log write failed: ${error.message}`)
  }

  return result
}

function logRow(d: SyncDecision, triggeredBy: string, action: string, status: string, error: string) {
  return {
    clover_order_id: d.orderId ?? '',
    doc_number: d.docNumber,
    title: d.title,
    amount_cents: d.amountCents,
    action,
    reason: d.reason,
    status,
    error,
    triggered_by: triggeredBy,
  }
}
