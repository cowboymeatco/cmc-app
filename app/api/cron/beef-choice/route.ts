export const runtime = 'edge'
export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { fillBeefChoiceDays } from '@/lib/beefChoice'

// Each evening: save the USDA Choice cutout for any day we harvested our own
// beef and don't have it for yet. See lib/beefChoice.ts.
//
// USDA's afternoon boxed beef report is out by mid-afternoon Central, so
// vercel.json fires this at 23:00 UTC (4 PM Mountain in winter, 5 PM in
// summer). A day whose report isn't out yet is picked up by the next run.
//
// Guarded by CRON_SECRET and fails CLOSED.

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret) {
    return NextResponse.json({ error: 'CRON_SECRET is not configured — refusing to run' }, { status: 503 })
  }
  if (req.headers.get('authorization') !== `Bearer ${secret}`) {
    return new NextResponse('Unauthorized', { status: 401 })
  }
  try {
    return NextResponse.json({ ok: true, ...(await fillBeefChoiceDays()) })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
