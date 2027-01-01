import { makeCode39Barcode, julianYYDDD, LabelFlags, DEFAULT_FLAGS, LabelAnimal, BoxRecord, BoxScan, USDA_EST_NUMBER, marksInspection, LabelRoll, rollFrameCSS, rollPrintScript } from './label'

// Work-in-progress tag — rides with the box from the processing room to value
// add. Replaces the handwritten WIP sheet (WEIGHT / CUSTOMER / INTENT / LABEL /
// BATCH), so the things that get lost in handwriting print big: whose product
// it is, what it is supposed to become, and what inspection it came out under.

export interface WIPTagData {
  customer:          string
  keepSeparate:      boolean          // a named customer's own animal, not shelf stock
  sourceDescription: string | null    // what's in the box now — "Trim"
  intent:            string           // what it becomes — "Make snack sticks"
  labelAs:           string | null    // what it gets labeled as when it's done
  weightLbs:         number | null
  assignedTo:        string | null
  date:              string           // ISO date — drives batch + printed date
  code:              string | null    // scannable: box serial or WIP tag code
  notes:             string | null
  items:             { name: string; count: number; weight: number }[]
  producer:          string | null
  // How the intent was reached, when it came off a cut card. A name match is
  // worth showing — it's the one that can pick the wrong customer.
  intentSource?:     string | null
  // The customer's FULL smokehouse order list off the cut card. When they
  // ordered more than one thing (two brat flavors), the tag shows all of them —
  // the intent line says what this box starts, the list says the whole scope,
  // so value add never seasons a single-flavor batch against a two-flavor order
  // (Charlie, 2026-07-30).
  orders?:           { label: string; lbs: number | null; current: boolean }[]
  // The smokehouse load this job cooks in (lib/valueAddLoads.ts). The batch
  // code is what gets read through the house door, so it prints big; the
  // others in the load print small so one tag says what else is in there.
  batchCode?:        string | null
  loadMates?:        string[]
  // Numbered tamper seal on the product, when one was put on.
  sealNumber?:       string | null
  // Why the inspection band is unmarked, when it is — so the crew knows the
  // fix (pick the level on the job card) instead of reading it as a verdict.
  inspectionNote?:   string | null
  boxNumber?:        number | null
  // The order leaves on a truck — prints the same boxed T as the box label.
  transport?:        boolean
}

export interface WIPJob {
  id:                 string
  tag_code:           string | null
  customer_name:      string | null
  source_description: string | null
  job_type:           string
  description:        string | null
  output_item_name:   string | null
  output_plu:         string | null
  weight_in_lbs:      number | null
  assigned_to:        string | null
  requested_date:     string
  notes:              string | null
  seal_number?:       string | null
  load?:              { batch_code: string } | null
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))

const JOB_TYPE_WORDS: Record<string, string> = {
  smokehouse: 'Smokehouse',
  patties:    'Patties',
  sausage:    'Sausage',
  other:      'Value Add',
}

// A box is work-in-progress when the crew says so on the box itself. Deliberately
// no bare "VA" — the recipient field often holds a customer name, and a wrong
// match here prints a WIP tag on somebody's finished box.
const WIP_LABEL_RE = /\b(wip|work in progress|value ?add)\b/i
const WIP_MARKERS  = new RegExp(WIP_LABEL_RE.source, 'gi')

export function isWIPBoxLabel(boxLabel?: string | null): boolean {
  return WIP_LABEL_RE.test(boxLabel || '')
}

// "WIP — snack sticks" → "snack sticks": the marker off, the intent left.
export const boxLabelText = (boxLabel?: string | null) =>
  (boxLabel || '').trim().replace(WIP_MARKERS, '').replace(/^[\s—–\-:·]+|[\s—–\-:·]+$/g, '').trim()

// The intent the crew typed on the box, or null. Only a label carrying the WIP
// marker is one: a bare name in that field ("JAMIE ULRICH", "BOX A") says who
// the box is for, not what it becomes.
export function crewIntent(boxLabel?: string | null): string | null {
  return isWIPBoxLabel(boxLabel) ? boxLabelText(boxLabel) || null : null
}

// The intent line is the whole point of the tag — "make sticks", "make jerky".
export function wipIntent(job: WIPJob): string {
  const typed = (job.description || '').trim()
  if (typed) return typed
  return JOB_TYPE_WORDS[job.job_type] ?? 'Value Add'
}

// ── Adapters ──────────────────────────────────────────────────────────────────

