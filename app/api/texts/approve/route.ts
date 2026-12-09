import { NextRequest, NextResponse } from 'next/server'
import { isStaff } from '@/lib/sms/staff'
import { approveText } from '@/lib/sms/send'
import { callbackOrigin } from '@/lib/sms/config'

/** { id, approver }: the desk's Send. Sends now inside 8 AM to 7 PM, otherwise queues for the morning. */
export async function POST(req: NextRequest) {
  if (!(await isStaff(req))) return NextResponse.json({ error: 'staff_sign_in_required' }, { status: 401 })
  const b = await req.json().catch(() => ({})) as { id?: string; approver?: string }
  const approver = (b.approver ?? '').trim()
  if (!b.id) return NextResponse.json({ error: 'id required' }, { status: 400 })
  if (!approver) return NextResponse.json({ error: 'Enter your name first.' }, { status: 400 })
  const r = await approveText(b.id, approver, callbackOrigin())
  return NextResponse.json(r, { status: r.ok ? 200 : 409 })
}
