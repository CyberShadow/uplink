// A fresh entry gets its focus from the view. Back and Forward give
// back the focus the entry had in its view. An app Back can also give
// back the focus its closing control chose. A view's default focus
// defers to what those arrivals chose.
//
// Each entry is stamped with a key (preact-iso pushes without state).
// The focus is kept by that key, as the id of the focused element.

import { signal } from '@preact/signals'
import type { RefObject } from 'preact'
import { useLayoutEffect } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import { focusShown } from './keymap'
import { rest, resting } from './rest'

/** The focus in each entry's view, or `null` where it rests. */
const focused = new Map<string, string | null>()

export function currentHistoryEntry(): string | undefined {
  const key = (history.state as { focusKey?: string } | null)?.focusKey
  return key?.startsWith(`${performance.timeOrigin}:`) ? key : undefined
}

/** Read while rendering, before the shell stamps the entry. */
export function firstShown(): boolean {
  return currentHistoryEntry() === undefined
}

function focusId(element: EventTarget | null): string | null {
  return element instanceof HTMLElement && element.id !== '' ? element.id : null
}

const record = (element: EventTarget | null) => {
  const key = currentHistoryEntry()
  if (key !== undefined) focused.set(key, focusId(element))
}

function had(key: string): string | null {
  const id = focused.get(key)
  if (id === undefined) throw new Error('A stamped entry has no focus record')
  return id
}

// Taken at popstate for the entry reached and consumed at its showing.
let owed: { key: string; focus: string | null } | undefined
const sameUrlTraversals = signal(0)
let shown: { key: string; url: string } | undefined
type Continuation = (arrived: string) => { url: string; replace: boolean }
type Back = { then: Continuation } | { focus: 'kept' | 'had' }
let inFlight: Back | undefined

function holdInput(event: Event) {
  event.stopImmediatePropagation()
  event.preventDefault()
}

function endTraversal() {
  inFlight = undefined
  window.removeEventListener('click', holdInput, true)
  window.removeEventListener('keydown', holdInput, true)
}

// The router reads the resulting location when it receives popstate.
window.addEventListener('popstate', () => {
  const back = inFlight
  if (back) endTraversal()
  if (back && 'then' in back) {
    const { url, replace } = back.then(location.pathname)
    if (replace) history.replaceState(null, '', url)
    else history.pushState(null, '', url)
    owed = undefined
  } else {
    const key = currentHistoryEntry()
    owed = key === undefined ? undefined : {
      key,
      focus: back?.focus === 'kept' ? focusId(document.activeElement) : had(key),
    }
  }
  // Match preact-iso's popstate URL: it renders on a change only.
  // Native dispatch can render between listeners, so wake the shell
  // here only when the router will leave it alone.
  if (location.pathname + location.search === shown?.url) sameUrlTraversals.value++
}, { capture: true })

export function goBack(back: Back) {
  if (inFlight) throw new Error('History traversal already in flight')
  inFlight = back
  window.addEventListener('click', holdInput, true)
  window.addEventListener('keydown', holdInput, true)
  history.back()
}

/** Entries stamped in this page's life: with its start, a key of its own,
 * among those of pages before it, in the same history. */
let stamped = 0

function stamp() {
  const key = `${performance.timeOrigin}:${stamped++}`
  history.replaceState({ ...history.state, focusKey: key }, '')
  return key
}

/** The target a newly mounted view can position itself at on return. */
export function arrivingFocus(): string | null {
  return owed && owed.key === currentHistoryEntry() ? owed.focus : null
}

/** Changes when history reaches an entry whose URL is already shown. */
export function sameUrlTraversal(): number {
  return sameUrlTraversals.value
}

/** Records the view's focus and gives it back on every return, even at
 * the same path. Runs after the view's own layout effects. */
export function useEntryFocus(view: RefObject<HTMLElement>) {
  const { url } = useLocation()
  const traversal = sameUrlTraversal()
  useLayoutEffect(() => {
    const el = view.current!
    const enter = (event: FocusEvent) => record(event.target)
    const leave = (event: FocusEvent) => {
      if (event.relatedTarget === null) record(null)
    }
    el.addEventListener('focusin', enter)
    el.addEventListener('focusout', leave)
    return () => {
      el.removeEventListener('focusin', enter)
      el.removeEventListener('focusout', leave)
    }
  }, [view])
  useLayoutEffect(() => {
    const key = currentHistoryEntry()
    // An effect replay for the current entry has no new arrival.
    if (key !== undefined && key === shown?.key && owed === undefined) return
    // A programmatic route may commit before Back reaches its entry.
    if (inFlight) endTraversal()
    const due = owed
    owed = undefined
    if (key === undefined) shown = { key: stamp(), url }
    else {
      if (!due || due.key !== key) throw new Error('An entry shown without its arrival')
      shown = { key, url }
      const target = due.focus === null ? null : document.getElementById(due.focus)
      if (target) target.focus({ preventScroll: true })
      else rest()
    }
    if (!view.current!.contains(document.activeElement)) rest()
    record(document.activeElement)
  }, [url, traversal, view])
}

/** The view's default focus, while fresh or where focus still rests. */
export function defaultFocus(element: HTMLElement) {
  if (firstShown() || resting()) focusShown(element)
}

// A new instance cannot interpret focus keys stamped by the old one.
if (import.meta.hot) import.meta.hot.accept(() => location.reload())
