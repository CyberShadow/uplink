import type { ReadonlySignal } from '@preact/signals'
import { useEffect, useRef, useState } from 'preact/hooks'
import { lazy, LocationProvider, Route, Router, useLocation } from 'preact-iso'
import type { Status } from '../connection'
import type { Account } from '../generated/protocol'
import { EMPTY } from '../compose/reply'
import { ServicesContext, useServices } from '../context'
import { caughtUp } from '../matrix'
import { useFavicon } from '../favicon'
import { Attention } from '../marks'
import { useEntryFocus } from '../historyFocus'
import { cycleRegion, enterRegion, useRegion } from '../regions'
import { useRest } from '../rest'
import { keepFocus, useKeymap } from '../keymap'
import type { Client } from '../stores/client'
import { AccountMenu } from './AccountMenu'
import { Backdrop } from './Backdrop'
import { Confirm } from './Confirm'
import { Calendar, calendarPath, defaultView, today } from './Calendar'
import { Help, WhichKey } from './Help'
import { Icon } from './Icon'
import { History } from './History'
import { Home } from './Home'
import { GoToLabel } from './LabelPicker'
import { Mail } from './Mail'
import { Nav } from './Nav'
import { NoticeBar } from './NoticeBar'
import { useNotifications, useReminders } from './Notifications'
import { RoomView } from './Room'
import { roomRoutes } from '../roomRoutes'
import { composePath, Drafts } from './Outgoing'
import { SearchBox } from './SearchBox'
import { SearchHelp } from './SearchHelp'
import { SecurityView } from './Security'
import { RecordVisits, Switcher } from './Switcher'
import { Todos } from './Todos'
import { useTitle } from '../title'
import styles from './App.module.css'

const Compose = lazy(() => import('./Compose'))
const EventEditor = lazy(() => import('./EventEditor'))

export function App(props: { client: Client; status: ReadonlySignal<Status> }) {
  const { ops, mail, drafts, matrix, todos, history, calendar, home } = props.client
  return (
    <ServicesContext.Provider
      value={{ ops, mail, drafts, matrix, todos, history, calendar, home, status: props.status, attend: props.client.attend, disconnect: props.client.disconnect }}
    >
      <LocationProvider>
        <Shell />
        <Attention />
      </LocationProvider>
    </ServicesContext.Provider>
  )
}

