'use client'
import { useCallback, useEffect, useState } from 'react'
import IncomingTexts from './IncomingTexts'

// The texts desk. The app drafts the date for each caller the desk books, and a
// status text for each event (ready for release, picked up, producer's last share out, paid, retail order ready);
// nothing goes to a customer until someone here presses Send.

const C = {
  dark:       '#1A0A04',
  darkBrown:  '#351E0E',
  medBrown:   '#75471B',
  lightBrown: '#A6785A',
  tan:        '#C9A882',
  cream:      '#F2E8D9',
  green:      '#4CAF50',
  red:        '#EF4444',
  amber:      '#F59E0B',
}

interface PhoneHit { phone: string; source: string }
interface Text {
  id: string
  created_at: string
  kind: string
  customer_name: string
  phone: string | null
  phone_source: string | null
  phone_choices: PhoneHit[] | null
  body: string
  why: string | null
  status: string
  approved_by: string | null
  approved_at: string | null
  sent_to: string | null
  sent_at: string | null
  error: string | null
}
interface Sending { ok: boolean; live: boolean; reason: string | null }

const KIND: Record<string, string> = {
  booked:             'Booked date',
  ready_release:      'Ready for pickup',
  picked_up:          'Picked up',
  producer_picked_up: 'Producer: all shares out',
  paid:               'Paid',
  retail_ready:       'Retail order ready',
}
const STATUS: Record<string, { label: string; color: string }> = {
  queued:  { label: 'Approved, waiting for 8 AM', color: C.amber },
  sending: { label: 'Sending',                    color: C.amber },
  sent:    { label: 'Sent',                       color: C.green },
  failed:  { label: 'Failed',                     color: C.red },
  check:   { label: 'Check MessageDesk',          color: C.red },
  skipped: { label: 'Skipped',                    color: C.lightBrown },
  merged:  { label: 'Combined into another text', color: C.lightBrown },
}

