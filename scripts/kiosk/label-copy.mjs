// ─────────────────────────────────────────────────────────────────────────────
// Cowboy Meats · label format copier (My Green Earth, Dec 2026).
//
// Goal: a new Hobart label format (target 425) that copies format 415, the
// My Green Earth label, with the new graphic that drops the "All Natural*"
// claim (label approvals 47648-5170 / 47648-5171), and prints barcodes.
//
// Two steps, run by hand on the kiosk. Nothing here touches the watcher,
// the app or the database.
//
//   node label-copy.mjs read                → STEP 1, READ ONLY (this file today)
//   node label-copy.mjs read 192.168.1.190  → read one scale only
//
// STEP 1 writes nothing to any scale. For each scale in config.json it runs
// the same reads the 2026-09-26 by-hand read used:
//   - HCT CLI  -a READ_ALL_LABELS    → labels_<ip>.ht    (RT9C label formats)
//   - HCT CLI  -a READ_ALL_GRAPHICS  → graphics_<ip>.ht  (logos / bitmaps)
//   - read-plus.js (Nashorn)         → plus_<ip>.ht      (RT89 PLU records)
// into a new folder backup-scales-<date>-<time>\, plus summary.txt: format
// 415 in full, the formats that look like they carry a barcode, the PLUs
// printing on 415, which numbers 420-440 look free, and any text that says
// "natural". That folder is the backup for step 2 and what step 2 is built
// against, because the graphic record's layout has not been seen yet.
//
// STEP 2 (send), one scale at a time:
//   node label-copy.mjs send 192.168.1.190
// Sends exactly two files that sit next to this script, built off-kiosk from
// the Dec 9 backup and checked by SHA-256 before anything goes out:
//   graphic-mge-nc.ht  one RT9W record: "MY GREEN EARTH LOGO NC 440x221.png",
//                      the no-claims art at the same 440x221 size as 415's logo
//   label-425.ht       one RT9C record: a byte copy of 415 with only its number
//                      (425), internal name (LT_425) and logo name changed.
//                      415's barcode field (x7 y804 250x80) is kept as is.
// Before sending it reads the scale's labels and stops if 425 is already there
// with different content. After sending it reads labels + graphics back into
// verify-<ip>-<time>\ and checks 425 and the new graphic arrived and 415 is
// unchanged. No PLU is changed, so nothing prints on 425 until a PLU points
// at it. Rollback: 425 can stay unused, or be deleted by hand in HCT.
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConnection } from 'node:net'

const execFileP = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const cfg = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'))
const here = (p) => (isAbsolute(p) ? p : join(HERE, p))
const HCT_DIR = here(cfg.hctDir)
const COMMONS_CLI = here(cfg.commonsCli)
const JAVA = `${HCT_DIR}\\jre\\bin\\java.exe`

const SOURCE_FORMAT = '415'
const SEND_FILES = [
  { file: 'graphic-mge-nc.ht', sha256: '9bc708a4d5b738efa0d8bf818c4bd5fb172e1d2f7d2bfb42cde64fb13b411464' },
  { file: 'label-425.ht', sha256: '3cea9d34de90ffc9b637b38c256026c55ea74bf6b49f40e9bebd83205d0764e9' },
]
const NEW_GRAPHIC = 'MY GREEN EARTH LOGO NC 440x221.png'
const TARGET_RANGE = [420, 440]
const RS = '\x1e'
const US = '\x1f'