function Shell() {
  const { mail, drafts, matrix, todos, history, calendar, home, status } = useServices()
  const { route, path } = useLocation()
  const [help, setHelp] = useState(false)
  const [markingRead, setMarkingRead] = useState(false)
  const [goingToLabel, setGoingToLabel] = useState(false)
  const [switching, setSwitching] = useState(false)
  // Narrow, the nav is a drawer; going anywhere closes it.
  const [navOpen, setNavOpen] = useState(false)
  useEffect(() => setNavOpen(false), [path])
  useEffect(() => {
    // Load Compose in the background so the first compose opens at once.
    const timer = setTimeout(() => {
      // Opening Compose will surface any load failure.
      void Compose.preload().catch(() => {})
    })
    return () => clearTimeout(timer)
  }, [])
  useNotifications(route)
  useReminders(route)
  useFavicon(home.badges.value)
  // The view is where the focus rests, where nothing in it is.
  const main = useRef<HTMLElement>(null)
  useRest(main)
  useRegion('main', main, () => main.current!.focus())
  // A view shown has the focus it had on a return, or the focus it takes.
  useEntryFocus(main)

  /** The account on show, or else the first. */
  const account = () => {
    const shown = path.match(/^\/(?:mail|all)\/([^/]+)/)?.[1]
    return shown ? decodeURIComponent(shown) : mail.accounts.value?.[0]?.id
  }
  const go = (label: string) => () => {
    const id = account()
    if (id) route(mailPath(id, label))
  }
  useKeymap({
    // The Inbox of the account on show, or else of every account.
    goInbox: () => {
      const home = mail.accounts.value && homeInbox(mail.accounts.value)
      if (/^\/(?:mail|all)\//.test(path)) go('INBOX')()
      else if (home) route(home)
    },
    goStarred: go('STARRED'),
    goSent: go('SENT'),
    goAll: () => {
      const id = account()
      if (id) route(allMailPath(id))
    },
    goLabel: () => setGoingToLabel(account() !== undefined),
    goDrafts: () => route('/drafts'),
    goTodos: () => route('/todos'),
    goHome: () => route('/'),
    // As high as Esc goes, where views have nothing nearer (`up`).
    up: () => route('/'),
    goHistory: () => route('/history'),
    undo: () => history.undoLast(),
    goCalendar: () => route(calendarPath(defaultView(), today())),
    compose: async () => {
      const id = account()
      const chosen = mail.accounts.value?.find((a) => a.id === id)
      if (!chosen) return
      const draft = await drafts.create(chosen.id, { ...EMPTY, format: chosen.compose_format }, null)
      if (draft) route(composePath(draft))
    },
    search: () => enterRegion('search'),
    nextRegion: () => cycleRegion(1),
    previousRegion: () => cycleRegion(-1),
    switch: () => setSwitching((shown) => !shown),
    help: () => setHelp((shown) => !shown),
    markAllRead: () => setMarkingRead(true),
  })

  const error = mail.error.value ?? drafts.error.value ?? matrix.error.value ?? todos.error.value ?? history.error.value ?? calendar.error.value ?? home.error.value
  return (
    <div class={styles.shell}>
      <header class={styles.header}>
        <button
          type="button"
          class={styles.menu}
          aria-label="Menu"
          aria-expanded={navOpen}
          onMouseDown={keepFocus}
          onClick={() => setNavOpen(!navOpen)}
        >
          <Icon name="menu" />
        </button>
        <span class={styles.brand}>
          <img src="/logo.svg" alt="" />
          uplink
        </span>
        <SearchBox />
        {status.value === 'connecting' && <span class={styles.status}>Connecting…</span>}
        <span class={styles.accountMenu}>
          <AccountMenu />
        </span>
      </header>
      <Nav open={navOpen} />
      {navOpen && <Backdrop class={styles.scrim} close={() => setNavOpen(false)} />}
      <main ref={main} class={styles.content} tabIndex={-1}>
        {error && (
          <div class={styles.error} role="alert">
            {error}
          </div>
        )}
        <Router>
          <Route path="/" component={Home} />
          <Route path="/inbox/:entry?" component={Inbox} />
          <Route path="/mail/:account/:label/:entry?" component={Mail} />
          <Route path="/all/:account/:entry?" component={Mail} />
          <Route path="/search/:terms/:entry?" component={Mail} />
          <Route path="/help/search" component={SearchHelp} />
          <Route path="/message/:message" component={Mail} />
          <Route path="/todos" component={Todos} />
          <Route path="/history" component={History} />
          <Route path="/calendar" component={Calendar} />
          <Route path="/calendar/:view/:date/new" component={EventEditor} />
          <Route path="/calendar/:view/:date/:event/edit/:scope?" component={EventEditor} />
          <Route path="/calendar/:view/:date/:event?" component={Calendar} />
          <Route path="/compose/:draft" component={Compose} />
          <Route path="/drafts" component={Drafts} />
          {/* A room stays mounted as it moves between these routes. */}
          {roomRoutes.map(([path, kind]) => <Route path={path} component={RoomView} kind={kind} />)}
          <Route path="/matrix/:account/security" component={SecurityView} />
          <Route default component={NotFound} />
        </Router>
      </main>
      <NoticeBar />
      <RecordVisits />
      {help && <Help close={() => setHelp(false)} />}
      {markingRead && (
        <Confirm
          title="Mark every room read"
          text="Each room is read, and caught up on, to its latest message. Each is undone on its own, in the history."
          action="Mark read"
          confirm={() => {
            for (const room of matrix.rooms.value ?? []) {
              if (!caughtUp(room)) matrix.markRead(room.id, room.latest!, false, true)
            }
          }}
          close={() => setMarkingRead(false)}
        />
      )}
      <WhichKey />
      {switching && <Switcher close={() => setSwitching(false)} />}
      {goingToLabel && (
        <GoToLabel
          account={mail.accounts.value!.find((a) => a.id === account())!}
          go={(label) => route(mailPath(account()!, label.external_id))}
          close={() => setGoingToLabel(false)}
        />
      )}
    </div>
  )
}

function Inbox(props: { entry?: string }) {
  return <Mail inbox entry={props.entry} />
}

function NotFound() {
  useTitle('Not found')
  return (
    <p class={styles.placeholder}>
      Nothing is here. <a href="/">Home</a>
    </p>
  )
}

/** With more than one mail account, their Inboxes are one. */
function homeInbox(accounts: Account[]): string | null {
  if (accounts.length > 1) return inboxPath()
  return accounts.length === 1 ? mailPath(accounts[0].id, 'INBOX') : null
}

export function inboxPath(entry?: number): string {
  return entry === undefined ? '/inbox' : `/inbox/${entry}`
}

export function mailPath(account: string, label: string, entry?: number): string {
  const base = `/mail/${encodeURIComponent(account)}/${encodeURIComponent(label)}`
  return entry === undefined ? base : `${base}/${entry}`
}

export function allMailPath(account: string, entry?: number): string {
  const base = `/all/${encodeURIComponent(account)}`
  return entry === undefined ? base : `${base}/${entry}`
}

export function searchPath(query: string, entry?: number): string {
  const base = `/search/${encodeURIComponent(query)}`
  return entry === undefined ? base : `${base}/${entry}`
}

/** A conversation of a home bucket, opened within the bucket's search
 * (`searchPath`) whose list is Home: back from it goes home. */
export function homeMailPath(query: string, entry: number): string {
  return `${searchPath(query, entry)}?from=home`
}
