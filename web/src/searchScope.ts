import { signal } from '@preact/signals'
import { useLayoutEffect } from 'preact/hooks'

// What the current view lists, as a query the search box starts with (SPEC §8.7).
const scope = signal<{ query: string; search: boolean } | null>(null)

export function useSearchScope(query: string | null, search = false) {
  useLayoutEffect(() => {
    scope.value = query === null ? null : { query, search }
    return () => {
      scope.value = null
    }
  }, [query, search])
}

export function searchScope() {
  return scope.value
}

/** Group a search's outer alternatives so appended terms apply to all of them. */
export function extendableSearch(query: string): string {
  let depth = 0
  // The query tokenizer keeps quoted phrases together and recognizes uppercase OR only.
  for (const [token] of query.matchAll(/"(?:[^"\\]|\\["\\])*"|[()]|[^\p{White_Space}"()]+/gu)) {
    if (token === '(') depth++
    else if (token === ')') depth--
    else if (token === 'OR' && depth === 0) return `(${query})`
  }
  return query
}
