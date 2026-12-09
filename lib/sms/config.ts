// Settings for customer status texts, in one place.
//
// Env vars (Vercel, production):
//   SMS_DRAFTS_SINCE    ISO time. The cron drafts only for events after this.
//                       Unset = the cron drafts nothing (safe default), so the
//                       desk is not flooded with every old order on day one.
//   ZAPIER_SMS_HOOK_URL Zapier "Catch Raw Hook" URL of the send Zap. Unset =
//                       nothing can be sent.
//   SMS_HOOK_SECRET     32+ characters. Signs the per-text token Zapier hands
//                       back when it reports a send, and is the header the
//                       opt-out Zap sends. Unset = sends and callbacks refused.
//   SMS_TEST_TO         Charlie's cell. While SMS_LIVE is not "1", every
//                       approved text goes here instead of to the customer.
//   SMS_LIVE            "1" only once Charlie says go live.

import { isoDateTime } from '@/lib/dates'

/** Ready for release = invoiced and this long since the last box was packed (Charlie, Dec 8: "after 24 hours of freezing"). */
export const RELEASE_FREEZE_HOURS = 24

/** Texts go out 8 AM to 7 PM Mountain. Approvals outside that wait until morning. */
export const SEND_START_HOUR = 8
export const SEND_END_HOUR = 19

/** Most texts the app will send in one shop day. */
export const DAILY_CAP = 60

/** No answer from Zapier this long after a send → "check MessageDesk", never an automatic resend. */
export const CALLBACK_WAIT_MIN = 10

/** Never look further back than this for events, whatever SMS_DRAFTS_SINCE says. */
export const MAX_LOOKBACK_DAYS = 14

export function draftsSince(): string | null {
  const raw = (process.env.SMS_DRAFTS_SINCE ?? '').trim()
  if (!raw) return null
  const t = Date.parse(raw)
  if (!Number.isFinite(t)) return null
  const floor = Date.now() - MAX_LOOKBACK_DAYS * 86_400_000
  return new Date(Math.max(t, floor)).toISOString()
}

export function isLive(): boolean {
  return (process.env.SMS_LIVE ?? '').trim() === '1'
}

/** True between 8 AM and 7 PM on the shop clock. */
export function inSendHours(d: Date = new Date()): boolean {
  const h = Number(isoDateTime(d).slice(11, 13))
  return h >= SEND_START_HOUR && h < SEND_END_HOUR
}

/** Where Zapier reports back. Production unless SMS_CALLBACK_ORIGIN says otherwise (a preview test). */
export function callbackOrigin(): string {
  return ((process.env.SMS_CALLBACK_ORIGIN ?? '').trim() || 'https://app.cowboymeats.com').replace(/\/+$/, '')
}
