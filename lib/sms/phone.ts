// Phone numbers for customer texts: normalizing, and finding one for a name.
//
// Charlie (Dec 8, 2026): "We need to harvest numbers anywhere we possibly can."
// So the lookup walks every place the app holds a number, in the order the plan
// gives (/mnt/project-files/customer-texts/plan.md, section 2), and tells the
// desk where each one came from. When two sources disagree the draft shows the
// choices and the desk picks; when none has one, the desk types it in and it's
// saved for next time (see rememberPhone).

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { normName } from '@/lib/cutCardLookup'

/** +1XXXXXXXXXX for a US number written any way, or null. */
export function normPhone(raw: unknown): string | null {
  if (raw == null) return null
  const d = String(raw).replace(/\D/g, '')
  if (d.length === 10 && /^[2-9]/.test(d)) return '+1' + d
  if (d.length === 11 && d.startsWith('1') && /^[2-9]/.test(d.slice(1))) return '+' + d
  return null
}

/** (406) 346-7660 for display. */
export function prettyPhone(p: string | null | undefined): string {
  const d = (p ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p ?? '')
}

/** QuickBooks keeps names upper case with single spaces (qbo_customers.norm_name). */
const qboNorm = (n: string) => normName(n).toUpperCase()

export interface PhoneHit { phone: string; source: string }
export interface PhoneResult { phone: string | null; source: string | null; choices: PhoneHit[] }

export interface PhoneHints {
  /** Cut card(s) for this order: cutting_instructions ids. */
  cuttingInstructionIds?: string[]
  /** Harvest bookings the order came from: harvest_appointments ids. */
  appointmentIds?: string[]
  /** customers.id / QuickBooks customer id when known. */
  customerId?: string | null
  qboCustomerId?: string | null
  /** A number written on the source record itself (retail order, producer contact). */
  direct?: { phone: unknown; source: string }[]
}

/**
 * Every number we hold for this person, first source first. Order:
 * the record itself → cut card → booking slot → customers → QuickBooks →
 * retail orders → phone book → front-desk call log.
 */
export async function findPhone(name: string, hints: PhoneHints = {}): Promise<PhoneResult> {
  const hits: PhoneHit[] = []
  const add = (raw: unknown, source: string) => {
    const p = normPhone(raw)
    if (p && !hits.some(h => h.phone === p)) hits.push({ phone: p, source })
  }
  const target = normName(name)

  for (const d of hints.direct ?? []) add(d.phone, d.source)

  // Cut card: data.customerPhone, the number the customer wrote on their order.
  if (hints.cuttingInstructionIds?.length) {
    const { data } = await supabaseAdmin
      .from('cutting_instructions').select('data').in('id', hints.cuttingInstructionIds)
    for (const r of data ?? []) add((r.data as Record<string, unknown> | null)?.customerPhone, 'cut card')
  }

  // Booking slot: harvest_appointments.customers[] entries whose name matches,
  // when the contact they left is a phone number. Then the producer contact
  // only if the slot is the producer's own (no name on the slot).
  if (hints.appointmentIds?.length) {
    const { data } = await supabaseAdmin
      .from('harvest_appointments').select('customers').in('id', hints.appointmentIds)
    for (const r of data ?? []) {
      for (const c of (Array.isArray(r.customers) ? r.customers : []) as Record<string, unknown>[]) {
        if (target && normName(String(c.customer_name ?? '')) === target) add(c.contact_value, 'booking')
      }
    }
  }

  if (hints.customerId) {
    const { data } = await supabaseAdmin.from('customers').select('phone').eq('id', hints.customerId).maybeSingle()
    add(data?.phone, 'customer')
  }
  if (target) {
    const { data } = await supabaseAdmin.from('customers').select('name, phone').ilike('name', target).not('phone', 'is', null).limit(5)
    for (const r of data ?? []) if (normName(r.name ?? '') === target) add(r.phone, 'customer')
  }

  if (hints.qboCustomerId) {
    const { data } = await supabaseAdmin.from('qbo_customers').select('phone').eq('qbo_id', hints.qboCustomerId).maybeSingle()
    add(data?.phone, 'quickbooks')
  }
  if (target) {
    const { data } = await supabaseAdmin.from('qbo_customers').select('phone').eq('norm_name', qboNorm(name)).eq('active', true).limit(3)
    for (const r of data ?? []) add(r.phone, 'quickbooks')
  }

  if (target) {
    const { data } = await supabaseAdmin
      .from('retail_orders').select('customer_name, customer_phone').ilike('customer_name', target)
      .not('customer_phone', 'is', null).order('created_at', { ascending: false }).limit(5)
    for (const r of data ?? []) if (normName(r.customer_name ?? '') === target) add(r.customer_phone, 'retail order')
  }

  if (target) {
    const { data } = await supabaseAdmin
      .from('phone_book').select('phone, source').eq('norm_name', target).order('seen_at', { ascending: false }).limit(5)
    for (const r of data ?? []) add(r.phone, `phone book (${r.source})`)
  }

  if (target) {
    const { data } = await supabaseAdmin
      .from('call_log').select('caller_name, caller_phone').ilike('caller_name', target)
      .not('caller_phone', 'is', null).order('called_at', { ascending: false }).limit(5)
    for (const r of data ?? []) if (normName(r.caller_name ?? '') === target) add(r.caller_phone, 'call log')
  }

  if (!hits.length) return { phone: null, source: null, choices: [] }
  // One number, or every source agrees: use it. Otherwise the first source
  // wins the default and the desk sees the others to pick from.
  return { phone: hits[0].phone, source: hits[0].source, choices: hits.length > 1 ? hits : [] }
}

/**
 * The desk typed or picked a number: keep it so the next draft for this name
 * finds it. Saves to the phone book always, and to customers.phone when the
 * customer row is known and has none.
 */
export async function rememberPhone(name: string, phone: string, source: string, customerId?: string | null) {
  const target = normName(name)
  if (!target) return
  await supabaseAdmin.from('phone_book').upsert(
    [{ name: name.trim(), norm_name: target, phone, source, seen_at: new Date().toISOString() }],
    { onConflict: 'norm_name,phone' },
  )
  if (customerId) {
    await supabaseAdmin.from('customers').update({ phone }).eq('id', customerId).is('phone', null)
  }
}

export async function isOptedOut(phone: string): Promise<boolean> {
  const { data } = await supabaseAdmin.from('sms_opt_outs').select('phone').eq('phone', phone).maybeSingle()
  return !!data
}
