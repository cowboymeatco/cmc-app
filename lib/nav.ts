// The app's left-hand menu: every screen people open from a desk or tablet,
// grouped by what it is for. This list is the one place to add, move or rename
// a screen in the menu (Charlie, Dec 8 2026: "grouping some similar entities
// like everything that is customer related ... or compliance based").
//
// execOnly: shown only on a device signed in to /exec. The shop passcode is
// shared, so until per-person sign-in exists the app cannot tell floor staff
// from office staff; Exec sign-in is the one thing that says "this is Charlie".
// Hiding a link does NOT lock the page: anyone with the address can still open
// it. The lock comes with per-person PIN sign-in (security/phase1-pin-signin.md).

export type NavBadgeKey =
  | 'schedule' | 'cutInstr' | 'receiving' | 'harvest' | 'orders' | 'processing'
  | 'valueAdd' | 'delivery' | 'cleaning' | 'kanban' | 'demand' | 'texts'

export interface NavItem {
  href: string
  label: string
  icon: string
  badge?: NavBadgeKey
  /** Red "new since you last looked" bubble (cutting instructions only). */
  newBadge?: boolean
  execOnly?: boolean
}

export interface NavGroup {
  id: string
  label: string
  items: NavItem[]
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'customers', label: 'Customers',
    items: [
      { href: '/customers',            label: 'Customers',            icon: '👥' },
      { href: '/calls',                label: 'Call Log',             icon: '📞' },
      { href: '/texts',                label: 'Customer Texts',       icon: '💬', badge: 'texts' },
      { href: '/portal-users',         label: 'Portal Users',         icon: '🔑' },
      { href: '/orders',               label: 'Retail Orders',        icon: '🛒', badge: 'orders' },
      { href: '/cutting-instructions', label: 'Cutting Instructions', icon: '📋', badge: 'cutInstr', newBadge: true },
      { href: '/invoices',             label: 'Invoices',             icon: '🧾' },
      { href: '/billing',              label: 'Billing',              icon: '💵' },
    ],
  },
  {
    id: 'production', label: 'Production',
    items: [
      { href: '/schedule',     label: 'Schedule',            icon: '📅', badge: 'schedule' },
      { href: '/calendar',     label: 'Master Calendar',     icon: '🗓️' },
      { href: '/receiving',    label: 'Receiving',           icon: '📦', badge: 'receiving' },
      { href: '/harvest',      label: 'Harvest',             icon: '🐄', badge: 'harvest' },
      { href: '/processing',   label: 'Processing',          icon: '🔪', badge: 'processing' },
      { href: '/scanner',      label: 'Processing Scanner',  icon: '📟' },
      // The editable planner. The crew's read-only view stays at /cut-schedule.
      { href: '/cut-schedule/desk', label: 'Cut Schedule',   icon: '📝' },
      { href: '/value-add',    label: 'Value Add',           icon: '🔥', badge: 'valueAdd' },
      { href: '/cooks',        label: 'Cook Tagging',        icon: '🌡️' },
      { href: '/delivery',     label: 'Load Out & Delivery', icon: '🚚', badge: 'delivery' },
      { href: '/pipeline',     label: 'In the Building',     icon: '🏷️' },
      { href: '/kanban',       label: 'Supplies',            icon: '🗂️', badge: 'kanban' },
    ],
  },
  {
    id: 'inventory', label: 'Inventory and sales',
    items: [
      { href: '/inventory',       label: 'Inventory Count',  icon: '🧊' },
      { href: '/demand',          label: 'Demand',           icon: '📈', badge: 'demand' },
      { href: '/price-book',      label: 'Price List',       icon: '💲' },
      { href: '/plu-book',        label: 'PLU Barcode Book', icon: '🔢' },
      { href: '/plu-links',       label: 'Cut to PLU Links', icon: '🔗' },
      { href: '/producer-labels', label: 'Producer Labels',  icon: '🏷️' },
    ],
  },
  {
    id: 'compliance', label: 'Compliance',
    items: [
      { href: '/haccp',       label: 'HACCP',                 icon: '✅' },
      { href: '/cleaning',    label: 'Cleaning & Sanitation', icon: '🧽', badge: 'cleaning' },
      { href: '/scale-check', label: 'Scale Check',           icon: '⚖️' },
      { href: '/waste',       label: 'Waste Hauling',         icon: '🚛' },
      { href: '/inspector',   label: 'Inspector Portal',      icon: '🏛️' },
    ],
  },
  {
    id: 'people', label: 'People',
    items: [
      { href: '/timekeeping',     label: 'Time Clock',       icon: '⏱️' },
      { href: '/handbook',        label: 'Handbook',         icon: '📘' },
      { href: '/handbook/manage', label: 'Handbook & Roles', icon: '✏️', execOnly: true },
      { href: '/feedback',        label: 'Crew Feedback',    icon: '🗣️', execOnly: true },
    ],
  },
  {
    id: 'business', label: 'Business',
    items: [
      { href: '/exec',          label: 'Executive',           icon: '💼', execOnly: true },
      { href: '/reports',       label: 'Reports',             icon: '📊', execOnly: true },
      { href: '/performance',   label: 'Performance',         icon: '📉', execOnly: true },
      { href: '/capacity',      label: 'Production Capacity', icon: '🏭', execOnly: true },
      { href: '/assets',        label: 'Assets',              icon: '🧰', execOnly: true },
      { href: '/assets/energy', label: 'Equipment Energy',    icon: '⚡', execOnly: true },
    ],
  },
]

// Screens that run with no menu: floor devices that need the whole screen,
// public pages customers and inspectors see, sign-in, and print layouts.
// A prefix covers everything under it.
const FULL_SCREEN_PREFIXES: string[] = [
  '/timekeeping',              // time clock kiosk on the wall
  '/scale-callup',             // scale call-up beside the wedge
  '/staff-login',              // staff sign-in
  '/book',                     // public booking page (customers)
  '/inspector',                // USDA inspector portal
  '/kanban/scan',              // supply card scan on a phone
  '/kanban/print',             // printed supply cards
  '/cleaning/supplies/scan',   // supply scan on a phone
  '/cleaning/supplies/cards',  // printed supply cards
  '/cut-schedule/print',       // printed cut schedule
]

export function isFullScreen(pathname: string): boolean {
  return FULL_SCREEN_PREFIXES.some(p => pathname === p || pathname.startsWith(p + '/'))
}

/** The menu item that owns this page: the longest href that matches. */
export function activeHref(pathname: string, items: NavItem[]): string | null {
  let best: string | null = null
  for (const it of items) {
    const hit = pathname === it.href || pathname.startsWith(it.href + '/')
    if (hit && (!best || it.href.length > best.length)) best = it.href
  }
  return best
}

export const ALL_NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap(g => g.items)
