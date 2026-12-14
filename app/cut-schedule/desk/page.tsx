'use client'
// The editable cut schedule, on an address of its own so the left-hand menu can
// open it (Charlie, 2026-12-14: "Where is my editable cut schedule? Might swap
// out this read only for that"). Same component as the Cut Schedule tab under
// /processing. The crew's read-only view stays at /cut-schedule.
import CutScheduleTab from '@/app/processing/CutScheduleTab'

export default function CutScheduleDeskPage() {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--dark-brown)', display: 'flex', flexDirection: 'column' }}>
      <header style={{
        background: 'var(--dark)', borderBottom: '1px solid rgba(166,120,90,0.3)',
        padding: '0 2rem', minHeight: 64, display: 'flex', alignItems: 'center', flexShrink: 0,
      }}>
        <h1 style={{
          fontFamily: 'Georgia, serif', fontSize: '1.1rem', fontWeight: 700, color: 'var(--cream)',
          letterSpacing: '0.08em', textTransform: 'uppercase', margin: 0,
        }}>
          Cut Schedule
        </h1>
      </header>
      <main style={{
        flex: 1, padding: '1.5rem 2rem', maxWidth: 1400, width: '100%', margin: '0 auto',
        boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
      }}>
        <CutScheduleTab />
      </main>
    </div>
  )
}
