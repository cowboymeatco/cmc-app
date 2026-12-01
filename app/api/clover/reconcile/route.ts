export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { planSweep, runSweep, removeOrphan } from '@/lib/ringUpSweep'
import { planSync, runSync, loadContext } from '@/lib/ringUpSync'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// Register reconcile, for the /billing UI.
//   GET               -> what a run would do right now + recent history
//   POST {phase:sync}  -> create/correct orders for open invoices
//   POST {phase:sweep} -> remove orders whose invoice is settled
//   POST {phase:remove-orphan, orderId} -> a person clears one orphan (see below)
//
// The two phases are SEPARATE requests on purpose. Running both in one call
// timed out (504) against a populated register: the writes had completed but
// the response never came back, which reads like total failure when it wasn't.
// The UI fires them in sequence so each gets its own function budget.
//
// The scheduled run lives at /api/cron/register-sync so Vercel's plain GET
// can't trigger writes through this read path.

export async function GET() {
  try {
    const ctx = await loadContext()
    const [sweepDecisions, syncDecisions, history] = await Promise.all([
      planSweep({ orders: ctx.orders, openDocNumbers: ctx.openDocNumbers }),
      planSync(ctx),
      supabaseAdmin
        .from('clover_ringup_sweep_log')
        .select('created_at, doc_number, title, amount_cents, action, reason, status, error, triggered_by')
        .order('created_at', { ascending: false })
        .limit(25),
    ])
    return NextResponse.json({
      wouldRemove: sweepDecisions.filter(d => d.action === 'remove'),
      wouldKeep: sweepDecisions.filter(d => d.action === 'keep' && !d.orphan),
      // Tickets whose invoice has vanished from QuickBooks — a person decides.
      orphans: sweepDecisions.filter(d => d.orphan),
      wouldCreate: syncDecisions.filter(d => d.action === 'create'),
      wouldUpdate: syncDecisions.filter(d => d.action === 'update'),
      // Orders a cashier changed that no longer match QuickBooks, with both
      // amounts. Shown in their own list, above needsPerson.
      registerChanged: syncDecisions.filter(d => d.action === 'skip' && d.registerChanged),
      // Only the skips that need a human — "amount current" is the steady
      // state and would drown the interesting ones.
      needsPerson: syncDecisions.filter(d => d.action === 'skip' && !d.registerChanged && d.reason.includes('needs a person')),
      history: history.data ?? [],
      historyError: history.error?.message,
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  try {
    const { phase, orderId } = await req.json().catch(() => ({ phase: 'sync' }))

    if (phase === 'remove-orphan') {
      if (typeof orderId !== 'string' || !orderId) {
        return NextResponse.json({ error: 'orderId required' }, { status: 400 })
      }
      const removed = await removeOrphan(orderId)
      return NextResponse.json({ phase, removed })
    }

    if (phase === 'sweep') {
      const sweep = await runSweep('manual')
      return NextResponse.json({ phase, removed: sweep.removed, errors: sweep.errors })
    }

    const sync = await runSync('manual')
    return NextResponse.json({
      phase: 'sync',
      created: sync.created,
      updated: sync.updated,
      flagged: sync.flagged,
      deferred: sync.deferred,
      errors: sync.errors,
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
