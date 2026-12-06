'use client'

import { useEffect, useRef } from 'react'
import JsBarcode from 'jsbarcode'

// A Code 128 barcode drawn as SVG. Used for invoice numbers the front desk
// scans into the Clover Orders search: a scanner types like a keyboard, so the
// barcode carries plain text (e.g. "3067C") and the search filters to the
// order titled "NAME — INV 3067C". It never maps to an inventory item.
//
// Scanners need black on white whatever the app theme, so colors are fixed.
export default function Barcode({ value, height = 56 }: { value: string; height?: number }) {
  const ref = useRef<SVGSVGElement>(null)
  useEffect(() => {
    if (!ref.current) return
    JsBarcode(ref.current, value, {
      format: 'CODE128',
      displayValue: false,
      width: 2,
      height,
      margin: 8,
      lineColor: '#000',
      background: '#fff',
    })
  }, [value, height])
  return <svg ref={ref} aria-label={`Barcode ${value}`} />
}
