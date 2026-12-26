// Sending an approved text: app → Zapier "Catch Raw Hook" → MessageDesk Reach
// "Send Message to Contact" → Zapier POSTs back to /api/sms/zapier.
//
// Guard rails, all fail closed:
//   - nothing goes without ZAPIER_SMS_HOOK_URL and SMS_HOOK_SECRET
//   - until SMS_LIVE=1 every text goes to SMS_TEST_TO instead of the customer;
//     with neither set nothing goes
//   - 8 AM to 7 PM Mountain only; approvals outside that wait in `queued`
//   - DAILY_CAP texts per shop day
//   - each row moves queued → sending in one conditional update, so two
//     callers can never send the same row twice
//   - Zapier's 200 marks the text `sent` (handed to MessageDesk's Zap). The
//     Zap may report back (/api/sms/zapier) with MessageDesk's message id or a
//     failure; that step is optional because it costs a second Zapier task
//   - a row left in `sending` longer than CALLBACK_WAIT_MIN (the hand-off broke
//     mid-way) → `check`, never a resend

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isoDate } from '@/lib/dates'
import { isOptedOut } from '@/lib/sms/phone'
import { checkBookedText } from '@/lib/sms/booked'
import { CALLBACK_WAIT_MIN, DAILY_CAP, inSendHours, isLive } from '@/lib/sms/config'

const enc = new TextEncoder()

async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)))
  return Array.from(sig, b => b.toString(16).padStart(2, '0')).join('')
}

function secret(): string | null {
  const s = (process.env.SMS_HOOK_SECRET ?? '').trim()
  return s.length >= 32 ? s : null
}

/** Per-text token Zapier hands back with its report. Only this server can make one. */
export async function sendToken(outboxId: string): Promise<string | null> {
  const s = secret()
  return s ? hmacHex(s, `sms-outbox:${outboxId}`) : null
}

export async function verifySendToken(outboxId: string, token: string | null | undefined): Promise<boolean> {
  const want = await sendToken(outboxId)
  if (!want || !token || token.length !== want.length) return false
  let diff = 0
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ token.charCodeAt(i)
  return diff === 0
}

/** The shared header value the inbound (STOP/START) Zap sends. */
export function inboundSecretOk(header: string | null): boolean {
  const s = secret()
  if (!s || !header || header.length !== s.length) return false
  let diff = 0
  for (let i = 0; i < s.length; i++) diff |= s.charCodeAt(i) ^ header.charCodeAt(i)
  return diff === 0
}

export interface SendReadiness { ok: boolean; live: boolean; testTo: string | null; reason?: string }

export function sendReadiness(): SendReadiness {
  const live = isLive()
  const testTo = (process.env.SMS_TEST_TO ?? '').trim() || null
  if (!(process.env.ZAPIER_SMS_HOOK_URL ?? '').trim()) return { ok: false, live, testTo, reason: 'Sending is not set up yet (no Zapier hook).' }
  if (!secret()) return { ok: false, live, testTo, reason: 'Sending is not set up yet (no hook secret).' }
  if (!live && !testTo) return { ok: false, live, testTo, reason: 'Test mode has no test number, so nothing can go.' }
  return { ok: true, live, testTo }
}

async function sentToday(): Promise<number> {
  const { data } = await supabaseAdmin
    .from('sms_outbox').select('sending_at')
    .in('status', ['sending', 'sent', 'check'])
    .gte('sending_at', new Date(Date.now() - 36 * 3_600_000).toISOString())
  const today = isoDate()
  return (data ?? []).filter(r => r.sending_at && isoDate(new Date(r.sending_at)) === today).length
}

