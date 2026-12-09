// The home view (SPEC §12.13): everything at a glance. Today's and
// tomorrow's events above; below, the configured buckets, each listing
// what its query matches of every kind and earlier buckets do not, the
// most recently active first. The same
// keys act on any row: `e` is done with it, `s` stars it, `l` labels it.

import { useEffect, useRef, useState } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import type { CalendarEvent, HomeBucket } from '../generated/protocol'
import { useServices } from '../context'
import { caughtUp } from '../matrix'
import { useTitle } from '../title'
import { lines, useKeymap } from '../keymap'
import type { Row } from '../items'
import { conversationKey, threadOf } from '../stores/mail'
import type { Bucket } from '../stores/home'
import { date, time } from '../format'
import { homeMailPath, searchPath } from './App'
import { bucketQuery } from '../stores/home'
import { calendarPath } from './Calendar'
import { LabelPicker } from './LabelPicker'
import { List, rowId } from './List'
import { ItemCells, ROW, pathOf } from './ItemRow'
import { RoomTagPicker } from './RoomTagPicker'
import { FAVOURITE } from '../roomTags'
import styles from './Home.module.css'

/** How many a bucket lists: `20+` if it has more. */
function count({ rows, more }: Bucket): string {
  return `${rows.length}${more ? '+' : ''}`
}

export function Home() {
  useTitle('Home')
  const { home, mail, matrix, todos } = useServices()
  const { route } = useLocation()
  useEffect(() => home.show(), [home])
  const [picking, setPicking] = useState<Row | null>(null)
  const focused = useRef<HTMLLIElement>(null)
  const focus = home.focus.value
  useEffect(() => {
    focused.current?.scrollIntoView({ block: 'nearest' })
  }, [focus])

  const agenda = home.agenda.value
  const buckets = home.buckets.value
  const all = home.rows.value
  const current = all.find((row) => row.key === focus)
  const listed = useRef<HTMLDivElement>(null)

  const open = (row: Row) => {
    if (row.kind !== 'mail') return route(pathOf(row))
    mail.focus.value = conversationKey(row.conversation)
    route(homeMailPath(row.query, row.conversation.latest.id))
  }
  const done = (row: Row) => {
    switch (row.kind) {
      case 'todo':
        return todos.edit(row.todo.id, { field: 'done', done: true })
      case 'mail':
        return mail.archive([threadOf(row.conversation)])
      case 'room': {
        if (!caughtUp(row.room)) matrix.markRead(row.room.id, row.room.latest!, false, true)
        return
      }
      case 'event':
        return
    }
  }
  const star = (row: Row) => {
    switch (row.kind) {
      case 'mail':
      {
        const thread = threadOf(row.conversation)
        return mail.setStar([thread], !mail.having(thread, 'STARRED'))
      }
      case 'room':
        return matrix.toggleTag([row.room], FAVOURITE)
      case 'todo':
      case 'event':
        return
    }
  }
  useKeymap({
    ...lines(
      () => home.moveFocus(1),
      () => home.moveFocus(-1),
    ),
    open: () => current && open(current),
    done: () => current && done(current),
    star: () => current && star(current),
    label: () => current && (current.kind === 'mail' || current.kind === 'room') && setPicking(current),
  })

  // Rows show their accounts'.
  if (!buckets || !agenda || !mail.accounts.value || !matrix.accounts.value)
    return <p class={styles.placeholder}>Loading…</p>
  const id = (bucket: HomeBucket) => `bucket-${buckets.findIndex((b) => b.bucket === bucket)}`
  return (
    <section class={styles.home} aria-label="Home">
      <Agenda events={agenda} />
      <nav class={styles.jump} aria-label="Buckets">
        {buckets.map((shown) => (
          <button
            key={shown.bucket.name}
            type="button"
            onClick={() => document.getElementById(id(shown.bucket))?.scrollIntoView({ block: 'start' })}
          >
            {shown.bucket.name} <span class={styles.count}>{count(shown)}</span>
          </button>
        ))}
      </nav>
      <List
        tag="div"
        list={listed}
        class={styles.buckets}
        label="Buckets' rows"
        cursor={current && rowId(all.indexOf(current))}
        multi={false}
      >
        {buckets.map((shown) => {
          const { bucket, rows } = shown
          return (
          <section key={bucket.name} id={id(bucket)} class={styles.bucket} role="group" aria-label={bucket.name}>
            {/* The bucket as a list of its own, to work through. */}
            <h2>
              <a href={searchPath(bucketQuery(bucket.name))}>
                {bucket.name} <span class={styles.count}>{count(shown)}</span>
              </a>
            </h2>
            {rows.length === 0 ? (
              <p class={styles.empty}>Nothing.</p>
            ) : (
              <ul class={styles.rows} role="presentation">
                {rows.map((row) => {
                  const isFocused = row.key === focus
                  return (
                    // A row of the list, which has the focus for it, and the keys (j/k,
                    // Enter): the click is the pointer's way to them.
                    // eslint-disable-next-line jsx-a11y/click-events-have-key-events
                    <li
                      key={row.key}
                      ref={isFocused ? focused : undefined}
                      id={rowId(all.indexOf(row))}
                      role="option"
                      aria-selected={isFocused}
                      class={[ROW, styles.row, isFocused && styles.focused, unread(row) && styles.unread].filter(Boolean).join(' ')}
                      aria-current={isFocused || undefined}
                      onClick={() => {
                        home.focus.value = row.key
                        open(row)
                      }}
                    >
                      <ItemCells row={row} />
                    </li>
                  )
                })}
              </ul>
            )}
            {shown.more && (
              <a class={styles.all} href={searchPath(bucketQuery(bucket.name))}>
                Show all {count(shown)}
              </a>
            )}
          </section>
          )
        })}
      </List>
      {picking?.kind === 'mail' && (
        <LabelPicker
          targets={[threadOf(picking.conversation)]}
          acting={[threadOf(picking.conversation)]}
          close={() => setPicking(null)}
          done={() => {}}
        />
      )}
      {picking?.kind === 'room' && <RoomTagPicker rooms={[picking.room]} close={() => setPicking(null)} />}
    </section>
  )

  function unread(row: Row): boolean {
    switch (row.kind) {
      case 'mail':
        return mail.having(threadOf(row.conversation), 'UNREAD')
      case 'room':
        return row.room.unread > 0
      case 'todo':
      case 'event':
        return false
    }
  }
}

/** The events of now through tomorrow, by start. */
function Agenda(props: { events: CalendarEvent[] }) {
  const today = date(new Date())
  if (props.events.length === 0) return <p class={styles.agenda}>Nothing on today or tomorrow.</p>
  return (
    <ol class={styles.agenda} aria-label="Agenda">
      {props.events.map((event) => {
        const day = date(new Date(event.start))
        const when = event.all_day ? 'All day' : time(event.start)
        return (
          <li key={event.id}>
            <a href={calendarPath('agenda', day, event.id)}>
              <span class={styles.day}>{day <= today ? 'Today' : 'Tomorrow'}</span> {when}{' '}
              <span class={styles.subject}>{event.subject}</span>
            </a>
          </li>
        )
      })}
    </ol>
  )
}
