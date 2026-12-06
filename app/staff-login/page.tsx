'use client'
import { Suspense, useState } from 'react'
import { useSearchParams } from 'next/navigation'

// Shop passcode sign-in. One passcode for the crew; this device stays signed in
// for 90 days. See lib/staffGate.ts.

const C = {
  dark: '#1A0A04', darkBrown: '#351E0E', lightBrown: '#A6785A', cream: '#F2E8D9', orange: '#E8883A', red: '#E53E3E',
}

function SignIn() {
  const params = useSearchParams()
  const [passcode, setPasscode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Only same-site paths, so a crafted link cannot bounce someone elsewhere.
  const raw = params.get('next') ?? '/'
  const next = raw.startsWith('/') && !raw.startsWith('//') ? raw : '/'

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const res = await fetch('/api/staff/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode }),
    })
    const j = await res.json().catch(() => ({}))
    setBusy(false)
    if (!res.ok) { setError(j.error ?? 'Sign-in failed.'); return }
    window.location.assign(next)
  }

  return (
    <main style={{ minHeight: '100vh', background: C.dark, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
      <form onSubmit={submit} style={{ width: '100%', maxWidth: 360, background: C.darkBrown, border: '1px solid rgba(166,120,90,0.25)', borderRadius: 6, padding: '1.5rem' }}>
        <h1 style={{ color: C.cream, fontSize: '1.15rem', margin: '0 0 0.25rem' }}>Cowboy Meat Co</h1>
        <p style={{ color: C.lightBrown, fontSize: '0.85rem', margin: '0 0 1.25rem' }}>Staff sign-in. Enter the shop passcode.</p>
        <input
          type="password" autoFocus autoComplete="current-password" value={passcode}
          onChange={e => setPasscode(e.target.value)} aria-label="Shop passcode"
          style={{ width: '100%', boxSizing: 'border-box', padding: '0.65rem 0.75rem', fontSize: '1rem', borderRadius: 4, border: '1px solid rgba(166,120,90,0.4)', background: 'rgba(255,255,255,0.06)', color: C.cream }}
        />
        {error && <p style={{ color: C.red, fontSize: '0.85rem', margin: '0.75rem 0 0' }}>{error}</p>}
        <button type="submit" disabled={busy || !passcode}
          style={{ marginTop: '1rem', width: '100%', padding: '0.65rem', fontSize: '0.95rem', fontWeight: 600, borderRadius: 4, border: 'none', background: C.orange, color: C.dark, cursor: busy ? 'wait' : 'pointer', opacity: busy || !passcode ? 0.6 : 1 }}>
          {busy ? 'Checking…' : 'Sign in'}
        </button>
      </form>
    </main>
  )
}

export default function StaffLoginPage() {
  return <Suspense fallback={null}><SignIn /></Suspense>
}