/** Desk approval: draft → queued. Sends right away when inside send hours. */
export async function approveText(id: string, approver: string, origin: string) {
  const { data: row } = await supabaseAdmin.from('sms_outbox').select('id, status, phone').eq('id', id).maybeSingle()
  if (!row) return { ok: false, error: 'Text not found.' }
  if (row.status !== 'draft') return { ok: false, error: `This text is already ${row.status}.` }
  if (!row.phone) return { ok: false, error: 'Pick or enter a phone number first.' }
  if (await isOptedOut(row.phone)) {
    await supabaseAdmin.from('sms_outbox').update({ status: 'skipped', error: 'opted out (replied STOP)', updated_at: new Date().toISOString() }).eq('id', id).eq('status', 'draft')
    return { ok: false, error: 'That number replied STOP, so the text was skipped.' }
  }
  const { data: claimed } = await supabaseAdmin.from('sms_outbox').update({
    status: 'queued', approved_by: approver.slice(0, 60), approved_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).eq('id', id).eq('status', 'draft').select('id')
  if (!claimed?.length) return { ok: false, error: 'Someone else just handled this text.' }
  if (!inSendHours()) return { ok: true, queued: true, note: 'Approved. It goes out after 8 AM.' }
  const r = await trySend(id, origin)
  return { ok: true, queued: !r.sent, note: r.note }
}

/** Hand one queued text to Zapier. Safe to call from several places at once. */
export async function trySend(id: string, origin: string): Promise<{ sent: boolean; note: string }> {
  const ready = sendReadiness()
  if (!ready.ok) return { sent: false, note: `Approved and waiting. ${ready.reason}` }
  if (!inSendHours()) return { sent: false, note: 'Approved. It goes out after 8 AM.' }
  if ((await sentToday()) >= DAILY_CAP) return { sent: false, note: `Approved. Today's limit of ${DAILY_CAP} texts is reached, so it goes tomorrow.` }

  const { data: row } = await supabaseAdmin.from('sms_outbox').select('id, phone, body, status, customer_id, kind, source_id, meta').eq('id', id).maybeSingle()
  if (!row || row.status !== 'queued' || !row.phone) return { sent: false, note: 'Not waiting to send.' }
  if (await isOptedOut(row.phone)) {
    await supabaseAdmin.from('sms_outbox').update({ status: 'skipped', error: 'opted out (replied STOP)', updated_at: new Date().toISOString() }).eq('id', id).eq('status', 'queued')
    return { sent: false, note: 'That number replied STOP, so the text was skipped.' }
  }

  // A booked date text must match the booking as it stands this minute.
  if (row.kind === 'booked') {
    const c = await checkBookedText(row)
    if (c === 'rewritten') return { sent: false, note: 'Not sent: the booking changed, so the text was rewritten. Check it and press Send again.' }
    if (c === 'skipped') return { sent: false, note: 'Not sent, text skipped: that booking is cancelled or past.' }
    if (c === 'no_date') return { sent: false, note: 'Not sent: the text no longer says the booked day. Fix it and press Send again.' }
    if (c === 'unreadable') return { sent: false, note: 'Not sent yet: the booking could not be checked. It will try again.' }
  }

  const to = ready.live ? row.phone : (ready.testTo as string)
  const body = ready.live ? row.body : `[TEST for ${row.phone}] ${row.body}`
  const now = new Date().toISOString()
  const { data: claimed } = await supabaseAdmin.from('sms_outbox').update({
    status: 'sending', sending_at: now, sent_to: to, updated_at: now,
  }).eq('id', id).eq('status', 'queued').select('id')
  if (!claimed?.length) return { sent: false, note: 'Already sending.' }

  const token = await sendToken(id)
  try {
    const res = await fetch((process.env.ZAPIER_SMS_HOOK_URL ?? '').trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        outbox_id: id,
        phone: to,
        text: body,
        test: !ready.live,
        callback_url: `${origin}/api/sms/zapier`,
        token,
      }),
    })
    if (!res.ok) {
      // Zapier refused the hand-off, so MessageDesk never saw it.
      await supabaseAdmin.from('sms_outbox').update({ status: 'failed', error: `Zapier said ${res.status}`, updated_at: new Date().toISOString() }).eq('id', id).eq('status', 'sending')
      return { sent: false, note: `Zapier refused it (${res.status}). Not sent.` }
    }
    const done = new Date().toISOString()
    await supabaseAdmin.from('sms_outbox').update({ status: 'sent', sent_at: done, updated_at: done }).eq('id', id).eq('status', 'sending')
    await supabaseAdmin.from('sms_log').insert([{ phone: to, direction: 'outbound', body, customer_id: row.customer_id ?? null, outbox_id: id }])
  } catch (e) {
    // We can't tell whether Zapier got it. Never resend on a guess.
    await supabaseAdmin.from('sms_outbox').update({ status: 'check', error: `hand-off cut off: ${e instanceof Error ? e.message : String(e)}`, updated_at: new Date().toISOString() }).eq('id', id).eq('status', 'sending')
    return { sent: false, note: 'The hand-off to Zapier broke off. Check MessageDesk before sending again.' }
  }
  return { sent: true, note: ready.live ? 'Sent to MessageDesk.' : `Test mode: sent to ${to}, not the customer.` }
}

/** Cron: send what is queued (oldest first) and flag hand-offs Zapier never confirmed. */
export async function sendQueued(origin: string): Promise<{ sent: number; flagged: number; waiting: number; note?: string }> {
  const cutoff = new Date(Date.now() - CALLBACK_WAIT_MIN * 60_000).toISOString()
  const { data: stale } = await supabaseAdmin.from('sms_outbox').update({
    status: 'check', error: 'hand-off to Zapier never finished', updated_at: new Date().toISOString(),
  }).eq('status', 'sending').lt('sending_at', cutoff).select('id')
  const flagged = stale?.length ?? 0

  const { data: queued } = await supabaseAdmin.from('sms_outbox').select('id').eq('status', 'queued').order('approved_at', { ascending: true }).limit(25)
  let sent = 0
  let note: string | undefined
  for (const q of queued ?? []) {
    const r = await trySend(q.id, origin)
    if (r.sent) sent++
    else { note = r.note; if (!/skipped|Already|rewritten|no longer says|could not be checked/.test(r.note)) break }
  }
  return { sent, flagged, waiting: (queued?.length ?? 0) - sent, note }
}