export function wipDataFromJob(job: WIPJob, extra: { loadMates?: string[]; inspectionNote?: string | null; transport?: boolean } = {}): WIPTagData {
  const customer = (job.customer_name || '').trim()
  return {
    batchCode:         job.load?.batch_code ?? null,
    sealNumber:        job.seal_number ?? null,
    loadMates:         extra.loadMates ?? [],
    inspectionNote:    extra.inspectionNote ?? null,
    transport:         extra.transport ?? false,
    customer:          customer || 'CMC SHELF STOCK',
    keepSeparate:      !!customer,
    sourceDescription: job.source_description,
    intent:            wipIntent(job),
    labelAs:           [job.output_item_name, job.output_plu ? `(${job.output_plu})` : ''].filter(Boolean).join(' ').trim() || null,
    weightLbs:         job.weight_in_lbs,
    assignedTo:        job.assigned_to,
    date:              job.requested_date,
    code:              job.tag_code,
    notes:             job.notes,
    items:             [],
    producer:          null,
  }
}

// A box headed to value add: the box recipient field carries the intent, the
// box serial is already a scannable code, and the scans say what's inside.
export function wipDataFromBox(box: BoxRecord, scans: BoxScan[], animal?: LabelAnimal, intentOverride?: string | null): WIPTagData {
  const grouped: Record<string, { count: number; weight: number }> = {}
  for (const s of scans) {
    const key = s.item_name || s.plu_number || 'Unknown'
    if (!grouped[key]) grouped[key] = { count: 0, weight: 0 }
    grouped[key].count  += s.quantity ?? 1
    grouped[key].weight += Number(s.weight_lbs) || 0
  }
  const items = Object.entries(grouped)
    .map(([name, v]) => ({ name, count: v.count, weight: v.weight }))
    .sort((a, b) => b.weight - a.weight)

  // The WIP marker comes off the recipient field so the intent reads clean.
  const intent = boxLabelText(box.box_label)

  // Verbatim — the crew's own session name, weight and all (see nameCarriesWeight).
  const customer = (box.customer_name || '').trim()
  const isStock  = /^cmc\b/i.test(customer)

  // total_weight_lbs is only written when the box is closed, but a WIP tub gets
  // tagged while it's still open — fall back to what's actually been scanned in
  // so the batch weight is never blank. It's the number the seasoning and the
  // yield both come off of.
  const scanned = items.reduce((sum, i) => sum + i.weight, 0)
  const weight  = box.total_weight_lbs != null && Number(box.total_weight_lbs) > 0
    ? Number(box.total_weight_lbs)
    : (scanned > 0 ? scanned : null)

  return {
    customer:          customer || 'CMC',
    boxNumber:         box.box_number,
    keepSeparate:      !isStock,
    sourceDescription: items.length === 1 ? items[0].name : (items.length > 1 ? `${items.length} items` : null),
    // A resolved order off the cut card beats whatever was scribbled on the box.
    intent:            (intentOverride || '').trim() || intent || 'Value Add',
    labelAs:           null,
    weightLbs:         weight,
    assignedTo:        null,
    date:              box.pack_date,
    code:              box.serial_number ?? null,
    notes:             box.notes || null,
    items,
    producer:          animal?.producer ?? null,
  }
}

// ── Tag ───────────────────────────────────────────────────────────────────────

