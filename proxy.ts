import { NextRequest, NextResponse } from 'next/server'
import { STAFF_COOKIE, staffGateMode, verifyStaffToken } from '@/lib/staffGate'

// The staff gate: every page and API route on app.cowboymeats.com needs the
// staff sign-in, except the ones listed below. See lib/staffGate.ts for how the
// sign-in works and what STAFF_GATE_MODE does (default "log": nothing is
// blocked yet, would-be blocks are logged so we can find every outside caller
// first).
//
// (Next 16 renamed middleware.ts to proxy.ts; it runs on the Node runtime.)

// Paths that never need the staff sign-in. Each one either is public on
// purpose or already has its own lock. Keep the reason next to the entry.
const OPEN_PREFIXES: string[] = [
  '/staff-login',        // the sign-in page itself
  '/api/staff/',         // sign in / sign out
  '/book',               // public booking page (customers book a kill date)
  '/api/portal/',        // portal.cowboymeats.com server calls; PORTAL_API_SECRET, fails closed
  '/api/cron/',          // Vercel cron; CRON_SECRET, fails closed
  '/exec',               // own passphrase gate (lib/execGate.ts)
  '/api/exec/',          // requireExec on every data route; /api/exec/labor is also a cron
  '/inspector',          // USDA inspector page; own visit cookie + allowed networks
  '/api/inspector/',
  '/timekeeping',        // time clock on the wall tablet and phones; data routes are below
  '/api/timeclock/',     // kiosk token (requireKiosk) / PIN
  '/handbook',           // employee handbook; own HR session
  '/api/handbook/',      // HR session header, manage routes use requireExec
  '/api/scale-callup/device', // Pico wedge on the scale; Bearer device token
  '/api/sms/',           // Zapier reporting sends / STOP replies; per-text HMAC or x-cmc-secret, fails closed
]

// Always need the staff sign-in, whatever STAFF_GATE_MODE says: the texts desk
// sends messages to customers in the shop's name.
const ALWAYS_STAFF_PREFIXES: string[] = ['/texts', '/api/texts/']


// Public only for one method: the booking page reads open days and creates a
// booking. Reading or changing bookings stays staff only.
const OPEN_METHOD_PATHS: { method: string; path: string }[] = [
  { method: 'GET', path: '/api/availability' },
  { method: 'POST', path: '/api/appointments' },
  // The "Buy a share" form on cowboymeats.com. Adds a name to the share list
  // and reads nothing back; only answers cowboymeats.com (see the route).
  { method: 'POST', path: '/api/shares/signup' },
  { method: 'OPTIONS', path: '/api/shares/signup' },
]

function isOpen(req: NextRequest): boolean {
  const p = req.nextUrl.pathname
  if (p === '/favicon.ico' || p === '/icon.svg') return true
  // '/api/cron/' covers everything under it; '/book' covers /book and /book/...
  // but not /bookings.
  const hit = (prefix: string) => prefix.endsWith('/')
    ? p.startsWith(prefix)
    : p === prefix || p.startsWith(prefix + '/')
  if (OPEN_PREFIXES.some(hit)) return true
  return OPEN_METHOD_PATHS.some(o => o.method === req.method && p === o.path)
}

function alwaysStaff(p: string): boolean {
  return ALWAYS_STAFF_PREFIXES.some(prefix => prefix.endsWith('/')
    ? p.startsWith(prefix) || p === prefix.slice(0, -1)
    : p === prefix || p.startsWith(prefix + '/'))
}

export async function proxy(req: NextRequest) {
  const mode = alwaysStaff(req.nextUrl.pathname) ? 'enforce' : staffGateMode()
  if (mode === 'off' || isOpen(req)) return NextResponse.next()
  if (await verifyStaffToken(req.cookies.get(STAFF_COOKIE)?.value)) return NextResponse.next()

  const path = req.nextUrl.pathname
  const isApi = path.startsWith('/api/')

  if (mode === 'log') {
    // One line per would-be block. Path and user agent only: no query string
    // (it can carry names), no cookies, no IP.
    const ua = (req.headers.get('user-agent') ?? '').slice(0, 80)
    console.log(`[staff-gate] would block ${req.method} ${path} ua="${ua}"`)
    return NextResponse.next()
  }

  if (isApi) {
    return NextResponse.json(
      { error: 'staff_sign_in_required', message: 'Sign in with the shop passcode at /staff-login.' },
      { status: 401 },
    )
  }
  const login = new URL('/staff-login', req.url)
  login.searchParams.set('next', path + req.nextUrl.search)
  return NextResponse.redirect(login)
}

export const config = {
  // Everything except Next's own assets and files served from /public.
  matcher: ['/((?!_next/static|_next/image|.*\\.(?:png|jpg|jpeg|svg|ico|webp|gif|txt|xml|webmanifest)$).*)'],
}
