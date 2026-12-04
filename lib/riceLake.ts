// Reading the Rice Lake indicator over its EDP port (Charlie, 2026-11-02).
//
// The rail-scale indicator (Rice Lake 85123 CPU board, Port 1 "EDP/RS-232",
// J3) is wired TxD/RxD/Gnd to a Tripp Lite Keyspan USB-serial adapter on the
// harvest laptop. Port 1 is set 9600 baud, 8 data bits, no parity, 1 stop,
// CR/LF line ends, INPUT = CMD. Chrome opens the COM port straight from the
// page through the Web Serial API, so there's no agent on the laptop.
//
// Two things come down the wire, both proven in PuTTY on 2026-11-02:
//
//   PRINT key on the indicator (a ticket, one line each):
//          0.0 lb GROSS
//          5.5 lb PT TARE
//         -5.5 lb NET
//
//   `XG` + CR sent by the computer (gross weight, one line):
//          0.0 lb
//
// The Read button asks with XG. A carcass on a rail swings, so one reading
// isn't enough: readWeight() asks until two readings in a row agree, and
// reports motion if they never do within the time allowed.
//
// The PRINT key works too (2026-12-04): onScalePrint() listens on the open
// port and hands over the GROSS line of each ticket. The indicator only
// sends what it shows; whether it waits for the load to settle is the
// indicator's motion setting, not this code.

export interface ScaleReading {
  lbs:     number
  /** `false` when consecutive reads kept disagreeing — the load was moving. */
  stable:  boolean
  /** The raw line the weight was parsed from, for the record. */
  raw:     string
}

export type ScaleStatus =
  | 'unsupported'   // not Chrome/Edge — no Web Serial
  | 'no-port'       // supported, but the user hasn't picked the Keyspan yet
  | 'ready'

// ── Parsing ───────────────────────────────────────────────────────────────────

const WEIGHT_RE = /(-?\d+(?:\.\d+)?)\s*(lb|kg)\b/i

/**
 * Pull a weight out of one indicator line. Accepts the bare XG reply and the
 * PRINT ticket's GROSS line; ignores TARE and NET lines so a ticket never
 * hands back the tared figure by mistake. Kilograms are converted.
 */
export function parseWeightLine(line: string): { lbs: number; raw: string } | null {
  const text = line.trim()
  if (!text) return null
  if (/\b(TARE|NET)\b/i.test(text)) return null
  const m = WEIGHT_RE.exec(text)
  if (!m) return null
  const n = parseFloat(m[1])
  if (!Number.isFinite(n)) return null
  const lbs = m[2].toLowerCase() === 'kg' ? Math.round(n * 2.20462 * 10) / 10 : n
  return { lbs, raw: text }
}

// ── Port management ───────────────────────────────────────────────────────────
//
// One read loop owns the port's reader for as long as the page is open and
// hands every line to whoever is listening: an XG request from the Read button
// waiting for its answer, and the PRINT-key listener on Part B. Two readers
// can't share one port, so everything goes through this loop.

const BAUD = 9600
let port: SerialPort | null = null
let opening: Promise<void> | null = null
let looping = false
const lineListeners = new Set<(line: string) => void>()
const printListeners = new Set<(r: { lbs: number; raw: string }) => void>()

export function scaleStatus(): ScaleStatus {
  if (typeof navigator === 'undefined' || !navigator.serial) return 'unsupported'
  return port ? 'ready' : 'no-port'
}

/**
 * Reuse a port the user already granted on an earlier visit. Chrome remembers
 * the grant per origin, so after the first pick the button just works.
 */
export async function reconnectScale(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.serial) return false
  if (port) return true
  const ports = await navigator.serial.getPorts()
  if (ports.length === 0) return false
  port = ports[0]
  if (printListeners.size > 0) void startListening()
  return true
}

/** Must be called from a click — Chrome only shows the port picker on a user gesture. */
export async function chooseScalePort(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.serial) return false
  try {
    port = await navigator.serial.requestPort()
  } catch {
    return false   // user closed the picker
  }
  if (printListeners.size > 0) void startListening()
  return true
}

/**
 * Open the port if it isn't, and make sure the read loop is running. A serial
 * error can leave the port open but with no readable stream; Chrome then
 * refuses a second open() ("The port is already open"), so close it and open
 * it fresh.
 */
