'use client'
// "You have unsaved changes" for a screen that only writes on Save.
//
// Closing the tab or reloading is the browser's own prompt (beforeunload). The
// left-hand menu and the Back button never trigger that, because the app swaps
// pages without unloading, so those two are caught here as well.
import { useEffect } from 'react'

const LEAVE_MSG = 'You have unsaved changes to the cut schedule.\n\nLeave without saving them?'

let unsaved = false

/** True when it is fine to move on: nothing unsaved, or the person said so. */
export function okToLeave(msg: string = LEAVE_MSG): boolean {
  return !unsaved || window.confirm(msg)
}

// The Navigation API: the only way to stop Back inside the app. Chrome and
// Edge have it; where it is missing, Back simply isn't caught.
type NavigateEventLike = Event & { navigationType: string; destination: { sameDocument: boolean } }

export function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    unsaved = dirty
    if (!dirty) return

    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault() }

    // Capture phase on window, so it runs before the link's own handler.
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return
      if (a.href.split('#')[0] === window.location.href.split('#')[0]) return
      if (!okToLeave()) { e.preventDefault(); e.stopPropagation() }
    }

    const onNavigate = (ev: Event) => {
      const e = ev as NavigateEventLike
      if (e.navigationType !== 'traverse' || !e.cancelable || !e.destination.sameDocument) return
      if (!okToLeave()) e.preventDefault()
    }

    const nav = (window as unknown as { navigation?: EventTarget }).navigation
    window.addEventListener('beforeunload', onUnload)
    window.addEventListener('click', onClick, true)
    nav?.addEventListener('navigate', onNavigate)
    return () => {
      unsaved = false
      window.removeEventListener('beforeunload', onUnload)
      window.removeEventListener('click', onClick, true)
      nav?.removeEventListener('navigate', onNavigate)
    }
  }, [dirty])
}
