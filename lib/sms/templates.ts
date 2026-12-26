// Wording for customer status texts. Defaults only: the desk can edit any draft
// before it goes.
//
// Charlie's rules for anything customers read: "thank you", never "thanks";
// point them to cowboymeats.com; texting the shop number stays an option.
// Hours as on the website (PR #18, Dec 6): Mon to Fri 9 to 5, Sat 10 to 2.
// MessageDesk caps a message at 1,200 characters; these run about 250.

import { dateLabel } from '@/lib/dates'

export const STOP_LINE = 'Reply STOP to opt out.'
const HOURS = 'Pickup hours are Mon to Fri 9 to 5 and Sat 10 to 2 at 1109 Front St, Forsyth.'

/** "Travis Buck 204#" → "Travis". Business names stay whole-ish: first word. */
export function firstName(name: string | null | undefined): string {
  const clean = (name ?? '')
    .replace(/\s*[·\-]?\s*\d{2,4}(\.\d+)?\s*(#|lbs?)?\s*$/i, '')
    .replace(/[^A-Za-z' -]/g, ' ')
    .trim()
  const first = clean.split(/\s+/)[0] ?? ''
  if (!first) return ''
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
}

const hi = (name?: string | null) => {
  const f = firstName(name)
  return f ? `Hi ${f}, ` : 'Hi, '
}

const speciesWord = (s?: string | null) => {
  const v = (s ?? '').toLowerCase()
  if (v.includes('beef') || v.includes('cow') || v.includes('steer') || v.includes('heifer') || v.includes('bull')) return 'beef'
  if (v.includes('pork') || v.includes('hog') || v.includes('pig')) return 'pork'
  if (v.includes('lamb') || v.includes('sheep')) return 'lamb'
  if (v.includes('goat')) return 'goat'
  return ''
}

const boxes = (n: number) => `${n} box${n === 1 ? '' : 'es'}`

export function readyReleaseText(o: { name: string; species?: string | null; boxCount: number; invoiceDoc?: string | null }) {
  const what = speciesWord(o.species)
  const parts = [
    `Cowboy Meat Co: ${hi(o.name)}your ${what ? what + ' ' : ''}order is frozen and ready for pickup${o.boxCount ? ` (${boxes(o.boxCount)})` : ''}.`,
    HOURS,
    o.invoiceDoc ? `Invoice ${o.invoiceDoc} is ready to pay at pickup.` : '',
    'Questions? Visit cowboymeats.com or text us here.',
    STOP_LINE,
  ]
  return parts.filter(Boolean).join(' ')
}

export function pickedUpText(o: { name: string; boxCount: number }) {
  const f = firstName(o.name)
  return [
    `Thank you for picking up your order from Cowboy Meat Co today${f ? `, ${f}` : ''}.`,
    o.boxCount ? `${boxes(o.boxCount)} went out with you. If anything is missing, text us here.` : 'If anything is missing, text us here.',
    'Book your next animal at cowboymeats.com.',
    STOP_LINE,
  ].join(' ')
}

export function producerPickedUpText(o: { name: string; species?: string | null; tag?: string | null }) {
  const f = firstName(o.name)
  const what = speciesWord(o.species) || 'animal'
  return [
    `Thank you${f ? `, ${f}` : ''}. Every share of your ${what}${o.tag ? ` (tag ${o.tag})` : ''} has been picked up from Cowboy Meat Co.`,
    'Book your next one at cowboymeats.com or text us here.',
    STOP_LINE,
  ].join(' ')
}

export function paidText(o: { name: string; amount: number; doc?: string | null }) {
  const f = firstName(o.name)
  return [
    `Thank you${f ? `, ${f}` : ''}. Cowboy Meat Co received your payment of $${o.amount.toFixed(2)}${o.doc ? ` on invoice ${o.doc}` : ''}.`,
    STOP_LINE,
  ].join(' ')
}

/** The line a paid text adds when it rides on a same-day picked-up text. */
export function paidLine(o: { amount: number; doc?: string | null }) {
  return `We also received your payment of $${o.amount.toFixed(2)}${o.doc ? ` on invoice ${o.doc}` : ''}.`
}

/** "Feb 25", as every booked date text has to say it. */
export const bookedDay = (iso: string) => dateLabel(iso, { month: 'short', day: 'numeric' })

/** "You're booked: 2 beef, Thu, Feb 25." No name: the booking often carries a
 *  ranch or a last name first. */
export function bookedText(o: { harvest_date: string; species: string; head: number }) {
  const word = speciesWord(o.species)
  const plural = o.head === 1 ? '' : 's'
  const what = word === 'beef' ? 'beef' : `${word === 'pork' ? 'hog' : word || 'animal'}${plural}`
  const day = `${dateLabel(o.harvest_date, { weekday: 'short' })} ${bookedDay(o.harvest_date)}`
  return [
    `Cowboy Meat Co: You're booked: ${o.head} ${what}, ${day}.`,
    'Next time, just text this number for a date.',
    'Fill out your cut card at cowboymeats.com. Thank you.',
    STOP_LINE,
  ].join(' ')
}

export function retailReadyText(o: { name: string }) {
  return [
    `Cowboy Meat Co: ${hi(o.name)}your order is ready for pickup.`,
    HOURS,
    'Questions? Visit cowboymeats.com or text us here.',
    STOP_LINE,
  ].join(' ')
}

/** Put an extra sentence just before the STOP line. */
export function insertBeforeStop(body: string, line: string): string {
  const i = body.lastIndexOf(STOP_LINE)
  if (i < 0) return `${body} ${line}`
  return `${body.slice(0, i).trimEnd()} ${line} ${STOP_LINE}`
}
