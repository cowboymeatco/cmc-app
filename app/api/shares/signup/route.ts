export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { isShareSpecies, portionAllowed } from '@/lib/shares'

export const dynamic = 'force-dynamic'

// POST /api/shares/signup — the "Buy a share" form on cowboymeats.com.
//
// Public on purpose (proxy.ts lets this one path and method through without
// the staff sign-in). It can only ADD a name to the share list: it reads
// nothing back, and share_requests itself stays locked to the public key. The
// form posts as an ordinary form (no preflight), and the answer is readable
// only by cowboymeats.com.
//
// Fields: name, phone, email, species (Beef|Hog|Lamb), portion
// (Whole|Half|Quarter), when ("asap" or YYYY-MM), notes, and a hidden
// "website" field that a person never fills in (bots do; we then say thank you
// and drop it).

const ALLOWED_ORIGINS = new Set([
  'https://cowboymeats.com',
  'https://www.cowboymeats.com',
])

function cors(req: NextRequest): Record<string, string> {
  const origin = req.headers.get('origin') ?? ''
  return ALLOWED_ORIGINS.has(origin)
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' }
    : { Vary: 'Origin' }
}

const reply = (req: NextRequest, body: Record<string, unknown>, status = 200) =>
  NextResponse.json(body, { status, headers: cors(req) })

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: cors(req) })
}

async function readBody(req: NextRequest): Promise<Record<string, string>> {
  const type = req.headers.get('content-type') ?? ''
  try {
    if (type.includes('application/json')) {
      const j = await req.json() as Record<string, unknown>
      return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, typeof v === 'string' ? v : '']))
    }
    const f = await req.formData()
    const out: Record<string, string> = {}
    f.forEach((v, k) => { if (typeof v === 'string') out[k] = v })
    return out
  } catch {
    return {}
  }
}

const text = (v: string | undefined, max: number) => (v ?? '').trim().slice(0, max)

export async function POST(req: NextRequest) {
  // Only our own website. A browser always sends Origin on a cross-site POST.
  const origin = req.headers.get('origin') ?? ''
  if (!ALLOWED_ORIGINS.has(origin)) return reply(req, { error: 'Not allowed' }, 403)

  const b = await readBody(req)
  if (text(b.website, 200)) return reply(req, { ok: true })   // honeypot

  const name = text(b.name, 120)
  const phone = text(b.phone, 40)
  const email = text(b.email, 200)
  const species = text(b.species, 10)
  const portion = text(b.portion, 10)
  const when = text(b.when, 10).toLowerCase()
  const notes = text(b.notes, 1000)

  if (!name) return reply(req, { error: 'Please enter your name.' }, 400)
  if (!phone && !email) return reply(req, { error: 'Please enter a phone number or email so we can reach you.' }, 400)
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply(req, { error: 'That email address does not look right.' }, 400)
  if (phone && (phone.replace(/\D/g, '').length < 7)) return reply(req, { error: 'That phone number looks too short.' }, 400)
  if (!isShareSpecies(species)) return reply(req, { error: 'Please pick beef, pork or lamb.' }, 400)
  if (!portionAllowed(species, portion)) return reply(req, { error: 'Please pick a size we offer for that animal.' }, 400)

  let wantedAfter: string | null = null
  if (when && when !== 'asap') {
    if (!/^\d{4}-\d{2}$/.test(when)) return reply(req, { error: 'Please pick when you want it.' }, 400)
    wantedAfter = `${when}-01`
  }

  // A flood guard, not a wall: if the form is being hammered, stop taking more
  // for a few minutes. Normal traffic is a handful a week.
  const since = new Date(Date.now() - 10 * 60_000).toISOString()
  const { count } = await supabaseAdmin.from('share_requests')
    .select('id', { count: 'exact', head: true })
    .eq('source', 'website').gte('created_at', since)
  if ((count ?? 0) >= 20) return reply(req, { error: 'We are getting a lot of sign-ups right now. Please try again shortly, or text us at 406-346-7660.' }, 429)

  // Same person sending the same request twice keeps one place in line.
  const contact = phone ? ['phone', phone] as const : ['email', email] as const
  const { data: dupe } = await supabaseAdmin.from('share_requests')
    .select('id').eq('status', 'waiting').eq('species', species).eq('portion', portion)
    .eq(contact[0], contact[1]).limit(1)
  if (dupe?.length) return reply(req, { ok: true })

  const { error } = await supabaseAdmin.from('share_requests').insert({
    name, phone, email, species, portion,
    wanted_after: wantedAfter,
    notes,
    source: 'website',
    taken_by: 'Website',
  })
  if (error) {
    console.error(`[shares/signup] insert failed: ${error.message}`)
    return reply(req, { error: 'Something went wrong on our end. Please text us at 406-346-7660.' }, 500)
  }
  return reply(req, { ok: true })
}
