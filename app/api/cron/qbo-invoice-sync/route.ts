export const runtime = 'nodejs'
export const maxDuration = 300
export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { backfillStep, getState, setState, syncChanges } from '@/lib/qboInvoiceMirror'
import { matchInvoices } from '@/lib/qboInvoiceMatch'

// Keeps the app's copy of QuickBooks invoices current (see lib/qboInvoiceMirror.ts).
// Every 30 minutes from vercel.json. READ ONLY toward QuickBooks.
//
// Each run:
//   1. while the one-time copy is unfinished, copies the next 2,000 invoices
//      or payments (about 6 runs for ~11,100 invoices and their payments)
//   2. pulls everything changed in QuickBooks since the last run
//   3. matches the invoices it touched to bookings (lib/qboInvoiceMatch.ts)
//
// ?mode=rematch re-runs matching over the whole copy, 2,000 invoices a call,
// resumable. Use after booking numbers or QuickBooks customer links change.
//
// Off until QBO_INVOICE_MIRROR_ENABLED=1 (the tables must exist first:
// scripts/2026-12-06_qbo_invoice_mirror.sql). Guarded by CRON_SECRET, fails closed.

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret) return NextResponse.json({ error: 'CRON_SECRET is not configured — refusing to run' }, { status: 503 })
  if (req.headers.get('authorization') !== `Bearer ${secret}`) return new NextResponse('Unauthorized', { status: 401 })
  if (process.env.QBO_INVOICE_MIRROR_ENABLED !== '1') {
    return NextResponse.json({ skipped: 'QBO_INVOICE_MIRROR_ENABLED is not 1' })
  }

  const mode = req.nextUrl.searchParams.get('mode') ?? 'sync'
  try {
    if (mode === 'rematch') {
      const offset = Number(await getState('rematch_offset') ?? 0) || 0
      const { data, error } = await supabaseAdmin.from('qbo_invoices').select('qbo_id')
        .order('qbo_id').range(offset, offset + 1999)
      if (error) throw new Error(error.message)
      const ids = (data ?? []).map(r => r.qbo_id as string)
      const matched = await matchInvoices(ids)
      const done = ids.length < 2000
      await setState('rematch_offset', done ? '0' : String(offset + ids.length))
      return NextResponse.json({ mode, offset, done, matched })
    }

    const backfillDone = (await getState('backfill_invoice_position')) === 'done'
      && (await getState('backfill_payment_position')) === 'done'
    const backfill = backfillDone ? null : await backfillStep(2)
    const changes = await syncChanges()
    const touched = [...new Set([...(backfill?.invoiceIds ?? []), ...changes.invoiceIds])]
    const matched = await matchInvoices(touched)
    return NextResponse.json({
      mode: 'sync',
      backfill: backfill?.results ?? 'done',
      changes: { since: changes.since, invoices: changes.invoices, payments: changes.payments, deleted: changes.deleted },
      matched,
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    console.error('[qbo-invoice-sync]', message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
