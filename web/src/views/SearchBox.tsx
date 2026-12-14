import { useRef } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import { useRegion } from '../regions'
import { rest } from '../rest'
import { useServices } from '../context'
import { sameUrlTraversal } from '../historyFocus'
import { matchRoomRoute } from '../roomRoutes'
import { extendableSearch, searchScope } from '../searchScope'
import { searchPath } from './App'
import { searchRoom } from './Room'
import styles from './App.module.css'

/** Strip the query tokenizer’s whitespace. */
function trimQuery(query: string): string {
  return query.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
}

/** Searches the current room or starts with the current list’s query.
 * Outside a room, clear the box to search everything. */
export function SearchBox() {
  const { route, path, url } = useLocation()
  const { matrix } = useServices()
  const params = matchRoomRoute(path)?.params
  const roomId = params?.room
  const room = matrix.rooms.value?.find((r) => String(r.id) === roomId)
  const scope = searchScope()
  const traversal = sameUrlTraversal()
  const value = room ? (params!.words ?? '') : scope === null ? '' : extendableSearch(scope.query) + ' '
  const label = room ? `Search ${room.name}` : 'Search'
  const form = useRef<HTMLFormElement>(null)
  useRegion('search', form, () => form.current!.querySelector('input')!.focus())
  return (
    <form
      ref={form}
      class={styles.search}
      role="search"
      onSubmit={(event) => {
        event.preventDefault()
        const input = event.currentTarget.elements.namedItem('q') as HTMLInputElement
        const query = trimQuery(input.value)
        input.value = value
        if (query && room) searchRoom(route, room.id, query, params!)
        else if (query) {
          const unchanged = scope !== null && scope.search &&
            (query === trimQuery(value) || query === trimQuery(scope.query))
          if (!unchanged) route(searchPath(query))
        }
        rest()
      }}
    >
      <input
        type="search"
        name="q"
        placeholder={label}
        aria-label={label}
        // Back or Forward can reach a different entry at the same URL.
        key={JSON.stringify([url, traversal, value])}
        defaultValue={value}
        onFocus={(event) => {
          // Only a fresh prefill starts with the caret at the end; the key above makes a new element for each.
          const input = event.currentTarget
          if (input.dataset.focused) return
          input.dataset.focused = 'true'
          const end = input.value.length
          input.setSelectionRange(end, end)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') rest()
        }}
      />
      {/* A room's search has no operators. */}
      {!room && (
        <a href="/help/search" class={styles.searchHelp} title="Search help" aria-label="Search help">
          ?
        </a>
      )}
    </form>
  )
}