async function ensureOpen(p: SerialPort): Promise<void> {
  if (opening) return opening
  opening = (async () => {
    if (!(p.readable && p.writable)) {
      try {
        await p.open({ baudRate: BAUD, dataBits: 8, stopBits: 1, parity: 'none' })
      } catch (e) {
        if (!(e instanceof Error) || !/already open/i.test(e.message)) throw e
        try { await p.close() } catch { /* stuck half-open — open() below says if it's still held */ }
        await p.open({ baudRate: BAUD, dataBits: 8, stopBits: 1, parity: 'none' })
      }
    }
    if (!looping) void readLoop(p)
  })()
  try { await opening } finally { opening = null }
}

async function readLoop(p: SerialPort): Promise<void> {
  looping = true
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    // A non-fatal error (framing, parity, a break on the line) ends one reader
    // but hands back a fresh `readable`; keep going while there is one.
    while (p.readable) {
      const reader = p.readable.getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          // The indicator ends lines with CR/LF; split on either so a lone CR works too.
          const lines = buffer.split(/\r\n|\r|\n/)
          buffer = lines.pop() ?? ''
          for (const line of lines) dispatch(line)
        }
      } catch {
        // fall through and try the next readable
      } finally {
        reader.releaseLock()
      }
    }
  } finally {
    looping = false
  }
}

function dispatch(line: string): void {
  for (const fn of [...lineListeners]) fn(line)
  // Only a PRINT ticket carries the word GROSS; the XG reply is a bare weight,
  // so a Read click never looks like a PRINT press.
  if (printListeners.size > 0 && /\bGROSS\b/i.test(line)) {
    const w = parseWeightLine(line)
    if (w) for (const fn of [...printListeners]) fn(w)
  }
}

async function startListening(): Promise<void> {
  if (!port) return
  try { await ensureOpen(port) } catch { /* Read shows the error when it's pressed */ }
}

/**
 * Call `onWeight` with the gross weight each time the indicator's PRINT key is
 * pressed. Opens the port if a grant already exists; otherwise starts as soon
 * as the user picks one with the Read/Connect button. Returns an unsubscribe.
 * The port stays open after the last listener leaves, ready for the next.
 */
export function onScalePrint(onWeight: (r: { lbs: number; raw: string }) => void): () => void {
  printListeners.add(onWeight)
  if (port) void startListening()
  else void reconnectScale()
  return () => { printListeners.delete(onWeight) }
}

/**
 * One XG round trip: send the command, wait for the next line that parses as a
 * weight or for the deadline. Resolves null on timeout.
 */
async function askOnce(p: SerialPort, timeoutMs: number): Promise<{ lbs: number; raw: string } | null> {
  if (!p.writable) throw new Error('Scale port is not open')

  const sub: { listener?: (line: string) => void } = {}
  const answer = new Promise<{ lbs: number; raw: string } | null>(resolve => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    sub.listener = line => {
      const w = parseWeightLine(line)
      if (w) { clearTimeout(timer); resolve(w) }
    }
    lineListeners.add(sub.listener)
  })

  try {
    const writer = p.writable.getWriter()
    try {
      await writer.write(new TextEncoder().encode('XG\r\n'))
    } finally {
      writer.releaseLock()
    }
    return await answer
  } finally {
    if (sub.listener) lineListeners.delete(sub.listener)
  }
}

/**
 * Read the gross weight off the scale. Asks repeatedly until two consecutive
 * answers match (a hanging carcass settling), up to `settleMs` in total. If
 * it never settles, returns the last answer flagged `stable: false` so the
 * caller can decide whether to take it.
 */
export async function readWeight(opts: { settleMs?: number } = {}): Promise<ScaleReading> {
  const settleMs = opts.settleMs ?? 2500
  if (!port) {
    const ok = await reconnectScale()
    if (!ok || !port) throw new Error('No scale port chosen')
  }
  await ensureOpen(port)

  const deadline = Date.now() + settleMs
  let last: { lbs: number; raw: string } | null = null
  while (Date.now() < deadline) {
    const w = await askOnce(port, 1200)
    if (!w) {
      if (last) break          // got something earlier; the scale went quiet
      continue                 // nothing yet — ask again
    }
    if (last && last.lbs === w.lbs) return { ...w, stable: true }
    last = w
    await new Promise(res => setTimeout(res, 300))
  }
  if (!last) throw new Error('No answer from the scale — is it on and set to INPUT CMD?')
  return { ...last, stable: false }
}