function pretty(p: string | null | undefined) {
  const d = (p ?? '').replace(/\D/g, '').slice(-10)
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p ?? '')
}
function when(iso: string | null) {
  if (!iso) return ''
  return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Denver', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

type View = 'booked' | 'drafts' | 'incoming' | 'history'

export default function TextsPage() {
  const [view, setView]       = useState<View>('booked')
  const [booked, setBooked]   = useState(0)
  const [chose, setChose]     = useState(false)
  const [texts, setTexts]     = useState<Text[]>([])
  const [sending, setSending] = useState<Sending | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr]         = useState<string | null>(null)
  const [me, setMe]           = useState('')

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- restoring the remembered name after mount; reading it during render would mismatch the server HTML
    try { setMe(localStorage.getItem('textsApprover') ?? '') } catch { /* private browsing */ }
  }, [])
  const saveMe = (v: string) => { setMe(v); try { localStorage.setItem('textsApprover', v) } catch { /* ignore */ } }

  // Bumped to reload; the fetch itself lives in the effect.
  const [tick, setTick] = useState(0)
  const load = useCallback(() => { setLoading(true); setTick(n => n + 1) }, [])
  const pick = (v: View) => { setChose(true); if (v !== view) { setLoading(true); setTexts([]); setView(v) } }

  useEffect(() => {
    if (view === 'incoming') return   // that list loads itself
    let live = true
    fetch(`/api/texts?view=${view}`)
      .then(async r => {
        const j = await r.json()
        if (!r.ok) throw new Error(j.error === 'staff_sign_in_required' ? 'Sign in with the shop passcode first.' : (j.error ?? 'Could not load texts.'))
        if (!live) return
        setBooked(j.booked ?? 0); setSending(j.sending); setErr(null)
        // Opens on booked dates while any wait, otherwise on the status texts.
        if (view === 'booked' && !j.texts.length && !chose) { setView('drafts'); return }
        setTexts(j.texts)
      })
      .catch(e => { if (live) setErr(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [view, tick, chose])

  return (
    <div style={{ minHeight: '100vh', background: C.darkBrown, color: C.cream }}>
      <header style={{ background: C.dark, borderBottom: `1px solid ${C.medBrown}`, padding: '0 1.5rem', height: 64, display: 'flex', alignItems: 'center', gap: 16 }}>
        <h1 style={{ fontFamily: 'Georgia, serif', fontSize: '1.15rem', margin: 0, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Customer Texts</h1>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <span style={{ color: C.tan }}>Your name</span>
          <input value={me} onChange={e => saveMe(e.target.value)} placeholder="Who is sending"
            style={{ background: C.dark, color: C.cream, border: `1px solid ${C.medBrown}`, borderRadius: 6, padding: '6px 10px', width: 160 }} />
        </div>
      </header>

      <main style={{ maxWidth: 900, margin: '0 auto', padding: '1.25rem 1rem 4rem' }}>
        {sending && (!sending.ok || !sending.live) && (
          <div style={{ background: C.dark, border: `1px solid ${sending.ok ? C.amber : C.red}`, borderRadius: 8, padding: '10px 14px', marginBottom: 14, fontSize: 14 }}>
            {!sending.ok
              ? <>Sending is off: {sending.reason} Approved texts wait until it is set up.</>
              : <>Test mode: every text you send goes to the test phone, not the customer.</>}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
          {(['booked', 'drafts', 'incoming', 'history'] as const).map(v => (
            <button key={v} onClick={() => pick(v)} style={{
              background: view === v ? C.medBrown : 'transparent', color: C.cream, border: `1px solid ${C.medBrown}`,
              borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontSize: 14,
            }}>{v === 'booked' ? `Booked dates${booked ? ` (${booked})` : ''}` : v === 'drafts' ? 'Status texts' : v === 'incoming' ? 'Incoming' : 'Sent and skipped'}</button>
          ))}
          <button onClick={load} style={{ marginLeft: 'auto', background: 'transparent', color: C.tan, border: 'none', cursor: 'pointer', fontSize: 13 }}>Refresh</button>
        </div>

        {view !== 'incoming' && err && <p style={{ color: C.red }}>{err}</p>}
        {view === 'incoming' && <IncomingTexts key={tick} />}
        {view !== 'incoming' && loading && !texts.length && <p style={{ color: C.tan }}>Loading…</p>}
        {view !== 'incoming' && !loading && !err && !texts.length && (
          <p style={{ color: C.tan }}>{view === 'booked' ? 'No booked dates waiting. One shows up here when a caller is booked with a cell number.' : view === 'drafts' ? 'Nothing waiting. New drafts show up here every 15 minutes.' : 'No texts yet.'}</p>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {texts.map(t => view === 'drafts' || view === 'booked'
            // A rewritten text gets a fresh card, so an old date can't linger in the box.
            ? <DraftCard key={`${t.id}:${t.body}`} t={t} me={me} onDone={load} />
            : <HistoryRow key={t.id} t={t} />)}
        </div>
      </main>
    </div>
  )
}

function DraftCard({ t, me, onDone }: { t: Text; me: string; onDone: () => void }) {
  const [body, setBody]   = useState(t.body)
  const [phone, setPhone] = useState(t.phone ?? '')
  const [busy, setBusy]   = useState(false)
  const [msg, setMsg]     = useState<{ text: string; bad?: boolean } | null>(null)
  const dirtyBody  = body.trim() !== t.body
  const dirtyPhone = phone.replace(/\D/g, '').slice(-10) !== (t.phone ?? '').replace(/\D/g, '').slice(-10)
  const choices = t.phone_choices ?? []

  async function patch(payload: Record<string, unknown>) {
    const r = await fetch('/api/texts', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, ...payload }) })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error ?? 'Could not save.')
    return j.text as Text
  }

  async function send() {
    if (!me.trim()) { setMsg({ text: 'Enter your name at the top first.', bad: true }); return }
    if (!phone.trim()) { setMsg({ text: 'Pick or enter a phone number first.', bad: true }); return }
    setBusy(true); setMsg(null)
    try {
      if (dirtyBody || dirtyPhone) await patch({ ...(dirtyBody ? { body } : {}), ...(dirtyPhone ? { phone } : {}) })
      const r = await fetch('/api/texts/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, approver: me.trim() }) })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error ?? 'Could not send.')
      setMsg({ text: j.note ?? 'Sent.' })
      setTimeout(onDone, 1200)
    } catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), bad: true }) }
    setBusy(false)
  }

  async function skip() {
    setBusy(true); setMsg(null)
    try { await patch({ skip: true, skipped_by: me.trim() }); onDone() }
    catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), bad: true }) }
    setBusy(false)
  }

  async function save() {
    setBusy(true); setMsg(null)
    try {
      await patch({ ...(dirtyBody ? { body } : {}), ...(dirtyPhone ? { phone } : {}) })
      setMsg({ text: 'Saved.' }); onDone()
    } catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), bad: true }) }
    setBusy(false)
  }

  return (
    <div style={{ background: C.dark, border: `1px solid ${C.medBrown}`, borderRadius: 10, padding: 14 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 16 }}>{t.customer_name}</strong>
        <span style={{ fontSize: 12, color: C.dark, background: C.tan, borderRadius: 4, padding: '1px 7px' }}>{KIND[t.kind] ?? t.kind}</span>
        <span style={{ fontSize: 12, color: C.lightBrown }}>{when(t.created_at)}</span>
      </div>
      {t.why && <div style={{ fontSize: 13, color: C.tan, marginTop: 4 }}>{t.why}</div>}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, color: C.tan }}>To</span>
        {choices.length > 1 ? (
          <select value={phone} onChange={e => setPhone(e.target.value)} style={{ background: C.darkBrown, color: C.cream, border: `1px solid ${C.medBrown}`, borderRadius: 6, padding: '6px 8px' }}>
            {choices.map(c => <option key={c.phone} value={c.phone}>{pretty(c.phone)} · {c.source}</option>)}
          </select>
        ) : null}
        <input value={phone} onChange={e => setPhone(e.target.value)} placeholder="No number found: type one"
          style={{ background: C.darkBrown, color: C.cream, border: `1px solid ${phone ? C.medBrown : C.red}`, borderRadius: 6, padding: '6px 10px', width: 170 }} />
        {t.phone_source && !dirtyPhone && <span style={{ fontSize: 12, color: C.lightBrown }}>from {t.phone_source}</span>}
        {choices.length > 1 && <span style={{ fontSize: 12, color: C.amber }}>{choices.length} numbers on file</span>}
      </div>

      <textarea value={body} onChange={e => setBody(e.target.value)} rows={4}
        style={{ width: '100%', boxSizing: 'border-box', marginTop: 10, background: C.darkBrown, color: C.cream, border: `1px solid ${C.medBrown}`, borderRadius: 6, padding: 10, fontSize: 14, lineHeight: 1.4, resize: 'vertical' }} />
      <div style={{ fontSize: 12, color: body.length > 320 ? C.amber : C.lightBrown, textAlign: 'right' }}>
        {body.length} characters{body.length > 160 ? ` · ${Math.ceil(body.length / 153)} texts` : ''}
      </div>

      <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
        <button disabled={busy} onClick={send} style={{ background: C.green, color: '#fff', border: 'none', borderRadius: 6, padding: '8px 18px', fontWeight: 700, cursor: busy ? 'wait' : 'pointer' }}>Send</button>
        {(dirtyBody || dirtyPhone) && <button disabled={busy} onClick={save} style={{ background: 'transparent', color: C.cream, border: `1px solid ${C.medBrown}`, borderRadius: 6, padding: '8px 14px', cursor: 'pointer' }}>Save edits</button>}
        <button disabled={busy} onClick={skip} style={{ background: 'transparent', color: C.tan, border: `1px solid ${C.medBrown}`, borderRadius: 6, padding: '8px 14px', cursor: 'pointer' }}>Skip</button>
        {msg && <span style={{ fontSize: 13, color: msg.bad ? C.red : C.green }}>{msg.text}</span>}
      </div>
    </div>
  )
}

