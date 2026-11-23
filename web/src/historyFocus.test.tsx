import { createRef, type RefObject } from 'preact'
import { LocationProvider } from 'preact-iso'
import { render } from '@testing-library/preact'
import { expect, it } from 'vitest'
import { useEntryFocus } from './historyFocus'

function View({ view }: { view: RefObject<HTMLElement> }) {
  useEntryFocus(view)
  return <main ref={view} />
}

function showing(view = createRef<HTMLElement>()) {
  return <LocationProvider><View view={view} /></LocationProvider>
}

it('can show the same entry again without another arrival', () => {
  history.replaceState(null, '', '/first')
  const { rerender } = render(showing())
  const state = history.state
  expect(state.focusKey).toBeTypeOf('string')
  rerender(showing())
  expect(history.state).toEqual(state)
})

it('rejects a stamped entry shown without its arrival', () => {
  history.replaceState(null, '', '/first')
  const { rerender } = render(showing())
  const first = history.state
  history.replaceState(null, '', '/second')
  rerender(showing())
  expect(history.state.focusKey).not.toBe(first.focusKey)
  history.replaceState(first, '', '/first')
  expect(() => rerender(showing())).toThrow('An entry shown without its arrival')
})
