import { supabaseAdmin } from '@/lib/supabaseAdmin'

// Moved here from app/api/appointments/route.ts (2026-12-07) so the Shares tab's
// assign route links a buyer the same way the schedule does. Server-only.

// Every customer name typed into an appointment used to live only inside this
// table's `customers` JSON column, so the `customers` table stayed empty and the
// schedule's name autocomplete had nothing to suggest. On save we now look each
// name up and, if it's new, create the customer record and link it back by id.
//
// This is a convenience layer: if anything here fails the appointment still
// saves, just unlinked. Never block an operator from booking an animal.
export type AppointmentSlot = { customer_name?: string; customer_id?: string | null; contact_value?: string; contact_preference?: string; [k: string]: unknown }
type ApptCustomer = AppointmentSlot

export async function linkCustomers(list: unknown): Promise<unknown> {
  if (!Array.isArray(list) || list.length === 0) return list ?? []

  const seen = new Map<string, string>() // lowercased name -> customer id, for dupes within one appointment
  const out: ApptCustomer[] = []

  for (const entry of list as ApptCustomer[]) {
    const c = { ...entry }
    const name = (c.customer_name ?? '').trim()

    // Already linked, or nothing to link on.
    if (c.customer_id || !name) { out.push(c); continue }

    try {
      const key = name.toLowerCase()
      if (seen.has(key)) { c.customer_id = seen.get(key)!; out.push(c); continue }

      // ilike with no wildcards is a case-insensitive exact match.
      const { data: found } = await supabaseAdmin
        .from('customers').select('id').ilike('name', name).limit(1)

      let id = found?.[0]?.id as string | undefined

      if (!id) {
        const contact = (c.contact_value ?? '').trim()
        const isEmail = contact.includes('@')
        const pref = c.contact_preference
        const { data: created } = await supabaseAdmin
          .from('customers')
          .insert([{
            name,
            ranch_name: '',
            phone: isEmail ? '' : contact,
            email: isEmail ? contact : '',
            // The form defaults contact_preference to Email even when the value
            // is a phone number, so trust the value's shape over the default.
            preferred_contact: isEmail ? 'Email'
              : (pref === 'Phone Call' || pref === 'Text Message') ? pref
              : 'Phone Call',
            notes: 'Auto-created from schedule',
          }])
          .select('id')
          .single()
        id = created?.id as string | undefined
      }

      if (id) { c.customer_id = id; seen.set(key, id) }
    } catch {
      // Leave this one unlinked and keep going.
    }

    out.push(c)
  }

  return out
}
