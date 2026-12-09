import { NextRequest, NextResponse } from 'next/server'
import { draftAll } from '@/lib/sms/drafts'
import { sendQueued } from '@/lib/sms/send'
import { callbackOrigin, draftsSince } from '@/lib/sms/config'

// Customer status texts, every 15 minutes (vercel.json).
//
//   1. Drafts a text for each new event (ready for release, picked up,
//      producer's last share out, paid, retail order ready). Drafts wait on
//      /texts for the desk; nothing here writes a text on its own say-so.
//   2. Hands approved (queued) texts to Zapier, inside 8 AM to 7 PM Mountain.
//   3. Flags hand-offs Zapier never confirmed as "check MessageDesk".
//
// SMS_DRAFTS_SINCE unset → step 1 does nothing. Guarded by CRON_SECRET and
// fails CLOSED.

export const maxDuration = 60

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret) return NextResponse.json({ error: 'CRON_SECRET is not configured — refusing to run' }, { status: 503 })
  if (req.headers.get('authorization') !== `Bearer ${secret}`) return new NextResponse('Unauthorized', { status: 401 })

  const since = draftsSince()
  const drafts = since ? await draftAll(since) : { skipped: 'SMS_DRAFTS_SINCE not set' }
  const sends = await sendQueued(callbackOrigin())
  return NextResponse.json({ ok: true, since, drafts, sends })
}