function HistoryRow({ t }: { t: Text }) {
  const s = STATUS[t.status] ?? { label: t.status, color: C.tan }
  return (
    <div style={{ background: C.dark, border: `1px solid ${C.medBrown}`, borderRadius: 10, padding: '10px 14px' }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <strong>{t.customer_name}</strong>
        <span style={{ fontSize: 12, color: C.tan }}>{KIND[t.kind] ?? t.kind}</span>
        <span style={{ fontSize: 12, color: s.color, fontWeight: 700 }}>{s.label}</span>
        <span style={{ fontSize: 12, color: C.lightBrown, marginLeft: 'auto' }}>
          {t.sent_at ? `sent ${when(t.sent_at)}` : t.approved_at ? `approved ${when(t.approved_at)}` : when(t.created_at)}
          {t.approved_by ? ` · ${t.approved_by}` : ''}
        </span>
      </div>
      <div style={{ fontSize: 13, color: C.cream, marginTop: 4, whiteSpace: 'pre-wrap' }}>{t.body}</div>
      <div style={{ fontSize: 12, color: C.lightBrown, marginTop: 4 }}>
        {t.sent_to ? `to ${pretty(t.sent_to)}` : t.phone ? `to ${pretty(t.phone)}` : 'no number'}
        {t.error ? ` · ${t.error}` : ''}
      </div>
    </div>
  )
}
