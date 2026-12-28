'use client'
// Dragging a booking to another day on the Harvest Calendar, with a mouse or a
// finger (Charlie, 2026-12-26). Pointer events rather than the browser's own
// drag and drop, which is unreliable on the shop iPads.
//
//   - Mouse: press and move.
//   - Touch on a "grip" (touch-action: none): drags straight away.
//   - Touch anywhere else on a source: press and hold a moment first, so a
//     swipe still scrolls the page.
//   - Days are any element with data-day="YYYY-MM-DD". Elements with
//     data-cal-step="-1|1" turn the month when the booking is held over them.
//   - Near the top or bottom of the screen the page scrolls by itself.
//   - Escape, or letting go anywhere that isn't a day, cancels.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HarvestAppointment } from '@/lib/types'

const HOLD_MS    = 280   // touch: press and hold before a drag starts
const SLOP_TOUCH = 10    // px a finger may drift during the hold
const SLOP_MOUSE = 5
const EDGE       = 70    // px from the top/bottom where the page scrolls
const STEP_MS    = 700   // held over a month arrow this long, turn the page

interface Press {
  appt: HarvestAppointment
  el: HTMLElement
  pointerId: number
  touch: boolean
  grip: boolean
  startX: number; startY: number
  x: number; y: number
  active: boolean
  hold?: ReturnType<typeof setTimeout>
  raf?: number
  step?: { dir: number; at: number }
}

export interface BookingDrag {
  /** The booking in hand, or null. */
  dragging: HarvestAppointment | null
  /** The day under it, or null. */
  over: string | null
  /** Put on the floating label that follows the pointer. */
  ghostRef: React.RefObject<HTMLDivElement | null>
  /** Spread on anything a booking can be picked up by. */
  source: (a: HarvestAppointment, opts?: { grip?: boolean }) => {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => void
    onContextMenu: (e: React.MouseEvent) => void
    onDragStart:   (e: React.DragEvent) => void
    style: React.CSSProperties
  }
}

export function useBookingDrag({ onDrop, onStepMonth }: {
  onDrop:      (a: HarvestAppointment, date: string) => void
  onStepMonth: (dir: number) => void
}): BookingDrag {
  const [dragging, setDragging] = useState<HarvestAppointment | null>(null)
  const [over,     setOver]     = useState<string | null>(null)
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const press    = useRef<Press | null>(null)
  const cleanup  = useRef<(() => void) | null>(null)
  // Always the newest callbacks, without restarting a drag in progress.
  const cb = useRef({ onDrop, onStepMonth })
  useEffect(() => { cb.current = { onDrop, onStepMonth } })

  // iOS decides whether a touch may scroll from listeners that exist before it
  // starts, so this one is always on and only acts during a drag.
  useEffect(() => {
    const stop = (e: TouchEvent) => { if (press.current?.active && e.cancelable) e.preventDefault() }
    document.addEventListener('touchmove', stop, { passive: false })
    return () => { document.removeEventListener('touchmove', stop); cleanup.current?.() }
  }, [])

  const start = useCallback((e: React.PointerEvent<HTMLElement>, appt: HarvestAppointment, grip: boolean) => {
    if (press.current || !e.isPrimary || e.button !== 0) return
    const touch = e.pointerType !== 'mouse'
    const p: Press = {
      appt, el: e.currentTarget, pointerId: e.pointerId, touch, grip,
      startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, active: false,
    }
    press.current = p

    const dayAt = () => {
      const hit = document.elementFromPoint(p.x, p.y)
      const step = hit?.closest<HTMLElement>('[data-cal-step]')
      const dir  = step ? Number(step.dataset.calStep) : 0
      if (!dir) p.step = undefined
      else if (p.step?.dir !== dir) p.step = { dir, at: performance.now() + STEP_MS }
      return hit?.closest<HTMLElement>('[data-day]')?.dataset.day ?? null
    }
    const place = () => {
      const g = ghostRef.current
      if (g) g.style.transform = `translate(${p.x + 12}px, ${p.y + (p.touch ? -46 : 12)}px)`
    }
    const tick = () => {
      if (!p.active) return
      if (p.y < EDGE) window.scrollBy(0, -Math.ceil((EDGE - p.y) / 5))
      else if (p.y > window.innerHeight - EDGE) window.scrollBy(0, Math.ceil((p.y - window.innerHeight + EDGE) / 5))
      setOver(dayAt())
      if (p.step && performance.now() > p.step.at) {
        p.step.at = performance.now() + STEP_MS
        cb.current.onStepMonth(p.step.dir)
      }
      place()
      p.raf = requestAnimationFrame(tick)
    }
    const begin = () => {
      if (p.active || press.current !== p) return
      p.active = true
      // A finger's events are tied to what it first touched, which disappears
      // when the month turns. Let go of that tie.
      try { p.el.releasePointerCapture(p.pointerId) } catch { /* not captured */ }
      setDragging(appt)
      p.raf = requestAnimationFrame(tick)
    }
    const end = (drop: boolean) => {
      const wasActive = p.active
      const day = wasActive && drop ? dayAt() : null
      cleanup.current?.()
      if (wasActive) {
        // The click that follows a drag must not also open the day.
        const swallow = (c: MouseEvent) => { c.stopPropagation(); c.preventDefault() }
        window.addEventListener('click', swallow, { capture: true, once: true })
        setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 60)
      }
      if (day && day !== appt.harvest_date) cb.current.onDrop(appt, day)
    }

    const move = (m: PointerEvent) => {
      if (m.pointerId !== p.pointerId) return
      p.x = m.clientX; p.y = m.clientY
      if (p.active) return
      const far = Math.hypot(p.x - p.startX, p.y - p.startY)
      if (p.touch && !p.grip) { if (far > SLOP_TOUCH) end(false) }   // a swipe: let it scroll
      else if (far > SLOP_MOUSE) begin()
    }
    const up     = (m: PointerEvent) => { if (m.pointerId === p.pointerId) { p.x = m.clientX; p.y = m.clientY; end(true) } }
    const cancel = (m: PointerEvent) => { if (m.pointerId === p.pointerId) end(false) }
    const key    = (k: KeyboardEvent) => { if (k.key === 'Escape') end(false) }
    const touchStop = (t: TouchEvent) => { if (p.active && t.cancelable) t.preventDefault() }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', key)
    p.el.addEventListener('touchmove', touchStop, { passive: false })
    if (touch && !grip) p.hold = setTimeout(begin, HOLD_MS)

    cleanup.current = () => {
      clearTimeout(p.hold)
      if (p.raf) cancelAnimationFrame(p.raf)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', key)
      p.el.removeEventListener('touchmove', touchStop)
      p.active = false
      press.current = null
      cleanup.current = null
      setDragging(null); setOver(null)
    }
  }, [])

  const source = useCallback((a: HarvestAppointment, opts?: { grip?: boolean }) => ({
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => start(e, a, !!opts?.grip),
    // A long press on a tablet must pick the booking up, not open a menu.
    onContextMenu: (e: React.MouseEvent) => { if (press.current?.touch) e.preventDefault() },
    onDragStart:   (e: React.DragEvent) => e.preventDefault(),
    style: {
      cursor: 'grab', userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none',
      ...(opts?.grip ? { touchAction: 'none' } : {}),
    } as React.CSSProperties,
  }), [start])

  return { dragging, over, ghostRef, source }
}
