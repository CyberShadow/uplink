import { useRef } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import { useRegion } from '../regions'
import { rest } from '../rest'
import { useServices } from '../context'
import { matchRoomRoute } from '../roomRoutes'
import { searchPath } from './App'
import { searchRoom } from './Room'
import styles from './App.module.css'

/** The box at the top: it searches the room on show, or else everything:
 * mail, rooms and their messages, to-dos and events. */
export function SearchBox() {
  const { route, path } = useLocation()
  const { matrix } = useServices()
  const params = matchRoomRoute(path)?.params
  const roomId = params?.room
  const room = matrix.rooms.value?.find((r) => String(r.id) === roomId)
  const match = path.match(/^\/search\/([^/]+)/)
  const shown = room ? params!.words : match && decodeURIComponent(match[1])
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
        const query = input.value.trim()
        if (query && room) searchRoom(route, room.id, query, params!)
        else if (query) route(searchPath(query))
        rest()
      }}
    >
      <input
        type="search"
        name="q"
        placeholder={label}
        aria-label={label}
        // Keyed on the route, so the box shows the query on show.
        key={`${roomId}:${shown}`}
        defaultValue={shown ?? ''}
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
