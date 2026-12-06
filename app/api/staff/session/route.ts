import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { STAFF_COOKIE, mintStaffToken, sha256Hex, verifyStaffToken } from '@/lib/staffGate'

export const dynamic = 'force-dynamic'

// POST   /api/staff/session { passcode }  → sign this device in (cookie, 90 days)
// GET    /api/staff/session               → { signed_in }
// DELETE /api/staff/session               → sign this device out
//
// The passcode's SHA-256 is exec_config.staff_pass_sha256 (service role only).
// Fails closed: no hash or no STAFF_GATE_SECRET means nobody signs in.

export async function GET(req: NextRequest) {
  return NextResponse.json({ signed_in: await verifyStaffToken(req.cookies.get(STAFF_COOKIE)?.value) })
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const passcode = String(body.passcode ?? '').trim()
  if (!passcode) return NextResponse.json({ error: 'Enter the shop passcode.' }, { status: 400 })

  const { data, error } = await supabaseAdmin
    .from('exec_config').select('value').eq('key', 'staff_pass_sha256').maybeSingle()
  if (error) return NextResponse.json({ error: 'Sign-in is unavailable right now.' }, { status: 503 })
  if (!data?.value) {
    return NextResponse.json({ error: 'Staff sign-in is not set up yet (no passcode saved).' }, { status: 503 })
  }

  if ((await sha256Hex(passcode)) !== data.value) {
    // Slow down guessing. One shop passcode is shared, so this is the only brake.
    await new Promise(r => setTimeout(r, 1000))
    return NextResponse.json({ error: 'That passcode is not right.' }, { status: 401 })
  }

  const token = await mintStaffToken()
  if (!token) return NextResponse.json({ error: 'Staff sign-in is not set up yet (STAFF_GATE_SECRET missing).' }, { status: 503 })

  const res = NextResponse.json({ ok: true })
  res.cookies.set(STAFF_COOKIE, token.value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: token.maxAge,
  })
  return res
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true })
  res.cookies.set(STAFF_COOKIE, '', { path: '/', maxAge: 0 })
  return res
}
