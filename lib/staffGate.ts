// Staff sign-in for app.cowboymeats.com.
//
// Until now the custom domain had no sign-in at all: Vercel's login covers the
// preview addresses only, and apart from /exec and the inspector page every
// page and API route answered anyone on the internet. This is the one door in
// front of all of it (see proxy.ts).
//
// How it works:
//   - One shop passcode, known to the crew. Its SHA-256 lives in exec_config
//     under 'staff_pass_sha256' (service role only), next to the /exec
//     passphrase hash. Changing it there signs nobody out; rotating
//     STAFF_GATE_SECRET signs everybody out.
//   - A correct passcode sets an httpOnly cookie that carries its own expiry
//     and an HMAC-SHA256 signature made with STAFF_GATE_SECRET. The proxy
//     checks the signature without a database call, so every request does not
//     cost a Supabase round trip.
//   - STAFF_GATE_MODE decides what happens to a request without a valid cookie:
//       off      nothing (the gate is not there)
//       log      let it through, but log "[staff-gate] would block ..." so we
//                can see who and what would break before it does   (default)
//       enforce  pages redirect to /staff-login, API routes answer 401
//
// The exempt list (public pages, devices, crons, the portal's server calls)
// lives in proxy.ts beside the matcher, where it is easy to read in one place.

export const STAFF_COOKIE = 'staff_session'
export const STAFF_SESSION_DAYS = 90 // floor tablets should not need the passcode every week

export type StaffGateMode = 'off' | 'log' | 'enforce'

export function staffGateMode(): StaffGateMode {
  const m = (process.env.STAFF_GATE_MODE ?? 'log').trim().toLowerCase()
  return m === 'off' || m === 'enforce' ? m : 'log'
}

const enc = new TextEncoder()

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function hmacKey(): Promise<CryptoKey | null> {
  const secret = process.env.STAFF_GATE_SECRET
  if (!secret || secret.length < 32) return null
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function sign(payload: string): Promise<string | null> {
  const key = await hmacKey()
  if (!key) return null
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload))))
}

/** Cookie value `v1.<expiresEpochSeconds>.<signature>`, or null when STAFF_GATE_SECRET is not set. */
export async function mintStaffToken(now = Date.now()): Promise<{ value: string; maxAge: number } | null> {
  const maxAge = STAFF_SESSION_DAYS * 86_400
  const exp = Math.floor(now / 1000) + maxAge
  const payload = `v1.${exp}`
  const sig = await sign(payload)
  return sig ? { value: `${payload}.${sig}`, maxAge } : null
}

/** True when the cookie value is ours, unexpired and correctly signed. */
export async function verifyStaffToken(value: string | undefined | null, now = Date.now()): Promise<boolean> {
  if (!value) return false
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return false
  const exp = Number(parts[1])
  if (!Number.isFinite(exp) || exp * 1000 < now) return false
  const expected = await sign(`${parts[0]}.${parts[1]}`)
  if (!expected || expected.length !== parts[2].length) return false
  // Constant-time compare.
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ parts[2].charCodeAt(i)
  return diff === 0
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text))
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('')
}