export function generateWIPLabel(data: WIPTagData, flags: LabelFlags = DEFAULT_FLAGS, roll: LabelRoll = '4in'): string {
  const julian  = julianYYDDD(data.date)
  const dateStr = new Date(data.date + 'T12:00:00').toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' })
  const weight  = data.weightLbs != null ? `${Number(data.weightLbs).toFixed(1)} lb` : '__________'

  const row = (k: string, v: string | null) =>
    v ? `<div class="row"><span class="k">${k}</span><span class="v">${esc(v)}</span></div>` : ''

  // What inspection this came out of the processing room under. Custom-exempt
  // product can never carry the mark and must read NOT FOR SALE — printing it
  // as a band, not just the small bug, so nobody has to squint at a tub. Retail
  // exempt falls through to the unmarked band the same way (see marksInspection).
  const inspection = flags.not_for_sale
    ? `<div class="insp nfs">NOT FOR SALE &middot; CUSTOM EXEMPT</div>`
    : marksInspection(flags)
      ? `<div class="insp usda">
           <img class="bug" src="/usda-legend.png" alt="USDA Inspected">
           <span>USDA INSPECTED &middot; EST. ${esc(USDA_EST_NUMBER)}</span>
         </div>`
      : `<div class="insp plain">INSPECTION NOT MARKED</div>`

  const exemptHTML = flags.retail_exempt ? `<div class="exempt">RETAIL EXEMPT</div>` : ''

  // Multiple orders share the big bordered INTENT box, each as its own bold
  // line — same weight as a single intent, not a fine-print list (Charlie,
  // 2026-07-30). The arrow marks the order this box starts.
  const orders   = data.orders ?? []
  // Is one of these orders the one THIS box starts? When nothing could decide,
  // the intent box keeps the crew's own words and the orders print below as
  // scope instead — a guessed intent gets the wrong thing made.
  const assigned = orders.some(o => o.current)
  const multiOrders = orders.length > 1 && assigned
  const intentHTML = multiOrders
    ? `<div class="intent multi">${orders.map(o =>
        `<div class="iline">${o.current ? '&#9656; ' : ''}${esc(o.label).toUpperCase()}${o.lbs != null ? ` &middot; ${o.lbs} LB` : ''}</div>`
      ).join('')}</div>`
    : `<div class="intent">${esc(data.intent).toUpperCase()}</div>`

  // Everything this animal owes value add, when this box hasn't been tied to one
  // of them. Without it a tub of round or a mixed box printed no value-add at
  // all and the smokehouse never heard about the order (Jill, 2026-08-20).
  const scopeHTML = !assigned && orders.length
    ? `<div class="scope-k">THIS ANIMAL&rsquo;S VALUE ADD</div>
       <div class="scope">${orders.map(o =>
         `<div class="sline">${esc(o.label).toUpperCase()}${o.lbs != null ? ` &middot; ${o.lbs} LB` : ''}</div>`
       ).join('')}</div>`
    : ''

  const itemRows = data.items.length > 0
    ? `<hr><div class="items">${data.items.map(i =>
        `<div class="item"><span><b>(${i.count})</b> ${esc(i.name)}</span><span>${i.weight.toFixed(2)} lb</span></div>`
      ).join('')}</div>`
    : ''

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>WIP Tag — ${esc(data.customer)} ${esc(data.intent)}</title>
<style>
  ${rollFrameCSS(roll)}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Arial, sans-serif; color: #000; background: #fff; }
  .logo    { display: block; width: 100%; max-width: 2.6in; height: auto; margin: 0 auto 2px; }
  .title   { font-size: 17pt; font-weight: bold; text-align: center; letter-spacing: 0.06em;
             border: 2.5px solid #000; border-radius: 3px; padding: 2px 0; margin-bottom: 4px; }
  .cust    { font-size: 20pt; font-weight: bold; text-align: center; line-height: 1.05; }
  .keepsep { font-size: 9pt; font-weight: bold; text-align: center; letter-spacing: 0.06em;
             border: 1.5px solid #000; padding: 1px 0; margin: 2px 0; }
  .producer{ font-family: 'Arial Narrow', Arial, sans-serif; font-size: 10pt; text-align: center; }
  /* T and V sit where they do on the box label (lib/label.ts): T far left, V
     beside it, and the V keeps its place when there is no T. */
  .boxrow  { position: relative; min-height: 0.57in; padding-left: 1.2in; margin: 3px 0; text-align: center;
             display: flex; flex-direction: column; justify-content: center; }
  .tmark   { position: absolute; left: 0; top: 50%; transform: translateY(-50%); width: 0.55in; height: 0.55in;
             border: 3px solid #000; border-radius: 3px; display: flex; align-items: center; justify-content: center;
             font-family: 'Arial Black', Arial, sans-serif; font-size: 30pt; font-weight: 900; line-height: 1; }
  .tmark.v { left: 0.6in; }
  .bx      { font-size: 15pt; font-weight: bold; line-height: 1; }
  .bx b    { font-size: 26pt; }
  .intent-k{ font-size: 8.5pt; font-weight: bold; letter-spacing: 0.14em; text-align: center; margin-top: 2px; }
  /* Scope block — what the animal owes value add when this tub isn't tied to
     one order. Quieter than INTENT so it never reads as the instruction. */
  .scope-k { font-size: 8pt; font-weight: bold; letter-spacing: 0.12em; text-align: center; margin-top: 1px; }
  .scope   { border: 1.5px dashed #000; border-radius: 3px; padding: 2px 4px; margin-bottom: 3px; }
  .sline   { font-size: 12pt; font-weight: bold; text-align: center; line-height: 1.15; }
  .intent  { font-size: 19pt; font-weight: bold; text-align: center; line-height: 1.1;
             border: 2px solid #000; border-radius: 3px; padding: 3px 4px; margin-bottom: 3px; }
  /* Inspection band — the level this came out of the processing room under. */
  .insp    { display: flex; align-items: center; justify-content: center; gap: 5px;
             border: 2px solid #000; border-radius: 3px; padding: 2px 4px; margin: 3px 0;
             font-size: 10.5pt; font-weight: bold; letter-spacing: 0.04em; text-align: center; }
  .insp .bug { width: 0.42in; height: auto; display: block; }
  .insp.nfs  { font-size: 12pt; letter-spacing: 0.06em; }
  .insp.plain{ font-weight: normal; font-style: italic; }
  .exempt  { text-align: center; font-size: 8pt; font-weight: bold; border: 1px solid #000;
             border-radius: 2px; padding: 1px 4px; display: inline-block; letter-spacing: 0.06em; }
  hr       { border: none; border-top: 1px solid #000; margin: 4px 0; }
  .row     { display: flex; align-items: baseline; font-size: 11.5pt; padding: 1.5px 0; }
  .k       { font-family: 'Arial Narrow', Arial, sans-serif; font-weight: bold;
             letter-spacing: 0.08em; width: 1.05in; flex-shrink: 0; }
  .v       { font-weight: bold; flex: 1; border-bottom: 1px solid #000; min-height: 15px; }
  .item    { display: flex; justify-content: space-between; align-items: baseline;
             font-family: 'Arial Narrow', Arial, sans-serif; font-size: 10.5pt; padding: 0.5px 0; }
  .srcnote { font-family: 'Arial Narrow', Arial, sans-serif; font-size: 7.5pt; text-align: center;
             font-style: italic; margin: -1px 0 3px; }
  /* Two-plus orders: same bordered box, one bold line each. Slightly smaller
     than a lone intent so two full flavor names still land on a 3.7in tag. */
  .intent.multi { font-size: 14pt; }
  .intent .iline { padding: 1px 0; }
  .intent .iline + .iline { border-top: 1px solid #000; }
  .batch   { text-align: center; font-size: 10pt; margin-top: 3px; }
  .batch b { font-family: monospace; letter-spacing: 0.1em; font-size: 12pt; }
  /* The load's batch code — read through the smokehouse door, so it is the
     one line on the tag sized like the customer name. */
  .batchbox { display: flex; align-items: baseline; justify-content: center; gap: 8px;
             border: 2.5px solid #000; border-radius: 3px; padding: 2px 4px; margin-top: 4px; }
  .batchbox .bk { font-size: 9pt; font-weight: bold; letter-spacing: 0.14em; }
  .batchbox .bc { font-family: monospace; font-size: 22pt; font-weight: bold; letter-spacing: 0.08em; }
  .mates   { font-family: 'Arial Narrow', Arial, sans-serif; font-size: 8pt; text-align: center; margin-top: 2px; }
  .mates .k2 { font-weight: bold; letter-spacing: 0.1em; }
  .barcode { text-align: center; margin: 3px 0 1px; }
  .barcode svg { max-width: 100%; height: auto; display: block; margin: 0 auto; }
  .code    { text-align: center; font-size: 10pt; font-family: monospace; letter-spacing: 0.12em; font-weight: bold; }
  .foot    { font-family: 'Arial Narrow', Arial, sans-serif; font-size: 8.5pt; text-align: center; margin-top: 3px; }
${roll !== '62mm' ? '' : `
  /* ── Brother 62mm roll ──────────────────────────────────────────────────
     Charlie, 2026-10-26: the tag goes into the house on a 2.5in plastic hang
     tag, so the whole thing has to land inside 5in of roll. INTENT, the
     inspection band and the batch code give up the least; everything else
     tightens, and the FROM/WEIGHT/LABEL/FOR rows go back beside a short key
     rather than stacking — a stacked row costs a line each. */
  .logo    { max-width: 1.15in; margin-bottom: 1px; }
  .title   { font-size: 11pt; padding: 1px 0; margin-bottom: 2px; }
  .cust    { font-size: 14pt; line-height: 1; }
  .keepsep { font-size: 7.5pt; padding: 0; margin: 1px 0; }
  .producer{ font-size: 8.5pt; }
  /* One short line, letters and box number together: this tag has 5in. */
  .boxrow  { min-height: 0.36in; padding-left: 0.78in; margin: 2px 0; }
  .tmark   { width: 0.35in; height: 0.35in; border-width: 2px; font-size: 18pt; }
  .tmark.v { left: 0.39in; }
  .bx      { font-size: 11pt; }
  .bx b    { font-size: 18pt; }
  .intent-k{ font-size: 7.5pt; margin-top: 1px; }
  .intent  { font-size: 14pt; padding: 2px 3px; margin-bottom: 2px; }
  .intent.multi { font-size: 11pt; }
  .scope-k { font-size: 7pt; }
  .sline   { font-size: 9.5pt; }
  .insp    { font-size: 8.5pt; gap: 4px; margin: 2px 0; padding: 1px 3px; }
  .insp .bug { width: 0.32in; }
  .insp.nfs  { font-size: 9.5pt; }
  .srcnote { font-size: 7pt; margin: 0 0 2px; }
  .row     { font-size: 9.5pt; padding: 1px 0; }
  .k       { width: 0.6in; font-size: 7.5pt; letter-spacing: 0.06em; }
  .v       { min-height: 13px; }
  .item    { font-size: 9pt; }
  .batchbox { margin-top: 2px; padding: 1px 3px; gap: 6px; }
  .batchbox .bk { font-size: 8pt; }
  .batchbox .bc { font-size: 16pt; }
  .batch   { font-size: 8.5pt; margin-top: 1px; }
  .batch b { font-size: 10pt; }
  /* Two lines at most: the names are a hint, the batch code is the record. */
  .mates   { font-size: 7pt; line-height: 1.15; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .barcode { margin: 2px 0 0; }
  /* Squeezed to 2.2in the barcode would come out 0.3in tall. Bar WIDTHS are
     still above the reader's floor; the height isn't, so stretch it back —
     !important because makeCode39Barcode carries height:auto inline, and it is
     shared with surfaces (game tag, PLU book) that still want that. */
  .barcode svg { width: 100% !important; height: 0.5in !important; }
  .code    { font-size: 8.5pt; }
  .foot    { font-size: 7.5pt; margin-top: 2px; }
`}
</style>
</head>
<body>
  <img class="logo" src="/cmc-logo.png" alt="Cowboy Meat Co">
  <div class="title">WORK IN PROGRESS</div>

  <div class="cust">${esc(data.customer).toUpperCase()}</div>
  ${data.keepSeparate ? `<div class="keepsep">CUSTOMER PRODUCT — KEEP SEPARATE</div>` : ''}
  ${data.producer ? `<div class="producer">Producer: <b>${esc(data.producer)}</b></div>` : ''}
  ${exemptHTML ? `<div style="text-align:center">${exemptHTML}</div>` : ''}

  <div class="boxrow">
    ${data.transport ? `<div class="tmark">T</div>` : ''}<div class="tmark v">V</div>
    ${data.boxNumber != null ? `<div class="bx">Box <b>${data.boxNumber}</b></div>` : ''}
  </div>

  <div class="intent-k">INTENT</div>
  ${intentHTML}
  ${scopeHTML}
  ${data.intentSource === 'name'
    ? `<div class="srcnote">from cut card matched by name — check it's the right customer</div>`
    : data.intentSource === 'name-multi'
      ? `<div class="srcnote">this customer has more than one cut card — every order from all of them is listed; check which animal this is</div>`
      : data.intentSource
        ? `<div class="srcnote">from ${esc(data.intentSource)}-linked cut card</div>`
        : ''}

  ${inspection}
  ${data.inspectionNote && !flags.not_for_sale && !marksInspection(flags)
    ? `<div class="srcnote">${esc(data.inspectionNote)}</div>` : ''}

  ${row('FROM:',   data.sourceDescription)}
  ${row('WEIGHT:', weight)}
  ${row('LABEL:',  data.labelAs)}
  ${row('FOR:',    data.assignedTo)}

  ${itemRows}

  ${data.batchCode
    ? `<div class="batchbox"><span class="bk">BATCH</span><span class="bc">${esc(data.batchCode)}</span></div>
  <div class="batch">${dateStr}${data.sealNumber ? ` &nbsp;&middot;&nbsp; SEAL <b>${esc(data.sealNumber)}</b>` : ''}</div>`
    : `<div class="batch">BATCH <b>${julian}</b> &nbsp;&middot;&nbsp; ${dateStr}${data.sealNumber ? ` &nbsp;&middot;&nbsp; SEAL <b>${esc(data.sealNumber)}</b>` : ''}</div>`}
  ${data.loadMates?.length
    ? `<div class="mates"><span class="k2">IN THE HOUSE WITH</span> ${data.loadMates.map(m => esc(m)).join(' &middot; ')}</div>` : ''}

  ${data.code ? `<div class="barcode">${makeCode39Barcode(data.code)}</div>
  <div class="code">${esc(data.code)}</div>` : ''}

  ${data.notes ? `<hr><div class="foot">${esc(data.notes)}</div>` : ''}
  ${rollPrintScript(roll)}
</body>
</html>`
}
