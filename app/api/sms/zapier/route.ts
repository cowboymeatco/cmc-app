import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { inboundSecretOk, verifySendToken } from '@/lib/sms/send'
import { normPhone } from '@/lib/sms/phone'

// Zapier → app. Outside the staff gate (proxy.ts OPEN_PREFIXES); each kind has
// its own lock and fails closed without SMS_HOOK_SECRET.
//
// { kind: 'sent', outbox_id, token, message_id?, ok?, error? }
//     Optional last step of the send Zap, after MessageDesk Reach "Send
//     Message to Contact": records MessageDesk's message id, or a failure.
//     token is the per-text HMAC the app handed Zapier.
// { kind: 'inbound', phone, body, message_id? }  + header x-cmc-secret: SMS_HOOK_SECRET
//     MessageDesk "Message Received", every text, no word filter (Charlie,
//     2026-12-26: count who asks for a kill date). One Zapier task per text.
//     Shows on /texts under Incoming; STOP and START words also work here.

const STOP_WORDS = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|revoke|optout|opt out)\s*[.!]*\s*$/i
const START_WORDS = /^\s*(start|unstop)\s*[.!]*\s*$/i

export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => ({})) as Record<string, unknown>
  const kind = String(b.kind ?? '')

  if (kind === 'sent') {
    const id = String(b.outbox_id ?? '')
    if (!id || !(await verifySendToken(id, String(b.token ?? '')))) return NextResponse.json({ error: 'bad token' }, { status: 401 })
    const failed = b.ok === false || b.ok === 'false' || !!b.error
    const msgId = b.message_id ? String(b.message_id).slice(0, 120) : null
    const now = new Date().toISOString()
    const { data: row } = await supabaseAdmin.from('sms_outbox')
      .update(failed
        ? { status: 'failed', error: `MessageDesk: ${String(b.error ?? 'reported a failure').slice(0, 280)}`, updated_at: now }
        : { status: 'sent', messagedesk_message_id: msgId, error: null, updated_at: now })
      .eq('id', id).in('status', ['sending', 'sent', 'check'])
      .select('id').maybeSingle()
    if (row && msgId && !failed) await supabaseAdmin.from('sms_log').update({ messagedesk_message_id: msgId }).eq('outbox_id', id)
    return NextResponse.json({ ok: true, updated: !!row })
  }

  if (kind === 'inbound') {
    if (!inboundSecretOk(req.headers.get('x-cmc-secret'))) return NextResponse.json({ error: 'bad secret' }, { status: 401 })
    const phone = normPhone(b.phone)
    const body = String(b.body ?? '').slice(0, 1600)
    const msgId = b.message_id ? String(b.message_id).slice(0, 120) : ''
    if (!phone) return NextResponse.json({ error: 'phone required' }, { status: 400 })
    if (STOP_WORDS.test(body)) {
      await supabaseAdmin.from('sms_opt_outs').upsert([{ phone, source: 'reply', body }], { onConflict: 'phone' })
      // Anything still waiting for this number is dropped.
      await supabaseAdmin.from('sms_outbox').update({ status: 'skipped', error: 'opted out (replied STOP)', updated_at: new Date().toISOString() })
        .eq('phone', phone).in('status', ['draft', 'queued'])
    } else if (START_WORDS.test(body)) {
      await supabaseAdmin.from('sms_opt_outs').delete().eq('phone', phone)
    }
    // Zapier may hand over the same text twice; keep it once.
    if (msgId) {
      const { data: seen } = await supabaseAdmin.from('sms_log').select('id').eq('direction', 'inbound').eq('messagedesk_message_id', msgId).limit(1)
      if (seen?.length) return NextResponse.json({ ok: true, duplicate: true })
    }
    const { error } = await supabaseAdmin.from('sms_log').insert([{ phone, direction: 'inbound', body, messagedesk_message_id: msgId }])
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'unknown kind' }, { status: 400 })
}