// Same pre-flight as push.mjs: an asleep scale answers ping but not port 6000.
function checkPort(ip, port = 6000, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = createConnection({ host: ip, port })
    const done = (ok) => { sock.destroy(); resolve(ok) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

async function run(file, args, timeout = 180000) {
  try {
    const r = await execFileP(file, args, { timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
    return ((r.stdout || '') + (r.stderr || '')).trim()
  } catch (e) {
    // HCT's CLI exits 1 even when it worked; judge by the file it wrote.
    return ((e.stdout || '') + (e.stderr || '') + (e.killed ? '\n[timed out]' : '')).trim()
  }
}

// HCT's own CLI, read actions only. The only actions this script ever passes
// are READ_ALL_LABELS and READ_ALL_GRAPHICS.
const READ_ACTIONS = new Set(['READ_ALL_LABELS', 'READ_ALL_GRAPHICS'])
async function hctRead(action, ip, outPath) {
  if (!READ_ACTIONS.has(action)) throw new Error(`refusing non-read action ${action}`)
  const cp = `${HCT_DIR}\\HCT.exe;${HCT_DIR}\\lib\\*;${COMMONS_CLI}`
  return run(JAVA, ['-cp', cp, 'com.hobart.hct.MainFrm', '-a', action, '-i', ip, '-f', outPath])
}

async function readPlus(ip, outPath) {
  const cp = `${HCT_DIR}\\HCT.exe;${HCT_DIR}\\lib\\*`
  return run(JAVA, ['-cp', cp, 'jdk.nashorn.tools.Shell', join(HERE, 'read-plus.js'), '--', ip, outPath])
}

const size = (p) => (existsSync(p) ? statSync(p).size : 0)

// Records are RS-terminated; read-plus.js writes one per line instead. Split on
// either, but never on a newline inside a record (14 PLU names hold one).
function parseFile(p) {
  if (!existsSync(p)) return []
  const raw = Array.from(readFileSync(p), (b) => String.fromCharCode(b)).join('')
  return raw.split(new RegExp(`${RS}|\\r?\\n(?=RT[0-9A-F]{2}${US})`)).filter((r) => r.trim()).map((r) => {
    const parts = r.replace(/^[\r\n]+/, '').split(US)
    const fields = []
    for (const f of parts.slice(1)) fields.push([f.slice(0, 2), f.slice(2)])
    return { type: parts[0], fields, raw: r }
  })
}

const show = (v, max = 160) => {
  const s = String(v).replace(/[\x00-\x1f\x7f]/g, (c) => `<${c.charCodeAt(0).toString(16).padStart(2, '0')}>`)
  return s.length > max ? `${s.slice(0, max)}… (${s.length} chars)` : s
}
const recordText = (rec, max) => `${rec.type}\n` + rec.fields.map(([k, v]) => `    ${k} = ${show(v, max)}`).join('\n')

// A label record's number: its LT_<n> internal name if it has one, else any
// short numeric field. Reported both ways so step 2 can be checked by eye.
function formatNumber(rec) {
  for (const [, v] of rec.fields) { const m = /^LT_(\d+)$/.exec(v); if (m) return m[1] }
  return null
}
const mentions = (rec, re) => rec.fields.some(([k, v]) => re.test(k) || re.test(v))

const stampNow = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
const fieldOf = (rec, key) => (rec.fields.find(([k]) => k === key) || [])[1]
const labelByNumber = (recs, n) => recs.find((r) => r.type === 'RT9C' && fieldOf(r, 'ri') === String(n))

async function hctSend(ip, htPath) {
  const cp = `${HCT_DIR}\\HCT.exe;${HCT_DIR}\\lib\\*;${COMMONS_CLI}`
  const out = await run(JAVA, ['-cp', cp, 'com.hobart.hct.MainFrm', '-a', 'SEND_HOBART_FILE', '-i', ip, '-f', htPath], 120000)
  const m = out.match(/(\d+)\s+records were sent successfully/i)
  return { ok: !!m, records: m ? Number(m[1]) : 0, raw: out }
}

async function sendStep(ip) {
  if (!ip || !cfg.scales.includes(ip)) {
    console.log(`Give one scale: ${cfg.scales.join(', ')}`)
    process.exit(1)
  }
  for (const f of SEND_FILES) {
    const p = join(HERE, f.file)
    if (!existsSync(p)) { console.log(`STOPPED: ${f.file} is missing from this folder. Nothing was sent.`); process.exit(1) }
    const h = createHash('sha256').update(readFileSync(p)).digest('hex')
    if (h !== f.sha256) { console.log(`STOPPED: ${f.file} is not the file Claude built (checksum differs). Nothing was sent.`); process.exit(1) }
  }
  if (!(await checkPort(ip))) { console.log(`STOPPED: ${ip} is asleep or off. Wake it and run again. Nothing was sent.`); process.exit(1) }

  const dir = join(HERE, `verify-${ip.split('.').pop()}-${stampNow()}`)
  mkdirSync(dir, { recursive: true })
  const lines = []
  const log = (s = '') => { console.log(s); lines.push(s) }
  const save = () => writeFileSync(join(dir, 'result.txt'), lines.join('\r\n'))
  const ours = parseFile(join(HERE, 'label-425.ht'))[0]

  log(`=== ${ip}: send My Green Earth format 425 ===`)
  log('Reading labels first...')
  log(await hctRead('READ_ALL_LABELS', ip, join(dir, 'labels_before.ht')))
  const before = parseFile(join(dir, 'labels_before.ht'))
  const src = labelByNumber(before, 415)
  if (!before.length || !src) { log('STOPPED: could not read the labels or 415 is missing. Nothing was sent.'); save(); process.exit(1) }
  const existing = labelByNumber(before, 425)
  if (existing && fieldOf(existing, 'rs') !== fieldOf(ours, 'rs')) {
    log('STOPPED: this scale already has a different format 425. Nothing was sent. Send this folder to Claude.'); save(); process.exit(1)
  }

  for (const f of SEND_FILES) {
    log(`Sending ${f.file}...`)
    const r = await hctSend(ip, join(HERE, f.file))
    log(r.raw)
    if (!r.ok) { log(`STOPPED: ${f.file} did not report success. Send this folder to Claude.`); save(); process.exit(1) }
  }

  log('Reading back to check...')
  log(await hctRead('READ_ALL_LABELS', ip, join(dir, 'labels_after.ht')))
  log(await hctRead('READ_ALL_GRAPHICS', ip, join(dir, 'graphics_after.ht')))
  const after = parseFile(join(dir, 'labels_after.ht'))
  const gAfter = parseFile(join(dir, 'graphics_after.ht'))
  const got425 = labelByNumber(after, 425)
  const same415 = labelByNumber(after, 415)
  const checks = [
    ['format 425 is on the scale', !!got425 && fieldOf(got425, 'rs') === fieldOf(ours, 'rs')],
    ['format 415 is unchanged', !!same415 && fieldOf(same415, 'rs') === fieldOf(src, 'rs')],
    ['new graphic is on the scale', gAfter.some((g) => fieldOf(g, 'FN') === NEW_GRAPHIC)],
    ['label count went up by at most one', after.length <= before.length + 1 && after.length >= before.length],
  ]
  for (const [what, ok] of checks) log(`  ${ok ? 'OK  ' : 'FAIL'}  ${what}`)
  const allOk = checks.every(([, ok]) => ok)
  log(allOk ? `\nDONE on ${ip}. No item prints on 425 yet. Do the test print next.` : `\nSomething did not check out on ${ip}. Send this folder to Claude.`)
  save()
  console.log(`\nSaved to ${dir}`)
}

async function main() {
  const [cmd, onlyIp] = process.argv.slice(2)
  if (cmd === 'send') return sendStep(onlyIp)
  if (cmd !== 'read') {
    console.log('usage: node label-copy.mjs read [ip]   |   node label-copy.mjs send <ip>')
    process.exit(1)
  }
  const scales = onlyIp ? [onlyIp] : cfg.scales
  const d = new Date()
  const stamp = stampNow(d)
  const dir = join(HERE, `backup-scales-${stamp}`)
  mkdirSync(dir, { recursive: true })
  const lines = [`Cowboy Meats label read · ${d.toLocaleString()} · READ ONLY, nothing sent to any scale`, '']
  const log = (s = '') => { console.log(s); lines.push(s) }
  const rawLog = []

  for (const ip of scales) {
    log(`=== ${ip} ===`)
    if (!(await checkPort(ip))) { log('  asleep/off: skipped. Wake it and run again for this scale.'); log(); continue }
    const tail = ip.split('.').pop()
    const files = {
      labels: join(dir, `labels_${tail}.ht`),
      graphics: join(dir, `graphics_${tail}.ht`),
      plus: join(dir, `plus_${tail}.ht`),
    }
    rawLog.push(`--- ${ip} READ_ALL_LABELS ---`, await hctRead('READ_ALL_LABELS', ip, files.labels))
    rawLog.push(`--- ${ip} READ_ALL_GRAPHICS ---`, await hctRead('READ_ALL_GRAPHICS', ip, files.graphics))
    rawLog.push(`--- ${ip} read-plus ---`, await readPlus(ip, files.plus))
    for (const [k, p] of Object.entries(files)) log(`  ${k.padEnd(8)} ${size(p) ? `${size(p)} bytes` : 'FAILED (no file; see hct-output.txt)'}`)

    const labels = parseFile(files.labels)
    const graphics = parseFile(files.graphics)
    const plus = parseFile(files.plus)
    const types = (rs) => [...new Set(rs.map((r) => r.type))].join(', ') || 'none'
    log(`  label records: ${labels.length} (${types(labels)})`)
    log(`  graphic records: ${graphics.length} (${types(graphics)})`)
    log(`  PLU records: ${plus.length} (${types(plus)})`)

    const fmts = labels.filter((r) => r.type === 'RT9C')
    const numbers = new Set(fmts.map(formatNumber).filter(Boolean))
    log(`  formats on scale: ${[...numbers].sort((a, b) => a - b).join(', ') || '(no LT_ names found; see records)'}`)
    const free = []
    for (let n = TARGET_RANGE[0]; n <= TARGET_RANGE[1]; n++) if (!numbers.has(String(n))) free.push(n)
    log(`  ${TARGET_RANGE[0]}-${TARGET_RANGE[1]} not on this scale: ${free.join(', ')}`)

    const src = fmts.find((r) => formatNumber(r) === SOURCE_FORMAT)
    if (src) {
      log(`  --- format ${SOURCE_FORMAT} in full ---`)
      log(recordText(src, 400).replace(/^/gm, '  '))
    } else {
      log(`  format ${SOURCE_FORMAT}: NOT FOUND by LT_ name on this scale`)
      const hits = fmts.filter((r) => r.fields.some(([, v]) => v === SOURCE_FORMAT))
      for (const h of hits) log(recordText(h, 400).replace(/^/gm, '  '))
    }
    for (const f of fmts.filter((r) => mentions(r, /natural/i))) log(`  "natural" appears in format ${formatNumber(f) ?? '?'}`)
    const bc = fmts.filter((r) => mentions(r, /barcode|upc|bar_?code/i)).map((r) => formatNumber(r) ?? '?')
    log(`  formats mentioning a barcode by name: ${bc.join(', ') || 'none by name (check records)'}`)

    const on415 = plus.filter((r) => r.type === 'RT89' && r.fields.some(([k, v]) => k === 'l1' && v === SOURCE_FORMAT))
    log(`  PLUs printing on ${SOURCE_FORMAT}: ${on415.length}`)
    for (const r of on415) {
      const f = Object.fromEntries(r.fields)
      log(`    ${f['p#']}  ${show(String(f.dt ?? '').split('\n')[0], 60)}`)
    }
    log(`  graphics (name-like fields):`)
    for (const g of graphics) {
      const short = g.fields.filter(([, v]) => v.length <= 60).map(([k, v]) => `${k}=${show(v, 60)}`).join('  ')
      const long = g.fields.filter(([, v]) => v.length > 60).map(([k, v]) => `${k}:${v.length}ch`).join(' ')
      log(`    ${g.type}  ${short}${long ? `  [${long}]` : ''}`)
    }
    log()
  }

  writeFileSync(join(dir, 'summary.txt'), lines.join('\r\n'))
  writeFileSync(join(dir, 'hct-output.txt'), rawLog.join('\r\n'))
  console.log(`\nSaved to ${dir}`)
  console.log('Nothing was sent to the scales. Zip this folder and send it to Claude.')
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1) })
