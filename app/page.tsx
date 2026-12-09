'use client'
// Home. The tiles that used to live here moved into the left-hand menu
// (Charlie, Dec 8 2026: replace the home tiles with the menu), with their live
// numbers as badges. What's left on this page is the short list of what is
// waiting on someone today, from the same numbers.

import Link from 'next/link'
import { dateLabel, isoDate } from '@/lib/dates'
import { ALL_NAV_ITEMS, type NavBadgeKey } from '@/lib/nav'
import { useNavCounts } from '@/lib/navCounts'

const C = {
  lightBrown: '#A6785A',
  tan:        '#C9A882',
  cream:      '#F2E8D9',
}

// What each number means, said plainly.
const MEANING: Record<NavBadgeKey, string> = {
  texts:      'texts drafted and waiting for approval',
  orders:     'retail orders not filled yet',
  cutInstr:   'bookings still missing a cut sheet',
  schedule:   'harvest appointments coming up',
  receiving:  'animals due in today',
  harvest:    'animals on today\'s kill',
  processing: 'processing records today',
  valueAdd:   'value add jobs still open',
  delivery:   'load outs and deliveries today',
  kanban:     'supply cards pulled and waiting to be ordered',
  cleaning:   'cleaning items left tonight',
  demand:     'items the open orders are short',
}

export default function Home() {
  const today = dateLabel(isoDate(), { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
  const counts = useNavCounts()
  const loaded = Object.keys(counts).length > 0

  const rows = ALL_NAV_ITEMS
    .filter(it => it.badge)
    .map(it => ({ it, n: counts[it.badge as NavBadgeKey] ?? 0 }))
    .filter(r => r.n > 0)
  const newCut = counts.newCutInstr ?? 0

  return (
    <div style={{ minHeight: '100vh', background: 'var(--dark-brown)', display: 'flex', flexDirection: 'column' }}>

      <header style={{
        background: 'var(--dark)', borderBottom: '1px solid rgba(166,120,90,0.3)',
        padding: '0 2rem', minHeight: '72px', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        flexShrink: 0, gap: '1rem', flexWrap: 'wrap',
      }}>
        <div>
          <h1 style={{ fontFamily: 'Georgia, serif', fontSize: '1.25rem', fontWeight: 700, color: 'var(--cream)', letterSpacing: '0.08em', textTransform: 'uppercase', margin: 0 }}>
            Cowboy Meat Company
          </h1>
          <p style={{ fontSize: '0.68rem', color: 'var(--light-brown)', letterSpacing: '0.15em', textTransform: 'uppercase', margin: 0 }}>
            Operations Dashboard
          </p>
        </div>
        <span style={{ fontSize: '0.8rem', color: 'var(--tan)' }}>{today}</span>
      </header>

      <main style={{ flex: 1, padding: '2rem 2rem 5rem', maxWidth: '900px', width: '100%', margin: '0 auto', boxSizing: 'border-box' }}>
        <h2 style={{ fontFamily: 'Georgia, serif', fontSize: '1rem', fontWeight: 700, color: C.cream, letterSpacing: '0.06em', textTransform: 'uppercase', margin: '0 0 0.25rem' }}>
          Waiting on someone today
        </h2>
        <p style={{ fontSize: '0.8rem', color: C.lightBrown, margin: '0 0 1rem' }}>
          Every screen is in the menu on the left. The same numbers show there beside each screen.
        </p>

        {!loaded && <p style={{ color: C.lightBrown, fontSize: '0.85rem' }}>Loading…</p>}
        {loaded && rows.length === 0 && newCut === 0 && (
          <p style={{ color: C.tan, fontSize: '0.9rem' }}>Nothing is waiting right now.</p>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {newCut > 0 && (
            <Row href="/cutting-instructions" icon="📋" n={newCut} label="Cutting Instructions"
              meaning="new cut sheets since this device last looked" urgent />
          )}
          {rows.map(({ it, n }) => (
            <Row key={it.href} href={it.href} icon={it.icon} n={n} label={it.label}
              meaning={MEANING[it.badge as NavBadgeKey]} />
          ))}
        </div>
      </main>

      <footer style={{
        position: 'fixed', bottom: 0, left: 'var(--sidebar-w, 0px)', right: 0,
        background: 'var(--dark)', borderTop: '1px solid rgba(166,120,90,0.2)',
        padding: '0.5rem 2rem', textAlign: 'center',
        fontSize: '0.72rem', color: 'var(--light-brown)',
      }}>
        Cowboy Meat Company · 1109 Front St, Forsyth MT · (406) 346-7660 · jill@cowboymeats.com
      </footer>
    </div>
  )
}

function Row({ href, icon, n, label, meaning, urgent }: {
  href: string; icon: string; n: number; label: string; meaning: string; urgent?: boolean
}) {
  return (
    <Link href={href} style={{ textDecoration: 'none' }}>
      <div style={{
        background: 'var(--dark)', border: '1px solid rgba(166,120,90,0.18)',
        borderLeft: `3px solid ${urgent ? '#E53E3E' : C.tan}`,
        borderRadius: 4, padding: '0.75rem 1.1rem',
        display: 'flex', alignItems: 'center', gap: '0.85rem',
      }}>
        <span style={{ fontSize: '1.15rem', width: '1.5rem', textAlign: 'center' }}>{icon}</span>
        <span style={{
          minWidth: '2.2rem', textAlign: 'center', fontWeight: 800, fontSize: '1rem',
          color: urgent ? '#F87171' : C.tan,
        }}>{n}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: C.cream, fontWeight: 600, fontSize: '0.88rem' }}>{label}</div>
          <div style={{ color: C.lightBrown, fontSize: '0.78rem' }}>{meaning}</div>
        </div>
        <span style={{ color: C.lightBrown, fontSize: '0.8rem' }}>Open ›</span>
      </div>
    </Link>
  )
}
