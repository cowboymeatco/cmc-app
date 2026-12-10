// Enough to match a cut card to a booking (Charlie, 2026-12-10).
//
// Copy of packages/cutting-wizard/src/matchInfo.ts in cmc-platform (the two
// repos can't share code). A new card that isn't already on an appointment
// needs a 10-digit phone, who owns the animal, and a kill or drop-off date
// (none for an animal bought from CMC). Keep both copies saying the same thing.

export type MatchProblem = 'phone' | 'owner' | 'ownerName' | 'killDate'

const TEXT: Record<MatchProblem, string> = {
  phone: 'a phone number (10 digits)',
  owner: 'who owns the animal',
  ownerName: 'the owner’s name',
  killDate: 'the kill or drop-off date',
}

export function phoneOk(v: unknown): boolean {
  const d = String(v ?? '').replace(/\D/g, '')
  return d.length === 10 || (d.length === 11 && d.startsWith('1'))
}

export function killDateOk(v: unknown, today: Date = new Date()): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v ?? ''))
  if (!m) return false
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return false
  return +m[1] >= 2020 && +m[1] <= today.getFullYear() + 2
}

export function matchInfoProblems(
  data: Record<string, unknown> | null | undefined,
  opts: { onAppointment?: boolean; today?: Date } = {},
): MatchProblem[] {
  if (opts.onAppointment) return []
  const d = (data ?? {}) as Record<string, any>
  const out: MatchProblem[] = []
  if (!phoneOk(d.customerPhone)) out.push('phone')
  const owner = d.livestockOwner
  const kind = owner && typeof owner === 'object' ? owner.kind : null
  if (kind !== 'self' && kind !== 'other' && kind !== 'cmc') out.push('owner')
  else if (kind === 'other' && !String(owner.name ?? '').trim()) out.push('ownerName')
  if (kind !== 'cmc' && !killDateOk(d.killDate, opts.today)) out.push('killDate')
  return out
}

export function matchInfoMessage(problems: MatchProblem[]): string {
  const parts = problems.map(p => TEXT[p])
  if (!parts.length) return ''
  const list = parts.length === 1 ? parts[0]
    : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `This card still needs ${list} so the desk can match it to a booking.`
}
