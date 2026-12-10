export const runtime = 'edge'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const box_id = searchParams.get('box_id')

  // Whole session at once, for the scanner's still-to-pack list — it has to
  // count what went into boxes that were closed hours ago, not just the one
  // open on the bench.
  const customer_name = searchParams.get('customer_name')
  const date          = searchParams.get('date')
  if (!box_id && customer_name && date) {
    const boxes = await supabaseAdmin
      .from('boxes')
      .select('id, box_number')
      .eq('customer_name', customer_name)
      .eq('pack_date', date)
    const ids = (boxes.data ?? []).map(b => b.id)
    if (!ids.length) return NextResponse.json([])
    const { data, error } = await supabaseAdmin
      .from('box_scans')
      .select('*')
      .in('box_id', ids)
      .order('created_at', { ascending: true })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json(data)
  }

  if (!box_id) return NextResponse.json({ error: 'box_id required' }, { status: 400 })

  const { data, error } = await supabaseAdmin
    .from('box_scans')
    .select('*')
    .eq('box_id', box_id)
    .order('created_at', { ascending: true })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(data)
}

export async function POST(req: NextRequest) {
  const body = await req.json()
  const { data, error } = await supabaseAdmin
    .from('box_scans')
    .insert([{
      box_id:     body.box_id,
      plu_number: body.plu_number ?? '',
      item_name:  body.item_name ?? '',
      weight_lbs: body.weight_lbs ?? null,
      quantity:   body.quantity ?? 1,
      // Kept so a weight that looks wrong can be traced back to what the scale
      // actually printed. Null for hand-keyed weights.
      barcode:    body.barcode ?? null,
    }])
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // The same package scanned into an order a second time. Ronnie Hofer's
  // brotwurst went in on Nov 23 and again in a new session on Dec 8, and the
  // order read 41 lb packed against 20 ordered (Charlie, 2026-12-08). A scale
  // barcode is PLU + weight, so two fixed-weight packages in one session can
  // share one honestly; only a match in an EARLIER session of the same order is
  // called out. The scan is saved either way — the packer decides.
  let duplicate_of: { box_number: number; pack_date: string } | null = null
  if (body.barcode) {
    try {
      const { data: box } = await supabaseAdmin
        .from('boxes').select('order_id, pack_date').eq('id', body.box_id).single()
      if (box?.order_id) {
        const { data: others } = await supabaseAdmin
          .from('boxes').select('id, box_number, pack_date')
          .eq('order_id', box.order_id).neq('pack_date', box.pack_date)
        const ids = (others ?? []).map(b => b.id)
        if (ids.length) {
          const { data: hit } = await supabaseAdmin
            .from('box_scans').select('box_id').eq('barcode', body.barcode).in('box_id', ids).limit(1)
          const b = hit?.[0] ? (others ?? []).find(o => o.id === hit[0].box_id) : null
          if (b) duplicate_of = { box_number: b.box_number, pack_date: b.pack_date }
        }
      }
    } catch { /* a missed warning is not worth failing a saved scan over */ }
  }
  return NextResponse.json(duplicate_of ? { ...data, duplicate_of } : data)
}

export async function DELETE(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const id = searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
  const { error } = await supabaseAdmin.from('box_scans').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
