import { h } from 'preact'
import { useLayoutEffect } from 'preact/hooks'
import { render } from '@testing-library/preact'
import { expect, it } from 'vitest'
import { extendableSearch, searchScope, useSearchScope } from './searchScope'

it.each([
  ['alpha OR beta', '(alpha OR beta)'],
  ['alpha\u0085OR(beta)', '(alpha\u0085OR(beta))'],
  ['"alpha \\" OR beta" OR gamma', '("alpha \\" OR beta" OR gamma)'],
  ['alpha or beta', 'alpha or beta'],
  ['subject:"alpha OR beta"', 'subject:"alpha OR beta"'],
  ['"alpha \\\\" ordinary', '"alpha \\\\" ordinary'],
  ['has:(alpha OR beta)', 'has:(alpha OR beta)'],
  ['(alpha OR beta) gamma', '(alpha OR beta) gamma'],
  ['subject:OR alphaORbeta', 'subject:OR alphaORbeta'],
  ['is:mail account:OR label:OR', 'is:mail account:OR label:OR'],
])('makes %s safe to extend', (query, expected) => {
  expect(extendableSearch(query)).toBe(expected)
})

it('publishes the new prefill during the navigation commit', () => {
  const committed: (string | undefined)[] = []
  function View({ query }: { query: string }) {
    useSearchScope(query, true)
    useLayoutEffect(() => {
      committed.push(searchScope()?.query)
    }, [query])
    return null
  }

  const view = render(h(View, { query: 'first' }))
  view.rerender(h(View, { query: 'second' }))
  expect(committed).toEqual(['first', 'second'])
})
