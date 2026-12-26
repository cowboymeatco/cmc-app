/** (406) 346-7660 for display. No database, so pages can use it too. */
export function prettyPhone(p: string | null | undefined): string {
  const d = (p ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p ?? '')
}
