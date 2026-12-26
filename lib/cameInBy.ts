// How a booking reached us, and which texts ask for a kill date.
//
// Charlie, 2026-12-26: count for 30 days before building an AI that books by
// text. Today it is all phone calls. One tap on each new booking, one tap on
// each incoming text. Pure, no database.

export const CAME_IN_BY = [
  { key: 'phone',   label: 'Phone call' },
  { key: 'text',    label: 'Text' },
  { key: 'walk_in', label: 'Walk in' },
  { key: 'online',  label: 'Online' },
  { key: 'own',     label: 'Our own animals' },
] as const

export type CameInBy = typeof CAME_IN_BY[number]['key']

export function isCameInBy(v: unknown): v is CameInBy {
  return CAME_IN_BY.some(o => o.key === v)
}

const ANIMAL = /\b(beef|beeves|steers?|cows?|heifers?|calf|calves|bulls?|hogs?|pigs?|lambs?|sheep|goats?|animals?|head)\b/i
const BOOK   = /\b(butcher(ed|ing)?|slaughter(ed)?|harvest(ed)?|process(ed|ing)?|kill(ed)?|openings?|schedul(e|ed|ing)|book|appointment|get (it|him|her|them|one|some|in|a)|bring (in|it|him|her|them|you))\b/i
const DONE   = /\b(ready (for|to) pick|pick(ing|ed)?[ -]?up|invoice|paid|pay|cut (card|sheet)|hiring|(is|are) (my|our|the))\b/i

/** A guess that a text asks for a kill date, to put the likely ones on top.
 *  Only the desk's tap is ever counted. */
export function looksLikeDateAsk(body: string): boolean {
  return ANIMAL.test(body) && BOOK.test(body) && !DONE.test(body)
}
