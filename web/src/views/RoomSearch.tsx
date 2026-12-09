// A search of a room's messages (SPEC §12.11), from the box at the top,
// in the panel beside its timeline, as Element's: the messages that have
// every word, newest first, their words marked; a click shows one in the
// timeline, or in its thread.

import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import type { HomeBucket, Room, RoomEvent } from '../generated/protocol'
import { useServices } from '../context'
import { keepFocus } from '../keymap'
import { dateTime } from '../format'
import { displayName, senderColor, shown, storedHistory } from '../matrix'
import styles from './Room.module.css'
import { SidePanel } from './SidePanel'

/** Keyed on `words`. */
export function RoomSearch(props: {
  room: Room
  words: string
  close: () => void
  escape: () => void
  open: (event: RoomEvent, coversRoom: boolean) => void
}) {
  const { room, words } = props
  const { home, matrix } = useServices()
  // The search shown: its words, what was found, and whether there is more.
  const [found, setFound] = useState<{ words: string; events: RoomEvent[]; more: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  // The latest search, so that an earlier one answered late is dropped.
  const latest = useRef(0)

  const search = useCallback(
    async (words: string, after: { events: RoomEvent[] } | null) => {
      const id = ++latest.current
      setSearching(true)
      setError(null)
      try {
        const response = await matrix.search(room.id, words, after?.events.at(-1)?.id ?? null)
        if (id !== latest.current) return
        setFound({ words, events: [...(after?.events ?? []), ...response.events], more: response.more })
      } catch (e) {
        if (id === latest.current) setError((e as Error).message)
      } finally {
        if (id === latest.current) setSearching(false)
      }
    },
    [matrix, room.id],
  )
  useEffect(() => void search(words, null), [search, words])
  const stored = storedHistory(room)
  const highlights = found === null ? null : searchHighlights(found.words, home.configuredBuckets())

  return (
    <SidePanel class={styles.thread} label="Search" title="Search messages" stops="button" back={null} close={props.close} up={props.escape}>
      {error !== null && (
        <p class={styles.error} role="alert">
          {error}
        </p>
      )}
      {found !== null && (
        <ol class={styles.results} aria-label="Results">
          {found.events.length === 0 && <li class={`${styles.muted} ${styles.searchLine}`}>No messages found.</li>}
          {found.events.map((event) => (
            <li key={event.id}>
              <button
                type="button"
                class={styles.result}
                onMouseDown={keepFocus}
                onClick={({ currentTarget }) => {
                  const panel = currentTarget.closest('aside')!
                  props.open(event, getComputedStyle(panel).position === 'absolute')
                }}
              >
                <span>
                  <span style={{ color: senderColor(event.sender) }}>
                    {displayName(event.sender, event.sender_name)}
                  </span>{' '}
                  <span class={styles.muted}>{dateTime(event.ts)}</span>
                </span>
                <span>
                  <Marked text={shown(event).body ?? ''} pattern={highlights} />
                </span>
              </button>
            </li>
          ))}
          {found.more && (
            <li class={styles.searchLine}>
              <button
                type="button"
                disabled={searching}
                onMouseDown={keepFocus}
                onClick={() => search(found.words, found)}
              >
                More
              </button>
            </li>
          )}
          {!found.more && stored !== null && (
            <li class={`${styles.muted} ${styles.searchLine}`}>
              Only stored history is searched: all of it {stored}.
            </li>
          )}
        </ol>
      )}
    </SidePanel>
  )
}

/** The words and phrases a query looks for in text, as it is written
 * (SPEC §8.7): not those of operators, nor those it excludes; a phrase,
 * quoted, exactly, and a word as a prefix. */
function sought(query: string, buckets: readonly HomeBucket[]): { text: string; exact: boolean }[] {
  const tokens = query.match(/-?(?:[A-Za-z][A-Za-z0-9_]*:)?"(?:[^"\\]|\\.)*"?|[^\p{White_Space}()"]+/gu) ?? []
  return tokens.flatMap((token) => {
    if (token.startsWith('-') || token === 'OR') return []
    const operator = /^([A-Za-z][A-Za-z0-9_]*):(.*)$/su.exec(token)
    if (operator) {
      if (operator[1].toLowerCase() !== 'bucket') return []
      const name = unquote(operator[2]).toLowerCase()
      const bucket = buckets.find((b) => b.name.toLowerCase() === name)
      // Expanded definitions contain no bucket references.
      return bucket ? sought(bucket.query, []) : []
    }
    const exact = token.startsWith('"')
    return [{ text: exact ? unquote(token) : token, exact }]
  })
}

function unquote(operand: string): string {
  return operand.startsWith('"') ? operand.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1') : operand
}

/** Matches highlighted text from the start of a word, ignoring case. */
export function searchHighlights(query: string, buckets: readonly HomeBucket[] = []): RegExp | null {
  const phrases = sought(query, buckets).filter((w) => w.text !== '')
  if (phrases.length === 0) return null
  const alternatives = phrases.map(
    (w) => w.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (w.exact ? '(?![\\p{L}\\p{N}])' : ''),
  )
  return new RegExp(`((?<![\\p{L}\\p{N}])(?:${alternatives.join('|')}))`, 'giu')
}

/** The text, with the search's matching terms marked. */
export function Marked({ text, pattern }: { text: string; pattern: RegExp | null }) {
  if (pattern === null) return <>{text}</>
  return <>{text.split(pattern).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part))}</>
}
