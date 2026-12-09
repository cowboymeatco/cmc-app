'use client'
// The left-hand menu around every page (lib/nav.ts has the list).
//
//   - Wide screens (1024px and up): the menu sits fixed on the left and the
//     page moves over to make room. "Hide menu" tucks it away on this device
//     (kept in localStorage, applied before first paint by the script in
//     app/layout.tsx) for floor tablets that need every inch.
//   - Phones, small tablets, or when hidden: a thin bar at the top with a Menu
//     button that slides the same menu in from the left.
//   - Floor and public screens (isFullScreen) get no menu at all.
//
// Pages with a bar fixed to the bottom of the screen use
// left: var(--sidebar-w, 0px) so the bar starts where the menu ends.

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { ALL_NAV_ITEMS, NAV_GROUPS, activeHref, isFullScreen, type NavItem } from '@/lib/nav'
import { clearNewCutInstr, refreshNavCounts, useNavCounts, type NavCounts } from '@/lib/navCounts'

const COLLAPSE_KEY = 'cmcNavCollapsed'
const COLLAPSE_CLASS = 'cmc-nav-collapsed'

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? '/'
  if (isFullScreen(pathname)) return <>{children}</>
  return (
    <div className="cmc-shell">
      <Menu pathname={pathname} />
      <div className="cmc-main">{children}</div>
    </div>
  )
}

function setCollapsed(on: boolean) {
  document.documentElement.classList.toggle(COLLAPSE_CLASS, on)
  try { localStorage.setItem(COLLAPSE_KEY, on ? '1' : '0') } catch { /* private browsing */ }
}

function Menu({ pathname }: { pathname: string }) {
  const counts = useNavCounts()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [isExec, setIsExec] = useState(false)

  // On every page change: refresh the numbers (at most every 2 minutes) and
  // whether this device is signed in to Exec.
  useEffect(() => {
    refreshNavCounts()
    if (pathname === '/cutting-instructions' || pathname.startsWith('/cutting-instructions/')) clearNewCutInstr()
    let live = true
    fetch('/api/exec/session')
      .then(r => r.json())
      .then(d => { if (live) setIsExec(d?.authed === true) })
      .catch(() => {})
    return () => { live = false }
  }, [pathname])

  const visible = ALL_NAV_ITEMS.filter(it => isExec || !it.execOnly)
  const active = pathname === '/' ? '/' : activeHref(pathname, visible)

  const body = (inDrawer: boolean) => (
    <MenuBody
      counts={counts}
      isExec={isExec}
      active={active}
      inDrawer={inDrawer}
      onHide={() => setCollapsed(true)}
      onPin={() => { setCollapsed(false); setDrawerOpen(false) }}
    />
  )

  return (
    <>
      <nav className="cmc-sidebar" aria-label="Main menu" data-print-hide>
        {body(false)}
      </nav>

      <div className="cmc-topbar" data-print-hide>
        <button type="button" onClick={() => setDrawerOpen(true)} className="cmc-menu-btn" aria-label="Open menu">
          <span aria-hidden style={{ fontSize: '1.1rem', lineHeight: 1 }}>☰</span> Menu
        </button>
        <Link href="/" className="cmc-brand-sm">Cowboy Meat Company</Link>
      </div>

      {drawerOpen && (
        <div className="cmc-drawer" data-print-hide onClick={() => setDrawerOpen(false)}>
          <nav
            className="cmc-drawer-panel" aria-label="Main menu"
            // Picking a page closes the slide-in menu; taps elsewhere in it don't.
            onClick={e => {
              e.stopPropagation()
              if ((e.target as HTMLElement).closest('a')) setDrawerOpen(false)
            }}
          >
            {body(true)}
          </nav>
        </div>
      )}
    </>
  )
}

function MenuBody({ counts, isExec, active, inDrawer, onHide, onPin }: {
  counts: NavCounts
  isExec: boolean
  active: string | null
  inDrawer: boolean
  onHide: () => void
  onPin: () => void
}) {
  return (
    <>
      <div className="cmc-menu-head">
        <Link href="/" className={`cmc-brand${active === '/' ? ' is-active' : ''}`}>
          <span className="cmc-brand-name">Cowboy Meat Co</span>
          <span className="cmc-brand-sub">Home</span>
        </Link>
        {inDrawer
          ? <button type="button" className="cmc-hide-btn wide-only" onClick={onPin} title="Keep the menu open on the left">Pin</button>
          : <button type="button" className="cmc-hide-btn" onClick={onHide} title="Hide the menu on this device" aria-label="Hide menu">«</button>}
      </div>

      <div className="cmc-menu-scroll">
        {NAV_GROUPS.map(g => {
          const items = g.items.filter(it => isExec || !it.execOnly)
          if (items.length === 0) return null
          return (
            <div key={g.id} className="cmc-group">
              <div className="cmc-group-label">{g.label}</div>
              {items.map(it => <MenuLink key={it.href} item={it} counts={counts} active={active === it.href} />)}
            </div>
          )
        })}
      </div>

      {!isExec && (
        <Link href="/exec" className="cmc-exec-link" title="Business screens show after Exec sign-in">
          🔒 Exec sign-in
        </Link>
      )}
    </>
  )
}

function MenuLink({ item, counts, active }: { item: NavItem; counts: NavCounts; active: boolean }) {
  const n = item.badge ? counts[item.badge] : null
  const fresh = item.newBadge ? counts.newCutInstr ?? 0 : 0
  return (
    <Link href={item.href} className={`cmc-link${active ? ' is-active' : ''}`} aria-current={active ? 'page' : undefined}>
      <span className="cmc-link-icon" aria-hidden>{item.icon}</span>
      <span className="cmc-link-label">{item.label}</span>
      {fresh > 0 && <span className="cmc-new" title={`${fresh} new since you last looked`}>{fresh}</span>}
      {typeof n === 'number' && n > 0 && <span className="cmc-count">{n}</span>}
    </Link>
  )
}
