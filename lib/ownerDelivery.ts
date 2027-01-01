// Livestock owner and pickup / delivery on a cutting card (Charlie, 2026-11-24;
// scoped 2026-11-29). The public form, the producer portal and the office's
// Edit button all write these through the shared wizard in cmc-platform
// (packages/cutting-wizard/src/ownerDelivery.ts) — keep the shapes in step.
//
// data.livestockOwner = { kind: 'self' | 'other' | 'cmc', name, producerId,
//   appointmentId, carcassId } | null
//   A data field for pairing a card with its animal. The three ids are null
//   until the animal picker exists; that picker will fill them and link the
//   card through the existing appointment share and carcass assignment.
//
// data.delivery = [{ share: 'A' | null, name, choice, address }] | null
//   One entry per share (one on an unsplit card). Billed per customer by the
//   billing detector: baker → price book delivery_baker, home → delivery_home,
//   quote → no price, listed for the office to price.

import { nameKey } from '@/lib/nameKey'

export type OwnerKind = 'self' | 'other' | 'cmc'
export type DeliveryChoice = 'pickup' | 'baker' | 'home' | 'quote'

export interface LivestockOwner {
  kind: OwnerKind
  name: string | null
  producerId: string | null
  appointmentId: string | null
  carcassId: string | null
}

export interface DeliveryEntry {
  share: string | null
  name: string | null
  choice: DeliveryChoice
  address: string | null
}

export const CMC_OWNER_NAME = 'Cowboy Meat Co.'

/** Price book key that bills a choice, or null when nothing bills automatically. */
export const DELIVERY_PRICE_KEY: Record<DeliveryChoice, string | null> = {
  pickup: null, baker: 'delivery_baker', home: 'delivery_home', quote: null,
}

const CHOICES: DeliveryChoice[] = ['pickup', 'baker', 'home', 'quote']

/** A card's data blob, read loosely: it was written by the wizard, not typed here. */
const field = (data: unknown, key: string): unknown =>
  data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined

export function ownerOf(data: unknown): LivestockOwner | null {
  const o = field(data, 'livestockOwner') as LivestockOwner | null | undefined
  if (!o || !['self', 'other', 'cmc'].includes(o.kind)) return null
  return o
}

/** "Lazy K Ranch", "Provided by CMC", "Customer" — '' when the card never said. */
export function ownerText(data: unknown): string {
  const o = ownerOf(data)
  if (!o) return ''
  if (o.kind === 'self') return 'Customer (their own animal)'
  if (o.kind === 'cmc') return 'Provided by CMC'
  return (o.name ?? '').trim()
}

/** The name to match against a check-in's producer, '' when there isn't one. */
export function ownerMatchName(data: unknown): string {
  const o = ownerOf(data)
  if (!o) return ''
  if (o.kind === 'cmc') return CMC_OWNER_NAME
  if (o.kind === 'other') return (o.name ?? '').trim()
  return ''
}

/** Does a check-in's producer read as this card's owner? */
export function ownerMatches(data: unknown, producer: string | null | undefined): boolean {
  const o = ownerOf(data)
  const p = nameKey(producer ?? '')
  if (!o || !p) return false
  if (o.kind === 'cmc') return /\bcmc\b|cowboy\s*meat/i.test(producer ?? '')
  if (o.kind !== 'other') return false
  const n = nameKey(o.name ?? '')
  return !!n && (p === n || p.includes(n) || n.includes(p))
}

export function deliveryOf(data: unknown): DeliveryEntry[] {
  const list = field(data, 'delivery')
  return Array.isArray(list) ? (list as DeliveryEntry[]).filter(e => CHOICES.includes(e?.choice)) : []
}

export function deliveryLabel(choice: DeliveryChoice): string {
  switch (choice) {
    case 'pickup': return 'Pickup at CMC'
    case 'baker':  return 'Deliver to Baker Storage'
    case 'home':   return 'Home delivery'
    case 'quote':  return 'Home delivery — over 300 mi, needs a quote'
  }
}

/** One line for the card: "Deliver to Baker Storage" or "A: Pickup at CMC · B: Home delivery (12 Main St…)". */
export function deliveryText(data: unknown): string {
  const list = deliveryOf(data)
  if (!list.length) return ''
  const one = (e: DeliveryEntry) => `${deliveryLabel(e.choice)}${e.address ? ` (${e.address})` : ''}`
  if (list.length === 1 && !list[0].share) return one(list[0])
  if (list.every(e => e.choice === list[0].choice && !e.address)) return `${one(list[0])} — every share`
  return list.map(e => `${e.share ?? ''}${e.name ? ` ${e.name}` : ''}: ${one(e)}`).join(' · ')
}

/**
 * The delivery answer for one customer's order off this card. On a split card
 * the share is found by the share holder's name; when the shares all agree the
 * name doesn't matter. undefined = the card has no answer; 'ambiguous' = a
 * split card whose shares differ and none is named like this customer.
 */
export function deliveryForCustomer(
  data: unknown, customerName: string,
): DeliveryEntry | undefined | 'ambiguous' {
  const list = deliveryOf(data)
  if (!list.length) return undefined
  if (list.length === 1) return list[0]
  const k = nameKey(customerName)
  const named = list.find(e => e.name && nameKey(e.name) === k)
  if (named) return named
  const same = list.every(e => e.choice === list[0].choice)
  return same ? list[0] : 'ambiguous'
}

/**
 * Does this order leave on a truck? Each name is tried in turn — the share
 * written on the box, then the customer. A split card whose shares differ and
 * that names none of them is no answer, so no T.
 */
export function orderShips(data: unknown, names: (string | null | undefined)[]): boolean {
  for (const n of names) {
    const e = deliveryForCustomer(data, n ?? '')
    if (e && e !== 'ambiguous') return e.choice !== 'pickup'
  }
  return false
}

/**
 * The printed card's transport mark (Charlie, 2026-11-29): the cutters and
 * packagers only need to know which side of the freezer an order goes to, so
 * the card prints a big "T" for anything that leaves on a truck (Baker, home,
 * quoted) and nothing for pickup — no address. On a split card where only some
 * shares go out, it names those shares. null = nothing on this card ships.
 */
export function transportMark(data: unknown): { shares: string[] } | null {
  const list = deliveryOf(data)
  const out = list.filter(e => e.choice !== 'pickup')
  if (!out.length) return null
  if (out.length === list.length) return { shares: [] }
  return { shares: out.map(e => e.share ?? '').filter(Boolean) }
}
