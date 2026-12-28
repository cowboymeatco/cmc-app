// USDA federal holidays: no inspector, so no kill. Plain calendar math on
// YYYY-MM-DD strings, safe in the browser and on the server.
import { dayOfWeekISO } from './dates'

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`

/** The nth `dow` (0=Sun) of a month. */
function nth(y: number, m: number, n: number, dow: number): string {
  const first = dayOfWeekISO(iso(y, m, 1))
  return iso(y, m, 1 + ((dow - first + 7) % 7) + (n - 1) * 7)
}
function lastMonday(y: number, m: number): string {
  const fifth = nth(y, m, 5, 1)
  return Number(fifth.slice(8)) <= 31 ? fifth : nth(y, m, 4, 1)   // only asked for May (31 days)
}

function buildHolidays(y: number): Record<string, string> {
  return {
    [iso(y, 1, 1)]:         "New Year's Day",
    [nth(y, 1, 3, 1)]:      'MLK Jr. Day',
    [nth(y, 2, 3, 1)]:      "Presidents' Day",
    [lastMonday(y, 5)]:     'Memorial Day',
    [iso(y, 6, 19)]:        'Juneteenth',
    [iso(y, 7, 4)]:         'Independence Day',
    [nth(y, 9, 1, 1)]:      'Labor Day',
    [nth(y, 10, 2, 1)]:     'Indigenous Peoples Day',
    [iso(y, 11, 11)]:       'Veterans Day',
    [nth(y, 11, 4, 4)]:     'Thanksgiving',
    [iso(y, 12, 25)]:       'Christmas Day',
  }
}

/** YYYY-MM-DD -> holiday name, 2024 through 2035. */
export const HOLIDAYS: Record<string, string> = Object.assign(
  {}, ...Array.from({ length: 12 }, (_, i) => buildHolidays(2024 + i)),
)
