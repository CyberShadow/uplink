// @ts-expect-error The web tsconfig omits Node types. Vitest runs this file in Node.
import { readFileSync } from 'node:fs'
import { signal } from '@preact/signals'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import userEvent from '@testing-library/user-event'
import type { Editor } from '@tiptap/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BADGED_WINDOW } from '../generated/protocol'
import type { Badges, Entry, Marks, MemberState, RoomEvent, Unseen } from '../generated/protocol'
import DEFAULT_SOUND from '../assets/notification.wav'
import contentStyles from '../editor/content.module.css'
import { resting } from '../rest'
import { Client } from '../stores/client'
import { conversationKey, PAGE } from '../stores/mail'
import { TIMELINE_PAGE } from '../stores/matrix'
import { scrolledTo } from '../test/intersection'
import { FakeServer, ME, RECOVERY_KEY } from '../test/server'
import { App } from './App'
import badgeStyles from './Badge.module.css'
import { sendSummary, text } from '../matrix'

let server: FakeServer
let client: Client

beforeEach(() => {
  server = new FakeServer()
  server.addAccount('work', ['Projects', 'Travel'])
  server.deliver('work', 'Third')
  server.deliver('work', 'Second')
  server.deliver('work', 'First')
  client = new Client(server)
  server.attach(client)
})

async function start(path = '/mail/work/INBOX') {
  history.replaceState(null, '', path)
  render(<App client={client} status={signal('open')} />)
  client.reset()
  if (path.startsWith('/rooms/')) await screen.findByRole('list', { name: 'Timeline' })
  else if (path === '/todos') await screen.findByRole('region', { name: 'To-dos' })
  else if (path === '/history') await screen.findByText(/^The outbox is empty/)
  else if (path.startsWith('/matrix/')) await screen.findByRole('heading', { name: /^Security of/ })
  else if (path === '/') await screen.findByRole('region', { name: 'Home' })
  else if (/\/\d+$/.test(path)) await screen.findByRole('toolbar', { name: 'Conversation actions' })
  else await screen.findByRole('listbox', { name: 'Messages' })
  return userEvent.setup()
}

// Back can land on another entry with the same URL.
async function backInHistory(direction = -1) {
  const popped = new Promise<void>((resolve) =>
    window.addEventListener('popstate', () => resolve(), { once: true }),
  )
  history.go(direction)
  await popped
}

/** Badges as the server pushes them: of `marks`, no others. */
function badges(marks: Partial<Marks>): Badges {
  const none = { alert: 0, count: 0, dot: false }
  return { marks: { home: none, labels: [], accounts: [], rooms: [], todos: none, calendar: none, ...marks } }
}

/** Where the focus rests in a room: its messages, with none chosen. */
function timelineRest() {
  return screen.getByRole('list', { name: 'Timeline' }).parentElement
}

/** The list's conversations, without the end saying more are loading. */
function rows() {
  return within(screen.getByRole('listbox', { name: 'Messages' })).queryAllByRole('option')
}
const subjects = () => rows().map((row) => row.querySelector('[class*=subject]')!.textContent)
/** A quick reaction of the reaction picker open. */
const quickReaction = (key: string) =>
  within(screen.getByRole('group', { name: 'Quick reactions' })).getByRole('button', { name: `React with ${key}` })
const focusedSubject = () =>
  rows()
    .find((row) => row.getAttribute('aria-current') === 'true')
    ?.querySelector('[class*=subject]')!.textContent

async function expectFocus(id: string) {
  await waitFor(() => expect(document.activeElement?.id).toBe(id))
  await new Promise(requestAnimationFrame)
  expect(document.activeElement?.id).toBe(id)
}

describe('Home bucket pills on mail', () => {
  const alertTitle = 'Urgent: Needs your attention'
  const noticeTitle = 'Important: Something to look at'

  function showBadgedBuckets(firstSubject = 'First') {
    const fake = server as unknown as {
      homeBuckets: typeof server['homeBuckets']
      conversations: typeof server['conversations']
      changeWindows: typeof server['changeWindows']
    }
    let firstBucket: 'Urgent' | 'Important' | null = 'Urgent'
    const buckets: ReturnType<typeof fake.homeBuckets> = [
      { name: 'Urgent', badge: 'alert', query: 'is:mail is:starred', items: () => items(firstBucket === 'Urgent' ? [firstSubject] : []) },
      { name: 'Important', badge: 'count', query: 'is:mail label:Projects', items: () => items(firstBucket === 'Important' ? [firstSubject, 'Second'] : ['Second']) },
      { name: 'Unread', badge: 'dot', query: 'is:mail is:unread', items: () => items(['Third']) },
    ]
    function items(subjects: string[]) {
      return fake.conversations(() => true, (entry) => subjects.some((subject) => subject === entry.subject))
        .map((conversation) => ({ kind: 'mail' as const, conversation }))
    }
    vi.spyOn(fake, 'homeBuckets').mockReturnValue(buckets)
    return {
      moveFirst(to: 'Important' | null) {
        firstBucket = to
        fake.changeWindows()
      },
    }
  }

  it('names alert and count buckets before the unread count in the Inbox', async () => {
    showBadgedBuckets('Urgent thread')
    server.deliver('work', 'Urgent thread', ['INBOX'], 'urgent')
    server.deliver('work', 'Urgent thread', ['INBOX', 'UNREAD'], 'urgent')
    server.deliver('work', 'Unbucketed')

    await start()
    const first = within(await screen.findByRole('option', { name: /Urgent thread/ }))
    const second = within(screen.getByRole('option', { name: /Second/ }))
    const urgent = await first.findByTitle(alertTitle)
    expect(urgent.textContent).toBe('Urgent')
    expect(urgent.classList.contains(badgeStyles.alert)).toBe(true)
    const important = await second.findByTitle(noticeTitle)
    expect(important.textContent).toBe('Important')
    expect(important.classList.contains(badgeStyles.notice)).toBe(true)
    const unread = first.getByTitle('1 unread')
    expect(urgent.parentElement).toBe(unread.parentElement)
    expect(urgent.nextElementSibling).toBe(unread)

    for (const subject of [/Third/, /Unbucketed/]) {
      const row = within(screen.getByRole('option', { name: subject }))
      expect(row.queryByTitle(alertTitle)).toBeNull()
      expect(row.queryByTitle(noticeTitle)).toBeNull()
      expect(row.queryByText('Unread')).toBeNull()
    }
  })

  it('names the bucket in search results', async () => {
    showBadgedBuckets()
    await start('/search/first')
    const first = within(await screen.findByRole('option', { name: /First/ }))
    expect((await first.findByTitle(alertTitle)).textContent).toBe('Urgent')
  })

  it('omits the bucket pill on its Home row', async () => {
    showBadgedBuckets()
    await start('/')
    const urgent = within(await screen.findByRole('group', { name: 'Urgent' }))
    const first = within(await urgent.findByRole('option', { name: /First/ }))
    expect(first.queryByTitle(alertTitle)).toBeNull()
    expect(first.queryByText('Urgent')).toBeNull()
  })

  it('updates the pill as a conversation changes buckets while the Inbox is open', async () => {
    const { moveFirst } = showBadgedBuckets()
    await start()
    const first = within(await screen.findByRole('option', { name: /First/ }))
    expect((await first.findByTitle(alertTitle)).textContent).toBe('Urgent')

    moveFirst('Important')
    const important = await first.findByTitle(noticeTitle)
    expect(important.textContent).toBe('Important')
    expect(important.classList.contains(badgeStyles.notice)).toBe(true)
    expect(first.queryByTitle(alertTitle)).toBeNull()

    moveFirst(null)
    await waitFor(() => expect(first.queryByTitle(noticeTitle)).toBeNull())
    expect(first.queryByTitle(alertTitle)).toBeNull()
    expect(screen.getByRole('option', { name: /First/ })).toBeTruthy()
  })

  it('names the bucket on a conversation ranked 21st in its window', async () => {
    for (let i = 3; i < 21; i++) server.deliver('work', `Extra mail ${i}`)
    const fake = server as unknown as { homeBuckets: typeof server['homeBuckets'] }
    const inbox = fake.homeBuckets().find((bucket) => bucket.name === 'Inbox')!
    vi.spyOn(fake, 'homeBuckets').mockReturnValue([{ ...inbox, name: 'Urgent', badge: 'alert' }])

    await start()
    const oldest = await screen.findByRole('option', { name: /Third/ })
    expect(rows()[20]).toBe(oldest)
    expect((await within(oldest).findByTitle(alertTitle)).textContent).toBe('Urgent')
  })

  it('subscribes to larger windows for alert and count buckets only', async () => {
    showBadgedBuckets()
    await start('/')
    await screen.findByRole('group', { name: 'Unread' })
    expect(server.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'subscribe', of: 'items', query: 'is:mail is:starred', limit: BADGED_WINDOW }),
      expect.objectContaining({ type: 'subscribe', of: 'items', query: 'is:mail label:Projects', limit: BADGED_WINDOW }),
      expect.objectContaining({ type: 'subscribe', of: 'items', query: 'is:mail is:unread', limit: 20 }),
    ]))
  })

  it.each([
    { badge: 'alert', total: 21, more: true },
    { badge: 'dot', total: 21, more: true },
    { badge: 'alert', total: 20, more: false },
  ] as const)('shows 20 Home rows with $total conversations in an $badge bucket', async ({ badge, total, more }) => {
    for (let i = 3; i < total; i++) server.deliver('work', `Extra mail ${i}`)
    const fake = server as unknown as { homeBuckets: typeof server['homeBuckets'] }
    const inbox = fake.homeBuckets().find((bucket) => bucket.name === 'Inbox')!
    vi.spyOn(fake, 'homeBuckets').mockReturnValue([{ ...inbox, badge }])

    await start('/')
    const bucket = within(await screen.findByRole('group', { name: 'Inbox' }))
    expect(await bucket.findAllByRole('option')).toHaveLength(20)
    expect(bucket.queryByRole('link', { name: /^Show all/ })?.textContent ?? null).toBe(more ? 'Show all 20+' : null)
  })
})

describe('account menu', () => {
  /** Stubs the browser's requests, answered `status`, and where it goes. */
  function stubBrowser(status = 204) {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status })))
    const assign = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('location', { ...location, assign })
    return { fetch, assign }
  }
  afterEach(() => vi.unstubAllGlobals())

  async function choose(user: ReturnType<typeof userEvent.setup>, item: string) {
    await user.click(screen.getByRole('button', { name: 'Account' }))
    await user.click(screen.getByRole('menuitem', { name: item }))
  }

  it('offers the browser sessions, and to log out, here or everywhere', async () => {
    const user = await start()
    await user.click(screen.getByRole('button', { name: 'Account' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Browser sessions…',
      'Log out',
      'Log out everywhere…',
    ])
  })

  /** Stubs the server's sessions: this browser's (1) and another's (2),
   * those revoked gone. */
  function stubSessions() {
    const session = { address: '192.0.2.1', created_at: Date.parse('2026-11-09T15:00:00Z'), last_seen_at: Date.parse('2026-11-10T15:00:00Z') }
    let sessions = [
      { ...session, id: 1, current: true, user_agent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' },
      { ...session, id: 2, current: false, user_agent: 'curl/8.16.0' },
    ]
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return Promise.resolve(new Response(JSON.stringify(path === '/api/sessions' ? sessions : null)))
      sessions = sessions.filter((s) => path !== `/api/sessions/${s.id}`)
      return Promise.resolve(new Response(null, { status: 204 }))
    })
    const assign = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('location', { ...location, assign })
    return { fetch, assign }
  }

  async function openSessions(user: ReturnType<typeof userEvent.setup>) {
    await choose(user, 'Browser sessions…')
    const dialog = within(screen.getByRole('dialog', { name: 'Browser sessions' }))
    await dialog.findAllByRole('listitem')
    return dialog
  }

  it('lists the browsers signed in, and revokes one', async () => {
    const user = await start()
    const { fetch } = stubSessions()
    const dialog = await openSessions(user)
    const [here, other] = dialog.getAllByRole('listitem')
    expect(here.textContent).toBe(
      'Firefox on LinuxThis browser192.0.2.1Signed in 2026-11-09 10:00Active 2026-11-10 10:00Revoke',
    )
    expect(other.textContent).toBe('curl/8.16.0192.0.2.1Signed in 2026-11-09 10:00Active 2026-11-10 10:00Revoke')
    await user.click(within(other).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(dialog.getAllByRole('listitem')).toHaveLength(1))
    expect(fetch.mock.calls.map(([path, init]) => [path, init?.method ?? 'GET'])).toEqual([
      ['/api/sessions', 'GET'],
      ['/api/sessions/2', 'DELETE'],
      ['/api/sessions', 'GET'],
    ])
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Browser sessions' })).toBeNull()
  })

  it("logs out on revoking this browser's session", async () => {
    const user = await start()
    const { fetch, assign } = stubSessions()
    const dialog = await openSessions(user)
    await user.click(within(dialog.getAllByRole('listitem')[0]).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'))
    expect(fetch).toHaveBeenLastCalledWith('/api/logout', { method: 'POST' })
    expect(server.disconnected).toBe(true)
  })

  it('says so if the sessions cannot be listed', async () => {
    const user = await start()
    stubBrowser(502)
    await choose(user, 'Browser sessions…')
    expect((await screen.findByRole('alert')).textContent).toBe('Could not list the sessions: the server answered 502')
  })

  it.each([
    ['Log out', '/api/logout'],
    ['Log out everywhere…', '/api/logout-everywhere'],
  ])('%s ends the session, then goes to the login page', async (item, path) => {
    const user = await start()
    const { fetch, assign } = stubBrowser()
    await choose(user, item)
    if (item.endsWith('…')) await user.click(screen.getByRole('button', { name: 'Log out everywhere' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'))
    expect(fetch.mock.calls).toEqual([[path, { method: 'POST' }]])
    expect(server.disconnected).toBe(true)
  })

  it('asks before logging out everywhere', async () => {
    const user = await start()
    const { fetch, assign } = stubBrowser()
    await choose(user, 'Log out everywhere…')
    expect(screen.getByRole('alertdialog', { name: 'Log out everywhere' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Keep' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('stays, and says so, if logging out fails', async () => {
    const user = await start()
    const { assign } = stubBrowser(502)
    await choose(user, 'Log out')
    await screen.findByText('Failed: Could not log out: the server answered 502')
    expect(assign).not.toHaveBeenCalled()
    expect(server.disconnected).toBe(false)
  })
})

describe('mail', () => {
  it('shows how far an account\'s first sync has got', async () => {
    server.syncing.set('work', { stored: 4321, total: 10000 })
    server.addAccount('home')
    server.syncing.set('home', null)
    await start()
    const nav = screen.getByRole('navigation')
    expect(within(nav).getByTitle('4,321 of about 10,000 messages').textContent).toBe(' (syncing, 43%)')
    expect(within(nav).getByText('(syncing)')).toBeTruthy()
  })

  it('marks an account not watched, while its watch is failing', async () => {
    await start()
    const nav = within(screen.getByRole('navigation'))
    expect(nav.queryByText('(not watched)')).toBeNull()
    server.watchFailing('work', 'PERMISSION_DENIED')
    const mark = await waitFor(() => nav.getByText('(not watched)'))
    expect(mark.title).toBe(
      'Not told of changes as they happen since 2026-11-14 09:30, so checked for every so often: PERMISSION_DENIED',
    )
    server.watchFailing('work', null)
    await waitFor(() => expect(nav.queryByText('(not watched)')).toBeNull())
  })

  it('folds an account in the nav, and labels nested in a label', async () => {
    server.addAccount('home', ['Family', 'Family/Kids'])
    const user = await start()
    const nav = within(screen.getByRole('navigation'))
    const kids = () => nav.queryByRole('link', { name: 'Kids' })
    expect(kids()).toBeTruthy()
    await user.click(nav.getByRole('button', { name: 'Collapse Family' }))
    expect(kids()).toBeNull()
    await user.click(nav.getByRole('button', { name: 'Expand Family' }))
    expect(kids()).toBeTruthy()

    const home = nav.getByRole('button', { name: /home@example.com/ })
    await user.click(home)
    expect(home.getAttribute('aria-expanded')).toBe('false')
    expect(nav.queryByRole('link', { name: 'Family' })).toBeNull()
    expect(localStorage.getItem('uplink.nav.collapsed')).toBe('["mail:home"]')
    await user.click(home)
    expect(nav.getByRole('link', { name: 'Family' })).toBeTruthy()
  })

  it('moves between the nav and the view by ← and →, which fold and unfold it as a tree', async () => {
    server.addAccount('home', ['Family', 'Family/Kids'])
    const user = await start()
    const nav = within(screen.getByRole('navigation'))
    const messages = screen.getByRole('listbox', { name: 'Messages' })
    const kids = () => nav.queryByRole('link', { name: 'Kids' })
    // From the list, ← goes to the nav, at the view on show; → back.
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement!.getAttribute('aria-current')).toBe('page')
    expect(location.pathname).toBe('/mail/work/INBOX')
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(messages)
    // ← goes up to the node a link is in, then folds it; → unfolds it,
    // then goes on into the view.
    kids()!.focus()
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(nav.getByRole('button', { name: 'Collapse Family' }))
    await user.keyboard('{ArrowLeft}')
    expect(kids()).toBeNull()
    expect(document.activeElement).toBe(nav.getByRole('button', { name: 'Expand Family' }))
    await user.keyboard('{ArrowRight}')
    expect(kids()).toBeTruthy()
    expect(document.activeElement).toBe(nav.getByRole('button', { name: 'Collapse Family' }))
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(messages)
    // A link to another view, → opens, as Enter.
    const href = kids()!.getAttribute('href')
    kids()!.focus()
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(location.pathname).toBe(href))
  })

  it('opens the first Inbox, with labels in the nav', async () => {
    await start()
    expect(location.pathname).toBe('/mail/work/INBOX')
    expect(subjects()).toEqual(['First', 'Second', 'Third'])
    const nav = screen.getByRole('navigation')
    expect(within(nav).getByRole('link', { name: /Inbox/ }).getAttribute('aria-current')).toBe('page')
    expect(within(nav).getByRole('link', { name: 'Projects' })).toBeTruthy()
  })

  describe('conversations', () => {
    /** A thread of three in the Inbox: Alice's, the user's reply, and
     * Bob's; the reply not in the Inbox. */
    function thread() {
      const first = server.deliver('work', 'Plans', ['INBOX'], 't1')
      first.from_name = 'Alice Smith'
      first.from_addr = 'alice@example.org'
      const reply = server.deliver('work', 'Re: Plans', ['SENT'], 't1')
      reply.from_name = null
      reply.from_addr = 'work@example.com'
      const last = server.deliver('work', 'Re: Plans', ['INBOX', 'UNREAD'], 't1')
      return [first, reply, last]
    }

    it('lists a thread as one row, by its latest', async () => {
      thread()
      await start('/mail/work/INBOX')
      expect(subjects()).toEqual(['Re: Plans', 'First', 'Second', 'Third'])
      expect(rows()[0].querySelector('[class*=from]')!.textContent).toBe('Alice, me, Bob 3')
      expect(rows()[0].className).toMatch(/unread/)
      // How many of them are unread, at the row's end; of a conversation
      // of one, its bold says.
      expect(rows()[0].querySelector('[title$=unread]')!.textContent).toBe('1')
      expect(rows()[1].querySelector('[title$=unread]')).toBeNull()
    })

    it('names the user me by any of the account\'s identities', async () => {
      server.addAccount('home', [], [{ domain: 'example.net', name: null }])
      const first = server.deliver('home', 'Order', ['INBOX'], 't2')
      first.from_addr = 'shop@example.org'
      first.from_name = 'Shop'
      const reply = server.deliver('home', 'Re: Order', ['SENT'], 't2')
      reply.from_name = 'Someone'
      reply.from_addr = 'shop-one@Example.NET'
      await start('/mail/home/INBOX')
      expect(rows()[0].querySelector('[class*=from]')!.textContent).toBe('Shop, me 2')
    })

    it('stars the latest message, and unstars every one', async () => {
      const [first, reply, last] = thread()
      const starred = server.labelId('work', 'STARRED')
      first.labels.push(starred)
      reply.labels.push(starred)
      const user = await start('/mail/work/INBOX')
      await user.keyboard('s')
      await waitFor(() => expect(server.labelsOf(first.id)).not.toContain(starred))
      expect(server.labelsOf(reply.id)).not.toContain(starred)
      await user.keyboard('s')
      await waitFor(() => expect(server.labelsOf(last.id)).toContain(starred))
      expect(server.labelsOf(first.id)).not.toContain(starred)
    })

    it('archives every message, and marks the latest unread', async () => {
      const [first, reply, last] = thread()
      const unread = server.labelId('work', 'UNREAD')
      last.labels = last.labels.filter((l) => l !== unread)
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Shift>}u{/Shift}')
      await waitFor(() => expect(server.labelsOf(last.id)).toContain(unread))
      expect(server.labelsOf(first.id)).not.toContain(unread)
      await user.keyboard('e')
      await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
      expect(server.lastDescription()).toBe('Changed 3 messages')
      expect(server.labelsOf(first.id)).not.toContain(server.labelId('work', 'INBOX'))
      expect(server.labelsOf(reply.id)).toEqual([server.labelId('work', 'SENT')])
    })

    it('opens with the latest and the unread expanded, reading them', async () => {
      const [first, , last] = thread()
      const unread = server.labelId('work', 'UNREAD')
      first.labels.push(unread)
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Enter}')
      const messages = within(await screen.findByRole('list', { name: 'Conversation' })).getAllByRole('listitem')
      expect(messages).toHaveLength(3)
      const expanded = () => messages.map((m) => m.querySelector('header button')!.getAttribute('aria-expanded'))
      expect(expanded()).toEqual(['true', 'false', 'true'])
      await screen.findByText('Body of Plans')
      await waitFor(() => expect(server.labelsOf(last.id)).not.toContain(unread))
      expect(server.labelsOf(first.id)).not.toContain(unread)
      // Its header toggles one.
      await user.click(messages[1].querySelector('header button')!)
      expect(expanded()).toEqual(['true', 'true', 'true'])

      // By the keys: n and p move among the messages, from the one it
      // opened at; Enter folds the one focused, : folds all, ; unfolds all.
      const header = (i: number) => messages[i].querySelector('header button')
      await user.keyboard('n')
      expect(document.activeElement).toBe(header(0))
      await user.keyboard('nn')
      expect(document.activeElement).toBe(header(2))
      await user.keyboard('p{Enter}')
      expect(document.activeElement).toBe(header(1))
      expect(expanded()).toEqual(['true', 'false', 'true'])
      await user.keyboard(':')
      expect(expanded()).toEqual(['false', 'false', 'false'])
      await user.keyboard(';')
      expect(expanded()).toEqual(['true', 'true', 'true'])
    })

    it('opens at the first unread, else at the latest, else at its subject', async () => {
      const [first, second] = thread()
      const unread = server.labelId('work', 'UNREAD')
      const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
      const user = await start('/mail/work/INBOX')
      const openedAt = async () => {
        await user.keyboard('{Enter}')
        const conversation = await screen.findByRole('list', { name: 'Conversation' })
        const at = scrolled.mock.contexts.at(-1) as Element
        await user.keyboard('{Escape}')
        await screen.findByRole('listbox', { name: 'Messages' })
        return at === conversation.closest('article') ? 'subject' : within(conversation).getAllByRole('listitem').indexOf(at as HTMLLIElement)
      }
      expect(await openedAt()).toBe(2)
      second.labels.push(unread)
      expect(await openedAt()).toBe(1)
      first.labels.push(unread)
      expect(await openedAt()).toBe('subject')
      scrolled.mockRestore()
    })

    it('replies to the latest message', async () => {
      const [, , last] = thread()
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Enter}')
      await screen.findByRole('list', { name: 'Conversation' })
      await user.keyboard('r')
      await waitFor(() => expect(server.requests.some((r) => r.type === 'create_draft')).toBe(true))
      const draft = server.requests.find((r) => r.type === 'create_draft')!
      expect(draft).toMatchObject({ in_reply_to: last.message })
    })

    describe('actions by pointer', () => {
      const conversation = async () => {
        const [first, second, last] = thread()
        const user = await start('/mail/work/INBOX')
        await user.keyboard('{Enter}')
        const messages = within(await screen.findByRole('list', { name: 'Conversation' })).getAllByRole('listitem')
        await screen.findByText('Body of Re: Plans')
        return { user, messages, first, second, last }
      }
      const created = () => server.requests.filter((r) => r.type === 'create_draft')

      it('replies, to all, and forwards from the bar below the conversation, taking the latest', async () => {
        const { user, last } = await conversation()
        await user.click(screen.getByRole('button', { name: 'Reply to all' }))
        await waitFor(() => expect(created()).toHaveLength(1))
        expect(created()[0]).toMatchObject({ in_reply_to: last.message })
      })

      it("answers an earlier message from its own tools and menu", async () => {
        const { user, messages, first } = await conversation()
        await user.click(messages[0].querySelector('header button')!)
        await screen.findByText('Body of Plans')
        const tools = within(messages[0])
        await user.click(tools.getByRole('button', { name: 'Reply' }))
        await waitFor(() => expect(created()).toHaveLength(1))
        expect(created()[0]).toMatchObject({ in_reply_to: first.message })
      })

      it('answers the message that n and p focus, by r', async () => {
        const { user, first } = await conversation()
        await user.keyboard('pppr')
        await waitFor(() => expect(created()).toHaveLength(1))
        expect(created()[0]).toMatchObject({ in_reply_to: first.message })
      })

      it('deletes one message, and marks unread from one on, leaving the conversation', async () => {
        const { user, messages, first, second, last } = await conversation()
        const trash = server.labelId('work', 'TRASH')
        const unread = server.labelId('work', 'UNREAD')
        await user.click(within(messages[2]).getByRole('button', { name: 'More' }))
        expect(screen.getByRole('menu', { name: 'More' })).toBeTruthy()
        await user.click(screen.getByRole('menuitem', { name: 'Delete this message' }))
        await waitFor(() => expect(server.labelsOf(last.id)).toContain(trash))
        expect(server.labelsOf(first.id)).not.toContain(trash)
        expect(screen.queryByRole('menu')).toBeNull()
        // It leaves the view; the user's reply is the latest, expanded.
        const left = () => within(screen.getByRole('list', { name: 'Conversation' })).getAllByRole('listitem')
        await waitFor(() => expect(left()).toHaveLength(2))
        await user.click(await within(left()[1]).findByRole('button', { name: 'More' }))
        await user.click(screen.getByRole('menuitem', { name: 'Mark unread from here' }))
        await waitFor(() => expect(server.labelsOf(second.id)).toContain(unread))
        expect(server.labelsOf(first.id)).not.toContain(unread)
        await screen.findByRole('listbox', { name: 'Messages' })
      })

      it("shows a message's original, as its account has it", async () => {
        const { user, messages, last } = await conversation()
        const opened: unknown[][] = []
        const open = window.open
        window.open = (...args: unknown[]) => {
          opened.push(args)
          return null
        }
        try {
          await user.click(within(messages[2]).getByRole('button', { name: 'More' }))
          await user.click(screen.getByRole('menuitem', { name: 'Show original' }))
        } finally {
          window.open = open
        }
        expect(opened).toEqual([[`/api/entries/${last.id}/raw`, '_blank', 'noopener']])
      })

      it('closes the menu on Escape', async () => {
        const { user, messages } = await conversation()
        await user.click(within(messages[2]).getByRole('button', { name: 'More' }))
        await user.keyboard('{Escape}')
        expect(screen.queryByRole('menu')).toBeNull()
        expect(screen.getByRole('list', { name: 'Conversation' })).toBeTruthy()
      })
    })
  })

  it('keeps moving while j or k is held, but archives once while e is', async () => {
    server.deliver('work', 'Zeroth')
    await start('/mail/work/INBOX')
    const hold = (key: string, repeats: number) => {
      fireEvent.keyDown(document.body, { key })
      for (let i = 0; i < repeats; i++) fireEvent.keyDown(document.body, { key, repeat: true })
      fireEvent.keyUp(document.body, { key })
    }
    hold('j', 1)
    expect(focusedSubject()).toBe('Second')
    hold('k', 1)
    expect(focusedSubject()).toBe('Zeroth')
    hold('e', 2)
    await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
  })

  it('moves with j and k, selects with x, and archives the selection with e', async () => {
    const user = await start('/mail/work/INBOX')
    expect(focusedSubject()).toBe('First')
    await user.keyboard('jx')
    expect(focusedSubject()).toBe('Second')
    await user.keyboard('jxk')
    expect(focusedSubject()).toBe('Second')
    await user.keyboard('{ArrowDown}')
    expect(focusedSubject()).toBe('Third')
    await user.keyboard('{ArrowUp}')
    expect(focusedSubject()).toBe('Second')

    await user.keyboard('e')
    expect(await screen.findByRole('status')).toBeTruthy()
    expect(subjects()).toEqual(['First'])

    await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    await screen.findByText('Undid it')
    expect(subjects()).toEqual(['First', 'Second', 'Third'])
    // The click left the focus alone: keys still drive the list.
    expect(document.activeElement).toBe(screen.getByRole('listbox', { name: 'Messages' }))
  })

  it('shows what may follow a sequence begun, which then waits for it, or Esc', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('g')
    const which = await screen.findByRole('dialog', { name: 'Keys after g' })
    expect(within(which).getByText('Go to Inbox').previousSibling!.textContent).toBe('g i')
    // Past the second a sequence otherwise waits.
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await user.keyboard('k')
    expect(location.pathname).toBe('/todos')
    expect(screen.queryByRole('dialog')).toBeNull()

    await user.keyboard('g')
    await screen.findByRole('dialog', { name: 'Keys after g' })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    // Given up: k is k alone, and Esc did not go up.
    await user.keyboard('k')
    expect(location.pathname).toBe('/todos')
  })

  it('goes up by Esc: from a conversation to its list, selects none, then home', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('j{Enter}')
    expect(await screen.findByText('Body of Second')).toBeTruthy()
    await user.keyboard('{Escape}')
    await screen.findByRole('listbox', { name: 'Messages' })
    expect(location.pathname).toBe('/mail/work/INBOX')
    await user.keyboard('x{Escape}')
    expect(client.mail.selected.value.size).toBe(0)
    expect(location.pathname).toBe('/mail/work/INBOX')
    await user.keyboard('{Escape}')
    expect(location.pathname).toBe('/')
  })

  it('shows a conversation not in its list, saying so', async () => {
    const archived = server.deliver('work', 'Archived', [])
    const user = await start(`/mail/work/INBOX/${archived.id}`)
    expect(screen.getByRole('heading', { name: /Archived/ })).toBeTruthy()
    const toolbar = screen.getByRole('toolbar', { name: 'Conversation actions' })
    within(toolbar).getByText('This conversation is not in this list.')
    // Of no place in the list, which back goes to.
    expect(within(toolbar).queryByRole('button', { name: 'Older' })).toBeNull()
    await user.keyboard('u')
    await screen.findByRole('listbox', { name: 'Messages' })
    expect(location.pathname).toBe('/mail/work/INBOX')
  })

  it('shows the badged buckets on the icon, as the server says they are', async () => {
    await start('/mail/work/INBOX')
    const icon = () => document.querySelector<HTMLLinkElement>('link[rel=icon]')!.getAttribute('href')
    expect(icon()).toBe('/logo.svg')
    client.home.badges.value = badges({ home: { alert: 1, count: 0, dot: false } })
    await waitFor(() => expect(decodeURIComponent(icon()!)).toMatch(/>1<\/text><\/svg>$/))
    client.home.badges.value = badges({})
    await waitFor(() => expect(icon()).toBe('/logo.svg'))
  })

  it("marks the nav's places as the server says", async () => {
    const inbox = server.labelId('work', 'INBOX')
    const user = await start('/mail/work/INBOX')
    const nav = screen.getByRole('navigation')
    const link = (name: RegExp) => within(nav).getByRole('link', { name })
    expect(link(/^Home/).textContent).toBe('Home')
    client.home.badges.value = badges({
      home: { alert: 0, count: 0, dot: true },
      labels: [[inbox, { alert: 0, count: 0, dot: true }]],
      accounts: [['work', { alert: 2, count: 0, dot: true }]],
      todos: { alert: 1, count: 0, dot: false },
      calendar: { alert: 0, count: 4, dot: true },
    })
    await waitFor(() => expect(link(/^Home/).querySelector('[title="Something new"]')).not.toBeNull())
    expect(link(/^Home/).dataset.unread).toBe('true')
    // The Inbox's unread, quietly, and its dot.
    expect(link(/^Inbox/).textContent).toBe('Inbox3')
    expect(link(/^Inbox/).querySelector('[title="Something new"]')).not.toBeNull()
    expect(link(/^All Mail/).textContent).toBe('All Mail2')
    expect(link(/^To-dos/).querySelector('[title="Needs your attention"]')!.textContent).toBe('1')
    // A count bucket's, in the accent colour, and no dot beside it.
    expect(link(/^Calendar/).querySelector('[title="Something to look at"]')!.textContent).toBe('4')
    expect(link(/^Calendar/).querySelector('[title="Something new"]')).toBeNull()
    // A folded account has its All Mail's.
    await user.click(within(nav).getByRole('button', { name: /^work@example.com/ }))
    expect(within(nav).getByRole('button', { name: /^work@example.com/ }).querySelector('[title="Needs your attention"]')!.textContent).toBe('2')
  })

  it('attends the place on show while the tab is looked at and used, none once idle', async () => {
    const inbox = server.labelId('work', 'INBOX')
    server.idleMinutes = 0.002
    const user = await start('/mail/work/INBOX')
    await waitFor(() => expect(server.attended.at(-1)).toEqual({ kind: 'label', label: inbox }))
    // Home, once gone to.
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /^Home/ }))
    await waitFor(() => expect(server.attended.at(-1)).toEqual({ kind: 'home' }))
    // Idle: none; used again, it again.
    await waitFor(() => expect(server.attended.at(-1)).toBeNull())
    await user.keyboard('{Shift}')
    await waitFor(() => expect(server.attended.at(-1)).toEqual({ kind: 'home' }))
    // Its window not focused: none, however used.
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      window.dispatchEvent(new FocusEvent('blur'))
      await waitFor(() => expect(server.attended.at(-1)).toBeNull())
      await user.keyboard('{Shift}')
      expect(server.attended.at(-1)).toBeNull()
    } finally {
      focus.mockRestore()
    }
    // Nothing is seen by the page itself: the server sees what is attended.
    expect(server.seen).toEqual([])
  })

  it('names in the window title what is open', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start('/mail/work/INBOX')
    // A list's unread too, as Gmail's says.
    expect(document.title).toBe('Inbox (3) – work@example.com – uplink')
    await user.keyboard('j{Enter}')
    await screen.findByText('Body of Second')
    expect(document.title).toBe('Second – uplink')
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /Inbox/ }))
    await screen.findByRole('listbox', { name: 'Messages' })
    await waitFor(() => expect(document.title).toBe('Inbox (2) – work@example.com – uplink'))
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /Lounge/ }))
    expect(location.pathname).toBe(`/rooms/${room.id}`)
    await screen.findByRole('list', { name: 'Timeline' })
    expect(document.title).toBe('Lounge – uplink')
  })

  it('opens a message, reads it, and goes back to the list', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('j{Enter}')
    expect(await screen.findByText('Body of Second')).toBeTruthy()
    expect(location.pathname).toMatch(/^\/mail\/work\/INBOX\/\d+$/)
    const second = client.mail.list.value!.conversations.find((c) => c.latest.subject === 'Second')!.latest
    expect(server.labelsOf(second.id)).not.toContain(server.labelId('work', 'UNREAD'))
    // Reading quietly: no notice.
    expect(screen.queryByRole('status')).toBeNull()

    await user.keyboard('j')
    expect(await screen.findByText('Body of Third')).toBeTruthy()
    await user.keyboard('u')
    await screen.findByRole('listbox', { name: 'Messages' })
    expect(focusedSubject()).toBe('Third')
  })

  it('shows an HTML body in a sandbox, remote images only when asked, through the server, never pixels', async () => {
    const first = server.deliver('work', 'Newsletter')
    // As the server rewrites it.
    const html =
      '<p>Hello <img src="/api/remote-image/t.example?url=https%3A%2F%2Ft.example%2Fhello.gif">' +
      '<img width="1" height="1" src="/api/remote-pixel/t.example?url=https%3A%2F%2Ft.example%2Fopen.gif"></p>'
    server.html.set(first.message, html)
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    const frame = (await screen.findByTitle('Message body')) as HTMLIFrameElement
    // Never scripts: with allow-same-origin, they could lift the sandbox.
    expect(frame.getAttribute('sandbox')).not.toContain('allow-scripts')
    expect(frame.srcdoc).toContain(html)
    // Nor lookups of the hosts linked to, which tell DNS servers it was read.
    expect(frame.srcdoc).toContain('<meta http-equiv="x-dns-prefetch-control" content="off">')
    expect(frame.srcdoc).toContain('img-src data:;')
    expect(screen.getByText(/1 likely tracker blocked\./)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Show them' }))
    // By the host's path, exactly: not the pixel's.
    expect(frame.srcdoc).toContain(`img-src data: ${location.origin}/api/remote-image/t.example https://t.example;`)
    expect(screen.queryByText(/not shown/)).toBeNull()
  })

  it("shows remote images unasked by the user's rules, of a sender or a host, until asked not to", async () => {
    const first = server.deliver('work', 'Newsletter')
    const second = server.deliver('work', 'Another')
    const image = (host: string, name: string) =>
      `<img src="/api/remote-image/${host}?url=https%3A%2F%2F${host}%2F${name}.gif">`
    server.html.set(first.message, `<p>${image('a.example', '1')}${image('a.example', '2')}${image('b.example', '3')}</p>`)
    server.html.set(second.message, `<p>${image('a.example', '4')}${image('c.example', '5')}</p>`)
    const user = await start('/mail/work/INBOX')
    await user.keyboard('j{Enter}')
    let frame = (await screen.findByTitle('Message body')) as HTMLIFrameElement
    const csp = () => frame.srcdoc.match(/img-src ([^;]*);/)![1]
    // Through the server, or where it redirects to.
    const shown = (host: string) => `${location.origin}/api/remote-image/${host} https://${host}`
    expect(csp()).toBe('data:')
    await user.click(screen.getByRole('button', { name: 'Always show ▾' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'From bob@example.org',
      'From anyone at example.org',
      'Hosted at a.example (2 images), from anyone',
      'Hosted at b.example (1 image), from anyone',
    ])
    await user.click(screen.getByRole('menuitem', { name: 'Hosted at a.example (2 images), from anyone' }))
    await waitFor(() => expect(csp()).toBe(`data: ${shown('a.example')}`))
    expect(screen.getByText(/Some remote images are not shown\./)).toBeTruthy()
    // Whoever's mail they are in, as the server says.
    await user.keyboard('u')
    await user.keyboard('k{Enter}')
    await screen.findByRole('heading', { name: 'Another' })
    frame = (await screen.findByTitle('Message body')) as HTMLIFrameElement
    expect(csp()).toBe(`data: ${shown('a.example')}`)
    // All of a sender's.
    await user.click(screen.getByRole('button', { name: 'Always show ▾' }))
    await user.click(screen.getByRole('menuitem', { name: 'From bob@example.org' }))
    await waitFor(() => expect(csp()).toBe(`data: ${shown('a.example')} ${shown('c.example')}`))
    expect(screen.queryByText(/not shown/)).toBeNull()
    await user.click(within(frame.closest('section')!).getByRole('button', { name: 'More' }))
    await user.click(screen.getByRole('menuitem', { name: "Don't always show images from bob@example.org" }))
    await waitFor(() => expect(csp()).toBe(`data: ${shown('a.example')}`))
    await user.click(within(frame.closest('section')!).getByRole('button', { name: 'More' }))
    await user.click(screen.getByRole('menuitem', { name: "Don't always show images hosted at a.example" }))
    await waitFor(() => expect(csp()).toBe('data:'))
    expect(server.imageRules.size).toBe(0)
  })

  it("folds the quote of the mail answered, as Gmail does, but not a forward's", async () => {
    const reply = server.deliver('work', 'Re: Lunch')
    server.html.set(reply.message, '<p>Yes.</p><p>On Mon, Alice wrote:</p><blockquote>Lunch?</blockquote>')
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    const frame = (await screen.findByTitle('Message body')) as HTMLIFrameElement
    expect(frame.srcdoc).toContain('<div class="uplink-quote"><p>On Mon, Alice wrote:</p><blockquote>Lunch?</blockquote></div>')
    expect(frame.srcdoc).toContain('<html class="">')
    await user.click(screen.getByRole('button', { name: 'Show trimmed content' }))
    expect(frame.srcdoc).toContain('<html class="quote">')
    expect(screen.getByRole('button', { name: 'Hide trimmed content' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('folds the quote of a plain-text message', async () => {
    const reply = server.deliver('work', 'Re: Lunch')
    server.text.set(reply.message, 'Yes.\n\nOn Mon, Alice wrote:\n> Lunch?')
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    await screen.findByText('Yes.')
    expect(screen.queryByText(/Lunch\?/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show trimmed content' }))
    expect(screen.getByText(/> Lunch\?/)).toBeTruthy()
  })

  it('links the web and email addresses of a plain-text message', async () => {
    const mail = server.deliver('work', 'Links')
    server.text.set(mail.message, 'See www.dlang.org, or write to bob@example.com.')
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    const site = await screen.findByRole('link', { name: 'www.dlang.org' })
    expect(site.getAttribute('href')).toBe('https://www.dlang.org')
    expect(site.getAttribute('target')).toBe('_blank')
    expect(screen.getByRole('link', { name: 'bob@example.com' }).getAttribute('href')).toBe('mailto:bob@example.com')
    expect(site.closest('pre')!.textContent).toBe('See www.dlang.org, or write to bob@example.com.')
  })

  it('shows a forward whole', async () => {
    const forward = server.deliver('work', 'Fwd: Lunch')
    server.text.set(forward.message, 'See below.\n\nOn Mon, Alice wrote:\n> Lunch?')
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    await screen.findByText(/> Lunch\?/)
    expect(screen.queryByRole('button', { name: 'Show trimmed content' })).toBeNull()
  })

  it('lists the files attached to a message, to download', async () => {
    const first = server.deliver('work', 'With files')
    server.attachments.set(first.message, [
      { index: 0, name: null, mime: 'image/png', size: 10, inline: true },
      { index: 1, name: 'report.pdf', mime: 'application/pdf', size: 123456, inline: false },
    ])
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    const list = await screen.findByRole('list', { name: 'Attachments' })
    const link = within(list).getByRole('link', { name: 'report.pdf' })
    expect(link.getAttribute('href')).toBe(`/api/messages/${first.message}/attachments/1`)
    expect(link.getAttribute('download')).toBe('report.pdf')
    expect(list.textContent).toBe('report.pdf 121 KB')
  })

  it('archives the open message and returns to the list', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    await screen.findByText('Body of First')
    await user.keyboard('e')
    await screen.findByRole('listbox', { name: 'Messages' })
    expect(subjects()).toEqual(['Second', 'Third'])
  })

  it('labels with l', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('l')
    const dialog = screen.getByRole('dialog', { name: 'Label' })
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual([
      '☐Projects',
      '☐Travel',
    ])
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()

    // The filter has the focus as soon as the picker renders, before
    // effects run after paint, so typing straight on goes into it. (A
    // native event: testing-library's flush effects at once.)
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', bubbles: true }),
    )
    await new Promise((rendered) => setTimeout(rendered, 0))
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Filter labels' }))
    await user.keyboard('trav{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    const first = client.mail.list.value!.conversations[0].latest
    expect(server.labelsOf(first.id)).toContain(server.labelId('work', 'Travel'))
    expect(within(rows()[0]).getByText('Travel')).toBeTruthy()
  })

  it('moves to a label with v, out of the label on show', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('v')
    const dialog = screen.getByRole('dialog', { name: 'Move to' })
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual(['Projects', 'Travel'])
    const first = client.mail.list.value!.conversations[0].latest
    await user.keyboard('proj{Enter}')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    expect(server.labelsOf(first.id)).toContain(server.labelId('work', 'Projects'))
    expect(server.labelsOf(first.id)).not.toContain(server.labelId('work', 'INBOX'))

    // From a user label, back to the Inbox.
    await user.keyboard('gl')
    await user.keyboard('proj{Enter}')
    await waitFor(() => expect(subjects()).toEqual(['First']))
    await user.keyboard('v')
    expect(
      within(screen.getByRole('dialog', { name: 'Move to' }))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Inbox', 'Travel'])
    await user.keyboard('inbox{Enter}')
    await screen.findByText('No messages.')
    expect(server.labelsOf(first.id)).toContain(server.labelId('work', 'INBOX'))
    expect(server.labelsOf(first.id)).not.toContain(server.labelId('work', 'Projects'))
  })

  it('marks important with + or =, and not with -', async () => {
    const user = await start('/mail/work/INBOX')
    const important = server.labelId('work', 'IMPORTANT')
    const first = client.mail.list.value!.conversations[0].latest
    await user.keyboard('+')
    await waitFor(() => expect(server.labelsOf(first.id)).toContain(important))
    await user.keyboard('-')
    await waitFor(() => expect(server.labelsOf(first.id)).not.toContain(important))
    await user.keyboard('=')
    await waitFor(() => expect(server.labelsOf(first.id)).toContain(important))
  })

  it('selects read, unread, starred and unstarred messages with *', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('s{Shift>}i{/Shift}')
    await waitFor(() => expect(within(rows()[0]).getByTitle('Starred')).toBeTruthy())
    const selected = () => [...client.mail.selected.value].map((key) => client.mail.list.value!.conversations.find((c) => conversationKey(c) === key)!.latest.subject)
    await user.keyboard('*r')
    expect(selected()).toEqual(['First'])
    await user.keyboard('*u')
    expect(selected()).toEqual(['Second', 'Third'])
    await user.keyboard('*s')
    expect(selected()).toEqual(['First'])
    await user.keyboard('*t')
    expect(selected()).toEqual(['Second', 'Third'])
  })

  describe('toolbar', () => {
    const toolbar = () => within(screen.getByRole('toolbar', { name: 'Selection' }))
    const selectAll = () => toolbar().getByRole('checkbox', { name: 'Select all' }) as HTMLInputElement

    it('selects all or none by its box, which shows whether some are', async () => {
      const user = await start('/mail/work/INBOX')
      expect(selectAll().checked).toBe(false)
      expect(toolbar().queryByRole('button', { name: 'Archive' })).toBeNull()
      await user.keyboard('x')
      expect(selectAll().indeterminate).toBe(true)
      expect(toolbar().getByText('1 selected')).toBeTruthy()
      // Some selected, the box selects none, as Gmail's does.
      await user.click(selectAll())
      expect(client.mail.selected.value.size).toBe(0)
      await user.click(selectAll())
      expect(selectAll().checked).toBe(true)
      expect(selectAll().indeterminate).toBe(false)
      expect(client.mail.selected.value.size).toBe(3)
      // The click left the focus alone: keys still drive the list.
      expect(document.activeElement).toBe(screen.getByRole('listbox', { name: 'Messages' }))
    })

    it('selects from its menu', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Shift>}i{/Shift}')
      await user.click(toolbar().getByRole('button', { name: 'Select' }))
      await user.click(screen.getByRole('menuitem', { name: 'Unread' }))
      expect(screen.queryByRole('menu')).toBeNull()
      await waitFor(() => expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual(['false', 'true', 'true']))
    })

    it('acts on the selection, not the focused conversation', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('jxjxkk')
      expect(focusedSubject()).toBe('First')
      await user.click(toolbar().getByRole('button', { name: 'Mark as read' }))
      await waitFor(() => expect(toolbar().getByRole('button', { name: 'Mark as unread' })).toBeTruthy())
      expect(rows().map((row) => /unread/.test(row.className))).toEqual([true, false, false])
      await user.click(toolbar().getByRole('button', { name: 'More' }))
      await user.click(screen.getByRole('menuitem', { name: 'Add star' }))
      await waitFor(() => expect(rows().map((row) => within(row).getByRole('button', { name: 'Star' }).getAttribute('aria-pressed'))).toEqual(['false', 'true', 'true']))
      await user.click(toolbar().getByRole('button', { name: 'Archive' }))
      await waitFor(() => expect(subjects()).toEqual(['First']))
      expect(rows()[0].className).toMatch(/unread/)
      // Nothing is selected now: the actions are gone.
      expect(toolbar().queryByRole('button', { name: 'Archive' })).toBeNull()
    })

    it('reports spam, and in Spam, says not spam', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('x')
      await user.click(toolbar().getByRole('button', { name: 'Report spam' }))
      await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
      await user.click(screen.getByRole('link', { name: /^Spam/ }))
      await waitFor(() => expect(subjects()).toEqual(['First']))
      await user.click(selectAll())
      await user.click(toolbar().getByRole('button', { name: 'Not spam' }))
      await screen.findByText('No messages.')
    })

    it('says more are loading at the end of those loaded, and loads them as it shows', async () => {
      for (let i = 0; i < PAGE; i++) server.deliver('work', `Bulk ${i}`)
      await start('/mail/work/INBOX')
      expect(rows()).toHaveLength(PAGE)
      scrolledTo(screen.getByText('Loading more…'))
      await waitFor(() => expect(rows()).toHaveLength(PAGE + 3))
      expect(screen.queryByText('Loading more…')).toBeNull()
    })

    it('selects every match, loaded or not, counted, and acts on them all', async () => {
      for (let i = 0; i < PAGE; i++) server.deliver('work', `Bulk ${i}`)
      const user = await start('/mail/work/INBOX')
      await user.click(selectAll())
      expect(rows()).toHaveLength(PAGE)
      const offer = await toolbar().findByRole('button', { name: `Select all ${PAGE + 3} conversations in this list` })
      expect(toolbar().getByText(`All ${PAGE} conversations shown are selected.`, { exact: false })).toBeTruthy()
      await user.click(offer)
      expect(toolbar().getByText(`${PAGE + 3} selected`)).toBeTruthy()
      // Flagging adds a to-do each: of those shown only.
      expect((toolbar().getByRole('button', { name: 'Flag for follow-up' }) as HTMLButtonElement).disabled).toBe(true)
      // Clearing it selects none.
      await user.click(toolbar().getByRole('button', { name: 'Clear selection' }))
      expect(client.mail.selected.value.size).toBe(0)
      await user.click(selectAll())
      await user.click(await toolbar().findByRole('button', { name: /^Select all \d+ conversations/ }))

      await user.click(toolbar().getByRole('button', { name: 'Mark as read' }))
      // Loaded or not, none is unread.
      const unread = async () => {
        const response = await server.request({ type: 'list_entries', query: 'label:UNREAD', after: null, limit: 500 })
        return response.type === 'conversations' ? response.conversations.length : null
      }
      await waitFor(async () => expect(await unread()).toBe(0))
      expect(server.requests.findLast((r) => r.type === 'act_on_conversations')).toMatchObject({
        conversations: { type: 'matching', query: 'account:work label:INBOX' },
        action: { type: 'read', read: true },
      })
      // Done, none are selected.
      expect(client.mail.selected.value.size).toBe(0)
      expect(toolbar().queryByRole('button', { name: 'Clear selection' })).toBeNull()
    })

    it('labels the selection from its picker', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('xjx')
      await user.click(toolbar().getByRole('button', { name: 'Label' }))
      await user.keyboard('proj{Enter}')
      const projects = server.labelId('work', 'Projects')
      const [first, second] = client.mail.list.value!.conversations
      await waitFor(() => expect(server.labelsOf(second.latest.id)).toContain(projects))
      expect(server.labelsOf(first.latest.id)).toContain(projects)
    })
  })

  describe('conversation toolbar', () => {
    const toolbar = () => within(screen.getByRole('toolbar', { name: 'Conversation actions' }))
    const openedSubject = () => screen.getByRole('article').querySelector('h1')!.textContent

    it('says where the conversation is in the list, and goes to its neighbours and back', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Enter}')
      await screen.findByText('Body of First')
      expect(toolbar().getByText(/of 3/).textContent).toBe('1 of 3')
      expect((toolbar().getByRole('button', { name: 'Newer' }) as HTMLButtonElement).disabled).toBe(true)
      await user.click(toolbar().getByRole('button', { name: 'Older' }))
      await screen.findByText('Body of Second')
      expect(toolbar().getByText(/of 3/).textContent).toBe('2 of 3')
      await user.click(toolbar().getByRole('button', { name: 'Newer' }))
      await screen.findByText('Body of First')
      await user.click(toolbar().getByRole('button', { name: 'Back to the list' }))
      await screen.findByRole('listbox', { name: 'Messages' })
      expect(document.activeElement).toBe(screen.getByRole('listbox', { name: 'Messages' }))
    })

    it('counts "many" while more are to load, and loads them as the end nears', async () => {
      for (let i = 0; i < PAGE; i++) server.deliver('work', `Bulk ${i}`)
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Enter}')
      expect((await toolbar().findByText(/of many/)).textContent).toBe('1 of many')
      await user.keyboard('u')
      await user.click(rows()[PAGE - 1])
      await waitFor(() => expect(toolbar().getByText(/ of /).textContent).toBe(`${PAGE} of ${PAGE + 3}`))
      expect((toolbar().getByRole('button', { name: 'Older' }) as HTMLButtonElement).disabled).toBe(false)
    })

    it('archives the conversation, leaving it for the list', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Enter}')
      await screen.findByText('Body of First')
      await user.click(toolbar().getByRole('button', { name: 'Archive' }))
      await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    })

    it('marks it unread, leaving it for the list, and stars it and marks it important from its menu', async () => {
      const user = await start('/mail/work/INBOX')
      await user.keyboard('{Enter}')
      await screen.findByText('Body of First')
      await user.click(toolbar().getByRole('button', { name: 'More' }))
      await user.click(screen.getByRole('menuitem', { name: 'Add star' }))
      await waitFor(() => expect(within(screen.getByRole('article')).getAllByTitle('Starred').length).toBeGreaterThan(0))
      expect(openedSubject()).toMatch(/First/)
      // Important or not, it offers the other.
      const important = server.labelId('work', 'IMPORTANT')
      const [first] = client.mail.list.value!.conversations
      await user.click(toolbar().getByRole('button', { name: 'More' }))
      await user.click(screen.getByRole('menuitem', { name: 'Mark as important' }))
      await waitFor(() => expect(server.labelsOf(first.latest.id)).toContain(important))
      await user.click(toolbar().getByRole('button', { name: 'More' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Mark as not important' }))
      await waitFor(() => expect(server.labelsOf(first.latest.id)).not.toContain(important))
      await user.click(await toolbar().findByRole('button', { name: 'Mark as unread' }))
      await screen.findByRole('listbox', { name: 'Messages' })
      await waitFor(() => expect(rows()[0].className).toMatch(/unread/))
    })
  })

  it('archives the open message with ] or [, opening the older or newer one', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('j{Enter}')
    await screen.findByText('Body of Second')
    await user.keyboard(']')
    await screen.findByText('Body of Third')
    expect(server.labelsOf(client.mail.list.value!.conversations[0].latest.id)).toContain(server.labelId('work', 'INBOX'))
    await user.keyboard('[[')
    await screen.findByText('Body of First')
    // Nothing newer: back to the list.
    await user.keyboard('[[')
    await screen.findByText('No messages.')
  })

  it('stars and unstars with a row\'s star, staying in the list', async () => {
    const user = await start('/mail/work/INBOX')
    const star = () => within(rows()[1]).getByRole('button', { name: 'Star' })
    expect(star().getAttribute('aria-pressed')).toBe('false')
    await user.click(star())
    await waitFor(() => expect(star().getAttribute('aria-pressed')).toBe('true'))
    expect(server.labelsOf(client.mail.list.value!.conversations[1].latest.id)).toContain(server.labelId('work', 'STARRED'))
    expect(location.pathname).toBe('/mail/work/INBOX')
    await user.click(star())
    await waitFor(() => expect(star().getAttribute('aria-pressed')).toBe('false'))
  })

  it('shows which messages have files attached', async () => {
    server.deliver('work', 'Report').has_attachments = true
    await start('/mail/work/INBOX')
    expect(within(rows()[0]).getByTitle('Has attachments')).toBeTruthy()
    expect(within(rows()[1]).queryByTitle('Has attachments')).toBeNull()
  })

  it('stars with s and marks unread with Shift+u', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('s')
    expect(within(rows()[0]).getByTitle('Starred')).toBeTruthy()
    await user.keyboard('s')
    expect(within(rows()[0]).queryByTitle('Starred')).toBeNull()

    await user.keyboard('{Shift>}i{/Shift}')
    expect(rows()[0].className).not.toMatch(/unread/)
    await user.keyboard('{Shift>}u{/Shift}')
    expect(rows()[0].className).toMatch(/unread/)
  })

  it('trashes with #, which hides the message from every other list', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('l')
    await user.keyboard('proj{Enter}')
    await user.keyboard('#')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    await user.click(screen.getByRole('link', { name: /^Projects/ }))
    await screen.findByText('No messages.')
    await user.click(screen.getByRole('link', { name: /^Trash/ }))
    await waitFor(() => expect(subjects()).toEqual(['First']))

    await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    await screen.findByText('No messages.')
    await user.keyboard('gi')
    await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
  })

  it('lists All Mail with g a: archived mail too, but not trash', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    await user.keyboard('#')
    await waitFor(() => expect(subjects()).toEqual(['Third']))
    await user.keyboard('ga')
    expect(location.pathname).toBe('/all/work')
    await waitFor(() => expect(subjects()).toEqual(['First', 'Third']))
    expect(screen.getByRole('link', { name: 'All Mail' }).getAttribute('aria-current')).toBe('page')
    await user.keyboard('{Enter}')
    expect(location.pathname).toMatch(/^\/all\/work\/\d+$/)
    await screen.findByText('Body of First')
  })

  it('reports spam with !, and in Spam, ! moves it back to the Inbox', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('!')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    await user.click(screen.getByRole('link', { name: /^Spam/ }))
    await waitFor(() => expect(subjects()).toEqual(['First']))
    await user.keyboard('!')
    await screen.findByText('No messages.')
    await user.keyboard('gi')
    await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
  })

  it('searches from the box that / focuses', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('/')
    const box = screen.getByRole<HTMLInputElement>('searchbox')
    const scope = 'is:mail account:work label:INBOX '
    expect(document.activeElement).toBe(box)
    expect(box.value).toBe(scope)
    expect([box.selectionStart, box.selectionEnd]).toEqual([scope.length, scope.length])
    box.setSelectionRange(3, 3)
    box.blur()
    box.focus()
    expect([box.selectionStart, box.selectionEnd]).toEqual([3, 3])
    box.setSelectionRange(scope.length, scope.length)
    await user.keyboard('second{Enter}')
    expect(location.pathname).toBe('/search/' + encodeURIComponent(scope + 'second'))
    await waitFor(() => expect(subjects()).toEqual(['Second']))

    await user.keyboard('/')
    screen.getByRole<HTMLInputElement>('searchbox').select()
    await user.keyboard('second{Enter}')
    expect(location.pathname).toBe('/search/second')
    await waitFor(() => expect(subjects()).toEqual(['Second']))
  })

  it('restores the trailing space when navigation keeps the same scope', async () => {
    const user = await start('/mail/work/INBOX')
    const scope = 'is:mail account:work label:INBOX'
    const box = () => screen.getByRole<HTMLInputElement>('searchbox')
    await user.keyboard('/{Backspace}{Enter}')
    expect(location.pathname).toBe('/search/' + encodeURIComponent(scope))
    expect(box().value).toBe(scope + ' ')
    await user.keyboard('/{Backspace}')
    await backInHistory()
    await waitFor(() => {
      expect(location.pathname).toBe('/mail/work/INBOX')
      expect(box().value).toBe(scope + ' ')
    })

    await user.keyboard('/{Backspace}{Enter}')
    await user.keyboard('/{Backspace}{Enter}')
    expect(box().value).toBe(scope + ' ')
    await user.keyboard('/second{Enter}')
    expect(location.pathname).toBe('/search/' + encodeURIComponent(scope + ' second'))
  })

  it.each([
    ['/search/second', 'second'],
    ['/search/second%20OR%20third', '(second OR third)'],
    ['/search//second%20OR%20third', '(second OR third)'],
    ['/search/bucket:Inbox', 'bucket:Inbox'],
  ])('restores the prefill on Back without duplicating %s', async (path, prefill) => {
    history.replaceState(null, '', '/mail/work/INBOX')
    history.pushState(null, '', path)
    const user = await start(path)
    const box = () => screen.getByRole<HTMLInputElement>('searchbox')
    expect(box().value).toBe(prefill + ' ')
    const length = history.length
    await user.keyboard('/{Enter}')
    expect(history.length).toBe(length)
    expect(location.pathname).toBe(path)

    await user.keyboard('/stale')
    expect(box().value).toBe(prefill + ' stale')
    await backInHistory()
    await waitFor(() => expect(box().value).toBe('is:mail account:work label:INBOX '))
    expect(location.pathname).toBe('/mail/work/INBOX')
  })

  it('searches from the not-found page for an unmatched search URL', async () => {
    history.replaceState(null, '', '/search/second/a/b')
    render(<App client={client} status={signal('open')} />)
    client.reset()
    await screen.findByText(/Nothing is here/)
    const user = userEvent.setup()
    await user.keyboard('/second{Enter}')
    expect(location.pathname).toBe('/search/second')
    await waitFor(() => expect(subjects()).toEqual(['Second']))
  })

  it('discards unsent text when history reaches another entry at the same search URL', async () => {
    const user = await start('/search/second')
    const box = () => screen.getByRole<HTMLInputElement>('searchbox')
    history.pushState(null, '', '/search/second')
    await user.keyboard('/stale')
    expect(box().value).toBe('second stale')
    await backInHistory()
    await waitFor(() => expect(box().value).toBe('second '))
    expect(location.pathname).toBe('/search/second')

    await user.keyboard('/draft')
    await backInHistory(1)
    await waitFor(() => expect(box().value).toBe('second '))
    expect(location.pathname).toBe('/search/second')
  })

  it('keeps an open conversation in its previous scope when a bucket stops listing it', async () => {
    const spam = server.deliver('work', 'Spam review', ['SPAM'])
    server.html.set(spam.message, '<p>Review this spam.</p>')
    const fake = server as unknown as {
      listItems: typeof server['listItems']
      changeWindows: typeof server['changeWindows']
    }
    const listItems = fake.listItems.bind(fake)
    let definition = 'label:SPAM'
    vi.spyOn(fake, 'listItems').mockImplementation((query, after, limit) =>
      listItems(query === 'bucket:Review' ? definition : query, after, limit),
    )
    const user = await start('/search/bucket:Review')
    await user.click(screen.getByRole('option', { name: /Spam review/ }))
    await screen.findByTitle('Message body')

    definition = 'label:INBOX'
    fake.changeWindows()
    await waitFor(() => expect(client.mail.list.value?.scope?.type).toBe('except'))
    expect(screen.getByRole('heading', { name: 'Spam review' })).toBeTruthy()
    expect(screen.getByTitle<HTMLIFrameElement>('Message body').srcdoc).toContain('Review this spam.')
  })

  it('preserves a trailing U+FEFF in a bucket search', async () => {
    const name = 'Invisible\uFEFF'
    const home = server as unknown as { homeBuckets: typeof server['homeBuckets'] }
    const inbox = home.homeBuckets().find((bucket) => bucket.name === 'Inbox')!
    vi.spyOn(home, 'homeBuckets').mockReturnValue([{ ...inbox, name }])
    const query = `bucket:${name}`
    const path = '/search/' + encodeURIComponent(query)
    const user = await start('/mail/work/INBOX')
    await user.keyboard('/')
    const box = screen.getByRole<HTMLInputElement>('searchbox')
    await user.clear(box)
    await user.type(box, query + ' {Enter}')
    expect(location.pathname).toBe(path)
  })

  it('narrows every alternative of the current search', async () => {
    server.deliver('work', 'Alpha alone')
    server.deliver('work', 'Beta needle')
    const user = await start('/search/' + encodeURIComponent('alpha OR beta'))
    await waitFor(() => expect(subjects()).toEqual(expect.arrayContaining(['Alpha alone', 'Beta needle'])))
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('(alpha OR beta) ')
    await user.keyboard('/needle{Enter}')
    expect(location.pathname).toBe('/search/' + encodeURIComponent('(alpha OR beta) needle'))
    await waitFor(() => expect(subjects()).toEqual(['Beta needle']))
  })

  it('searches within Spam when typing after its scope', async () => {
    server.deliver('work', 'Quixotic spam', ['SPAM'])
    server.deliver('work', 'Quixotic inbox')
    const user = await start('/mail/work/SPAM')
    const scope = 'is:mail account:work label:SPAM '
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe(scope)
    await user.keyboard('/quixotic{Enter}')
    expect(location.pathname).toBe('/search/' + encodeURIComponent(scope + 'quixotic'))
    await waitFor(() => expect(subjects()).toEqual(['Quixotic spam']))
  })

  it.each([
    ['/inbox', 'is:mail in:inbox '],
    ['/all/work', 'is:mail account:work '],
  ])('prefills the search box on %s', async (path, scope) => {
    await start(path)
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe(scope)
  })

  it('clears the scope when leaving mail for Home, Drafts and History', async () => {
    server.addAccount('personal')
    const user = await start('/inbox')
    const box = () => screen.getByRole<HTMLInputElement>('searchbox').value
    for (const [link, path] of [
      [/^Home/, '/'],
      [/^Drafts/, '/drafts'],
      [/^History/, '/history'],
    ] as const) {
      expect(box()).toBe('is:mail in:inbox ')
      await user.click(screen.getByRole('link', { name: link }))
      expect(location.pathname).toBe(path)
      await waitFor(() => expect(box()).toBe(''))
      await user.click(screen.getByRole('link', { name: /^All inboxes/ }))
      expect(location.pathname).toBe('/inbox')
      await waitFor(() => expect(box()).toBe('is:mail in:inbox '))
    }
  })

  it('explains search, with examples to try', async () => {
    const user = await start('/mail/work/INBOX')
    await user.click(screen.getByRole('link', { name: 'Search help' }))
    expect(location.pathname).toBe('/help/search')
    await user.click(screen.getByRole('link', { name: 'in:inbox' }))
    expect(location.pathname).toBe('/search/in%3Ainbox')
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('in:inbox ')
  })

  it('jumps to labels with g', async () => {
    server.deliver('work', 'Outgoing', ['SENT'])
    const user = await start('/mail/work/INBOX')
    await user.keyboard('gt')
    expect(location.pathname).toBe('/mail/work/SENT')
    await screen.findByText('Outgoing')
  })

  it('takes g s as a sequence, without starring the message as s alone would', async () => {
    const user = await start('/mail/work/INBOX')
    const first = client.mail.list.value!.conversations[0].latest
    await user.keyboard('gs')
    expect(location.pathname).toBe('/mail/work/STARRED')
    await screen.findByText('No messages.')
    expect(server.labelsOf(first.id)).not.toContain(server.labelId('work', 'STARRED'))
    expect(server.requests.filter((r) => r.type === 'modify_labels')).toEqual([])
  })

  it('shows the shortcuts with ?', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('?')
    const help = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    // Those of the view on show first, then the rest.
    const here = within(help).getByRole('region', { name: 'Here' })
    expect(within(here).getByText('Archive')).toBeTruthy()
    expect(within(here).queryByText('Today (in the calendar)')).toBeNull()
    expect(within(within(help).getByRole('region', { name: 'Elsewhere' })).getByText('Today (in the calendar)')).toBeTruthy()
    const formatShortcut = within(help).getByRole('row', { name: /Switch between plain text and HTML/ })
    expect(within(formatShortcut).getByText('Ctrl+Shift+0')).toBeTruthy()
    // Focused, it scrolls by keys; they reach nothing behind it, and ?
    // again closes it.
    expect(document.activeElement).toBe(help)
    await user.keyboard('j')
    expect(focusedSubject()).toBe('First')
    await user.keyboard('?')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('listbox', { name: 'Messages' }))
    await user.keyboard('?{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(location.pathname).toBe('/mail/work/INBOX')
  })
})

describe('Microsoft 365', () => {
  let memo: Entry
  beforeEach(() => {
    server.addM365Account('office', ['Inbox/Projects'], ['Red'])
    memo = server.deliver('office', 'Memo')
  })

  it('lists the well-known folders in the nav, its drafts as Outlook’s', async () => {
    await start('/mail/office/INBOX')
    const office = within(screen.getByRole('navigation'))
      .getByText('office@example.com')
      .closest('section')!
    expect(
      within(office as HTMLElement)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual([
      'Inbox1',
      'Starred',
      'Important',
      'Sent',
      'Outlook drafts',
      'Archive',
      'Spam',
      'Trash',
      'All Mail',
      // Under an Inbox of its own, not a label: the folder's path.
      'Projects',
      'Red',
    ])
    expect(within(office as HTMLElement).getByRole('button', { name: 'Collapse Inbox' })).toBeTruthy()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Gmail drafts' })).toBeTruthy()
  })

  it('opens every account’s Inbox as one, saying whose each message is', async () => {
    const user = await start('/inbox')
    expect(subjects()).toEqual(['Memo', 'First', 'Second', 'Third'])
    expect(rows().map((row) => row.querySelector('[class*=account]')!.textContent)).toEqual([
      'office@example.com',
      'work@example.com',
      'work@example.com',
      'work@example.com',
    ])
    const nav = screen.getByRole('navigation')
    const all = within(nav).getByRole('link', { name: /All inboxes/ })
    expect(all.textContent).toBe('All inboxes4')
    expect(all.getAttribute('aria-current')).toBe('page')

    // Archiving takes a message off the list; one moved back joins it.
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
    server.relabel(memo.id, server.labelId('office', 'INBOX'), true)
    await waitFor(() => expect(subjects()).toEqual(['Memo', 'First', 'Second', 'Third']))

    // g i goes to the Inbox of the account on show, or else to all.
    await user.keyboard('gi')
    expect(location.pathname).toBe('/inbox')
    await user.keyboard('gs')
    expect(location.pathname).toBe('/mail/work/STARRED')
    await user.keyboard('gi')
    expect(location.pathname).toBe('/mail/work/INBOX')
  })

  it('moves to a folder with v, and labels with categories only', async () => {
    const user = await start('/mail/office/INBOX')
    await user.keyboard('l')
    expect(
      within(screen.getByRole('dialog', { name: 'Label' }))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['☐Red'])
    await user.keyboard('{Escape}')

    await user.keyboard('v')
    expect(
      within(screen.getByRole('dialog', { name: 'Move to' }))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Sent', 'Outlook drafts', 'Archive', 'Spam', 'Trash', 'Inbox/Projects'])
    await user.keyboard('proj{Enter}')
    await screen.findByText('No messages.')
    expect(server.labelsOf(memo.id)).toContain(server.labelId('office', 'Inbox/Projects'))
    expect(server.labelsOf(memo.id)).not.toContain(server.labelId('office', 'INBOX'))
  })
})

const formatting = () => within(screen.getByRole('toolbar', { name: 'Message formatting' }))

function selectEditorText(text: Node, from: number, to = from) {
  document.getSelection()!.setBaseAndExtent(text, from, text, to)
  fireEvent(document, new Event('selectionchange'))
}

describe('rich editor', () => {
  const url = 'https://example.org/path'
  const linkedText = `<p>Read <a href="${url}">documentation</a></p>`

  async function openBody() {
    const user = await start()
    await user.keyboard('c')
    await screen.findByRole('button', { name: 'Switch to plain text' })
    const body = screen.getByLabelText('Body').querySelector<HTMLElement>('.ProseMirror')!
    body.focus()
    return { body, user }
  }

  function paste(body: HTMLElement, plain: string, html = '') {
    // jsdom has no native clipboard payload. Dispatch the browser event with both MIME types.
    fireEvent.paste(body, {
      clipboardData: {
        types: html ? ['text/plain', 'text/html'] : ['text/plain'],
        getData: (type: string) => ({ 'text/plain': plain, 'text/html': html })[type] ?? '',
      },
    })
  }

  function typeText(body: HTMLElement, input: string) {
    // jsdom does not perform native contenteditable text input.
    const { editor } = body as HTMLElement & { editor: Editor }
    const view = editor.view
    const { from, to } = view.state.selection
    const insert = () => view.state.tr.insertText(input, from, to)
    if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, input, insert))) {
      view.dispatch(insert())
    }
  }

  async function savedBody(html: string) {
    const [draft] = server.drafts.values()
    await waitFor(() => expect(server.drafts.get(draft.id)!.content.body).toBe(html))
  }

  it('visually distinguishes a pasted HTML link that is saved in the draft', async () => {
    const { body } = await openBody()
    paste(body, 'Read documentation', linkedText)
    const link = within(body).getByRole('link', { name: 'documentation' })
    expect(link.getAttribute('href')).toBe(url)
    await savedBody(body.innerHTML)

    // Vitest skips stylesheet processing. Apply the production CSS with the
    // same local class name that Vite provides to the components in this test.
    const stylesheet = document.createElement('style')
    stylesheet.textContent = readFileSync('src/styles.css', 'utf8')
      .replace("@import './theme.css';", () => readFileSync('src/theme.css', 'utf8'))
      + readFileSync('src/editor/content.module.css', 'utf8')
        .replace('.content', `.${contentStyles.content}`)
        .replace(/:global\(([^)]+)\)/g, '$1')
    document.head.append(stylesheet)
    try {
      link.parentElement!.style.color = 'rgb(20, 30, 40)'
      const linkStyle = getComputedStyle(link)
      expect(linkStyle.textDecoration).toBe('underline')
      expect(linkStyle.color).toBeTruthy()
      expect(linkStyle.color).not.toBe(getComputedStyle(link.parentElement!).color)
    } finally {
      stylesheet.remove()
    }
  })

  it('links only the URL when plain clipboard text is pasted at a caret', async () => {
    const { body } = await openBody()
    paste(body, 'Existing line: ')
    paste(body, url)
    expect(body.textContent).toBe(`Existing line: ${url}`)
    const link = within(body).getByRole('link')
    expect(link.textContent).toBe(url)
    expect(link.getAttribute('href')).toBe(url)
    await savedBody(body.innerHTML)
  })

  it('uses the selected text as the label for a pasted URL', async () => {
    const { body } = await openBody()
    paste(body, 'Existing line')
    const selection = document.getSelection()!
    const line = body.firstElementChild!.firstChild!
    selection.setBaseAndExtent(line, 0, line, line.textContent!.length)
    fireEvent(document, new Event('selectionchange'))

    paste(body, url)
    // Pasting over a selection deliberately preserves the selected label.
    const link = within(body).getByRole('link', { name: 'Existing line' })
    expect(body.textContent).toBe('Existing line')
    expect(link.getAttribute('href')).toBe(url)
    await savedBody(body.innerHTML)
  })

  it.each(['X', ' some text'])('keeps text input %j outside the preceding link', async (suffix) => {
    const { body } = await openBody()
    paste(body, url, `<p><a href="${url}">${url}</a></p>`)
    const link = within(body).getByRole('link', { name: url })
    document.getSelection()!.collapse(link.firstChild!, url.length)
    fireEvent(document, new Event('selectionchange'))

    typeText(body, suffix)

    const updatedLink = within(body).getByRole('link', { name: url })
    expect(updatedLink.getAttribute('href')).toBe(url)
    expect(updatedLink.nextSibling).toBeInstanceOf(Text)
    expect(updatedLink.nextSibling!.textContent).toBe(suffix)
    expect(body.textContent).toBe(url + suffix)
  })

  it('autolinks a typed URL followed by a space', async () => {
    const { body } = await openBody()
    typeText(body, url)
    expect(within(body).queryByRole('link')).toBeNull()
    typeText(body, ' ')
    const link = within(body).getByRole('link', { name: url })
    expect(link.getAttribute('href')).toBe(url)
    expect(body.textContent).toBe(url + ' ')
  })

  describe('compose formatting', () => {
    it('sends the selected draft text intact with Ctrl+Enter', async () => {
      const { body, user } = await openBody()
      await user.type(screen.getByRole('textbox', { name: 'To' }), 'bob@example.org')
      body.focus()
      paste(body, 'Keep this text')
      await savedBody('<p>Keep this text</p>')
      selectEditorText(body.querySelector('p')!.firstChild!, 0, 'Keep this text'.length)
      const { editor } = body as HTMLElement & { editor: Editor }
      expect(editor.state.selection.empty).toBe(false)
      const updated = vi.fn()
      editor.on('update', updated)

      await user.keyboard('{Control>}{Enter}{/Control}')
      await waitFor(() => expect(server.outbox.map(({ draft }) => draft.content.body)).toEqual(['<p>Keep this text</p>']))
      // The form can submit the previous state even if the editor changed during keydown.
      expect(updated).not.toHaveBeenCalled()
    })

    it('inserts a hard break in the draft with Shift+Enter', async () => {
      const { body } = await openBody()
      paste(body, 'FirstSecond')
      selectEditorText(body.querySelector('p')!.firstChild!, 'First'.length)
      fireEvent.keyDown(body, { key: 'Enter', shiftKey: true })
      await savedBody('<p>First<br>Second</p>')
    })

    it.each([
      [/^Bold /, 'strong', 'b'],
      [/^Italic /, 'em', 'i'],
      [/^Underline /, 'u', 'u'],
      [/^Strikethrough /, 's', '{Shift>}X{/Shift}'],
      [/^Bulleted list /, 'ul', '{Shift>}[Digit8]{/Shift}'],
      [/^Numbered list /, 'ol', '{Shift>}[Digit7]{/Shift}'],
      [/^Quote /, 'blockquote', '{Shift>}[Digit9]{/Shift}'],
    ] as const)('toggles %s by button and shortcut and reports caret state', async (name, tag, key) => {
      const { body, user } = await openBody()
      paste(body, 'Format me\nStay plain')
      const firstText = () => body.querySelector('p')!.firstChild!
      selectEditorText(firstText(), 0, 'Format me'.length)
      const button = formatting().getByRole('button', { name })
      expect(button.getAttribute('aria-pressed')).toBe('false')
      await user.click(button)
      expect(body.querySelector(tag)?.textContent).toBe('Format me')
      await savedBody(body.innerHTML)
      const formatted = body.innerHTML

      selectEditorText(body.lastElementChild!.firstChild!, 1)
      await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('false'))
      const selected = body.querySelector(tag)!
      const formattedText = (selected.querySelector('p') ?? selected).firstChild!
      selectEditorText(formattedText, 1)
      await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))

      selectEditorText(formattedText, 0, 'Format me'.length)
      await user.click(button)
      expect(body.querySelector(tag)).toBeNull()
      await savedBody(body.innerHTML)

      selectEditorText(firstText(), 0, 'Format me'.length)
      const { editor } = body as HTMLElement & { editor: Editor }
      const handleKeyDown = vi.spyOn(editor.view.props, 'handleKeyDown')
      await user.keyboard(`{Control>}${key}{/Control}`)
      expect(body.innerHTML).toBe(formatted)
      expect(handleKeyDown).toHaveReturnedWith(true)
      await savedBody(formatted)
    })

    it.each(['button', 'shortcut'])('clears only emphasis formatting via %s', async (method) => {
      const { body, user } = await openBody()
      paste(body, 'Intro\nKeep link\nEnd', `<p>Intro</p><blockquote><ul><li><p><strong><em><u><s><a href="${url}">Keep link</a></s></u></em></strong></p></li></ul></blockquote><p>End</p>`)
      const formattedLink = within(body).getByRole('link')
      expect(formattedLink.closest('blockquote ul li')).toBeTruthy()
      const linkText = document.createTreeWalker(formattedLink, NodeFilter.SHOW_TEXT).nextNode()!
      expect(body.querySelectorAll('strong, em, u, s')).toHaveLength(4)
      selectEditorText(linkText, 0, 'Keep link'.length)
      if (method === 'button') await user.click(formatting().getByRole('button', { name: /^Clear formatting / }))
      else await user.keyboard('{Control>}[Backslash]{/Control}')
      expect(body.querySelector('strong, em, u, s')).toBeNull()
      const link = body.querySelector('blockquote ul li a')
      expect(link?.getAttribute('href')).toBe(url)
      expect(link?.textContent).toBe('Keep link')
      await savedBody(body.innerHTML)
    })

    it('can undo and redo a formatting change through the toolbar', async () => {
      const { body, user } = await openBody()
      paste(body, 'Format me')
      const text = body.querySelector('p')!.firstChild!
      selectEditorText(text, 0, 'Format me'.length)
      await user.click(formatting().getByRole('button', { name: /^Bold / }))
      expect(body.querySelector('strong')?.textContent).toBe('Format me')
      await user.click(formatting().getByRole('button', { name: /^Undo / }))
      expect(body.innerHTML).toBe('<p>Format me</p>')
      await user.click(formatting().getByRole('button', { name: /^Redo / }))
      await savedBody('<p><strong>Format me</strong></p>')
    })

    it('opens the switcher with Ctrl+K in Subject', async () => {
      const { user } = await openBody()
      await user.click(screen.getByRole('textbox', { name: 'Subject' }))
      await user.keyboard('{Control>}k{/Control}')
      expect(await screen.findByRole('listbox', { name: 'Views' })).toBeTruthy()
      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
    })

    it.each([false, true])('can leave the body for the switcher and keep the draft (dialog open: %s)', async (openLink) => {
      const { body, user } = await openBody()
      paste(body, 'Keep this draft')
      const [draft] = server.drafts.values()
      if (openLink) {
        await user.keyboard('{Control>}k{/Control}')
        expect(screen.getByRole('dialog', { name: 'Edit link' })).toBeTruthy()
        expect(screen.queryByRole('listbox', { name: 'Views' })).toBeNull()
        await user.keyboard('{Escape}')
        expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
        expect(document.activeElement).toBe(body)
        expect(screen.getByRole('textbox', { name: 'Subject' })).toBeTruthy()
        expect(location.pathname).toBe(`/compose/${draft.id}`)
      }
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Subject' })).toBeNull())
      await user.keyboard('{Control>}k{/Control}')
      expect(await screen.findByRole('listbox', { name: 'Views' })).toBeTruthy()
      await savedBody('<p>Keep this draft</p>')
    })

    it('adds a link to selected text with Ctrl+K and Enter', async () => {
      const { body, user } = await openBody()
      await user.type(screen.getByRole('textbox', { name: 'To' }), 'bob@example.org')
      body.focus()
      paste(body, 'Read more')
      selectEditorText(body.querySelector('p')!.firstChild!, 0, 'Read more'.length)
      await user.keyboard('{Control>}k{/Control}')
      const input = within(screen.getByRole('dialog', { name: 'Edit link' })).getByRole('textbox', { name: 'URL' })
      expect(document.activeElement).toBe(input)
      await user.type(input, url)
      await user.keyboard('{Enter}')
      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      expect(document.activeElement).toBe(body)
      const link = within(body).getByRole('link', { name: 'Read more' })
      expect(link.getAttribute('href')).toBe(url)
      await savedBody(body.innerHTML)
      expect(server.requests.some((request) => request.type === 'send_draft')).toBe(false)
    })

    it.each([
      ['example.net', 'https://example.net'],
      ['http://example.net/path', 'http://example.net/path'],
      ['mailto:mail@example.net', 'mailto:mail@example.net'],
      ['tel:+123456789', 'tel:+123456789'],
      ['ftp://example.net', 'ftp://example.net'],
    ])('resolves %s to %s in the link dialog', async (value, href) => {
      const { body, user } = await openBody()
      await user.keyboard('{Control>}k{/Control}')
      await user.type(screen.getByRole('textbox', { name: 'URL' }), `${value}{Enter}`)
      expect(within(body).getByRole('link').getAttribute('href')).toBe(href)
      await savedBody(body.innerHTML)
    })

    it('abandons link editing when focus moves to Subject', async () => {
      const { body, user } = await openBody()
      paste(body, 'Read documentation', linkedText)
      const link = within(body).getByRole('link')
      selectEditorText(link.firstChild!, 3)
      await user.click(await screen.findByRole('button', { name: 'Edit link' }))
      const input = screen.getByRole('textbox', { name: 'URL' })
      await user.clear(input)
      await user.type(input, 'https://example.net')
      expect(input).toBe(document.activeElement)

      const subject = screen.getByRole('textbox', { name: 'Subject' })
      await user.click(subject)
      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      expect(subject).toBe(document.activeElement)
      expect(link.getAttribute('href')).toBe(url)
    })

    it('returns focus to the body when a remote edit cancels the link dialog', async () => {
      const { body, user } = await openBody()
      paste(body, 'Earlier text')
      await savedBody('<p>Earlier text</p>')
      selectEditorText(body.querySelector('p')!.firstChild!, 'Earlier text'.length)
      await user.keyboard('{Control>}k{/Control}')
      const input = screen.getByRole('textbox', { name: 'URL' })
      await user.type(input, 'example.net')
      expect(input).toBe(document.activeElement)

      const { editor } = body as HTMLElement & { editor: Editor }
      const selectionUpdated = vi.fn()
      editor.on('selectionUpdate', selectionUpdated)
      const [draft] = server.drafts.values()
      act(() => server.editElsewhere(draft.id, 'body', { offset: 3, delete: 'Earlier', insert: 'Current' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull())
      expect(document.activeElement).toBe(body)
      expect(body.textContent).toBe('Current text')
      expect(selectionUpdated).not.toHaveBeenCalled()
      await user.keyboard('c')
      expect(server.requests.filter((op) => op.type === 'create_draft')).toHaveLength(1)
      expect(location.pathname).toBe(`/compose/${draft.id}`)
    })

    it.each([
      'leave the switcher open', 'switch to To-dos', 'switch away and come back',
    ])('can %s while Escape waits for a save', async (destination) => {
      const { body, user } = await openBody()
      const request = server.request.bind(server)
      let release!: () => void
      let started!: () => void
      const saving = new Promise<void>((resolve) => { release = resolve })
      const sent = new Promise<void>((resolve) => { started = resolve })
      vi.spyOn(server, 'request').mockImplementation(async (op) => {
        if (op.type === 'edit_draft' && op.field === 'body') {
          started()
          await saving
        }
        return request(op)
      })
      typeText(body, 'Keep the pending edit')
      const [draft] = server.drafts.values()
      const back = vi.spyOn(history, 'back')
      try {
        await user.keyboard('{Escape}')
        await sent
        expect(screen.getByRole('form', { name: 'Compose' })).toBeTruthy()
        await user.keyboard('{Control>}k{/Control}')
        expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
        expect(await screen.findByRole('listbox', { name: 'Views' })).toBeTruthy()
        if (destination !== 'leave the switcher open') {
          await user.keyboard('to-dos{Enter}')
          await screen.findByRole('region', { name: 'To-dos' })
          expect(location.pathname).toBe('/todos')
          if (destination === 'switch away and come back') {
            await backInHistory()
            await screen.findByRole('form', { name: 'Compose' })
            back.mockClear()
          }
        }
      } finally {
        await act(async () => {
          release()
          await client.drafts.session(draft.id).flush()
        })
      }
      await savedBody('<p>Keep the pending edit</p>')
      if (destination === 'leave the switcher open') {
        await waitFor(() => expect(screen.queryByRole('form', { name: 'Compose' })).toBeNull())
        expect(screen.getByRole('listbox', { name: 'Views' })).toBeTruthy()
      } else {
        expect(back).not.toHaveBeenCalled()
        expect(location.pathname).toBe(destination === 'switch to To-dos' ? '/todos' : `/compose/${draft.id}`)
      }
    })

    it('lets Ctrl+K open the switcher after Escape cannot save the draft', async () => {
      const { body, user } = await openBody()
      const request = server.request.bind(server)
      vi.spyOn(server, 'request').mockImplementation((op) =>
        op.type === 'edit_draft' && op.field === 'body'
          ? Promise.reject(new Error('Could not save draft'))
          : request(op),
      )
      typeText(body, 'Keep the unsaved draft')
      const [draft] = server.drafts.values()
      await user.keyboard('{Escape}')
      await screen.findByText('Could not save draft')
      await user.keyboard('{Control>}k{/Control}')

      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      expect(await screen.findByRole('listbox', { name: 'Views' })).toBeTruthy()
      expect(body.textContent).toBe('Keep the unsaved draft')
      expect(server.drafts.has(draft.id)).toBe(true)
      expect(location.pathname).toBe(`/compose/${draft.id}`)
    })

    it('focuses the plain body when another tab switches format during link editing', async () => {
      const { body, user } = await openBody()
      typeText(body, 'Draft before switch')
      await savedBody('<p>Draft before switch</p>')
      await user.keyboard('{Control>}k{/Control}')
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'URL' }))

      const [draft] = server.drafts.values()
      act(() => { server.formatElsewhere(draft.id, 'plain', 'Draft before switch') })
      const plain = await screen.findByRole('textbox', { name: 'Body' })
      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      expect(plain).toHaveProperty('value', 'Draft before switch')
      expect(document.activeElement).toBe(plain)
      await user.keyboard('c')
      expect(server.requests.filter((op) => op.type === 'create_draft')).toHaveLength(1)
      expect(location.pathname).toBe(`/compose/${draft.id}`)
    })

    it('offers a new link instead of editing either of two selected links', async () => {
      const { body, user } = await openBody()
      const other = 'https://example.net'
      paste(body, 'LeftRight', `<p><a href="${url}">Left</a><a href="${other}">Right</a></p>`)
      const [left, right] = body.querySelectorAll('a')
      selectEditorText(left.firstChild!, 1)
      expect(await screen.findByRole('button', { name: 'Edit link' })).toBeTruthy()
      document.getSelection()!.setBaseAndExtent(left.firstChild!, 1, right.firstChild!, 4)
      fireEvent(document, new Event('selectionchange'))
      await waitFor(() => expect(formatting().getByRole('button', { name: /^Link / }).getAttribute('aria-pressed')).toBe('false'))
      expect(screen.queryByRole('button', { name: 'Edit link' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Remove link' })).toBeNull()

      await user.keyboard('{Control>}k{/Control}')
      const input = screen.getByRole('textbox', { name: 'URL' })
      expect(input).toHaveProperty('value', '')
      await user.type(input, 'https://example.com/new{Enter}')
      expect([...body.querySelectorAll('a')].map((link) => [link.getAttribute('href'), link.textContent])).toEqual([
        [url, 'L'],
        ['https://example.com/new', 'eftRigh'],
        [other, 't'],
      ])
      await savedBody(body.innerHTML)
    })

    it('abandons link editing if the editor selection moves while the URL has focus', async () => {
      const { body, user } = await openBody()
      paste(body, 'Read documentation', linkedText)
      const link = within(body).getByRole('link')
      selectEditorText(link.firstChild!, 3)
      await user.keyboard('{Control>}k{/Control}')
      expect(screen.getByRole('textbox', { name: 'URL' })).toBe(document.activeElement)

      const { editor } = body as HTMLElement & { editor: Editor }
      act(() => { editor.commands.setTextSelection(2) })
      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      expect(link.getAttribute('href')).toBe(url)
    })

    it('focuses the URL field when Ctrl+K is pressed inside the open dialog', async () => {
      const { user } = await openBody()
      await user.keyboard('{Control>}k{/Control}')
      const input = screen.getByRole('textbox', { name: 'URL' })
      await user.type(input, 'example.net{Tab}')
      expect(screen.getByRole('button', { name: 'Apply' })).toBe(document.activeElement)
      await user.keyboard('{Control>}k{/Control}')
      expect(input).toBe(document.activeElement)
      expect(input).toHaveProperty('value', 'example.net')
      expect(screen.queryByRole('listbox', { name: 'Views' })).toBeNull()
    })

    it.each([
      'javascript:alert(1)', 'example.net.', '/relative/path', '#section', '//example.net', 'callto:123',
      'https:example.net', 'https:/example.net',
    ])('refuses %s as a link destination', async (value) => {
      const { body, user } = await openBody()
      await user.click(formatting().getByRole('button', { name: /^Link / }))
      const dialog = within(screen.getByRole('dialog', { name: 'Edit link' }))
      await user.type(dialog.getByRole('textbox', { name: 'URL' }), `${value}{Enter}`)
      expect(dialog.getByRole('alert').textContent).toBe('This URL is not allowed.')
      expect(within(body).queryByRole('link')).toBeNull()
    })

    it('shows the link controls only while the caret is in a link', async () => {
      const { body } = await openBody()
      paste(body, 'Read documentation now', `<p>Read <a href="${url}">documentation</a> now</p>`)
      const link = within(body).getByRole('link', { name: 'documentation' })
      const toolbar = formatting()
      expect(toolbar.queryByRole('link')).toBeNull()
      selectEditorText(link.firstChild!, 3)
      expect((await toolbar.findByRole('link', { name: url })).getAttribute('href')).toBe(url)
      expect(toolbar.getByRole('button', { name: 'Edit link' })).toBeTruthy()

      selectEditorText(body.querySelector('p')!.lastChild!, 4)
      await waitFor(() => expect(toolbar.queryByRole('link')).toBeNull())
      expect(toolbar.queryByRole('button', { name: 'Edit link' })).toBeNull()
    })

    it('does not target either of two different links touching the caret', async () => {
      const { body, user } = await openBody()
      paste(body, 'LeftRight', `<p><a href="${url}">Left</a><a href="https://example.net">Right</a></p>`)
      const left = within(body).getByRole('link', { name: 'Left' })
      selectEditorText(left.firstChild!, 1)
      expect(await screen.findByRole('button', { name: 'Edit link' })).toBeTruthy()

      selectEditorText(left.firstChild!, 'Left'.length)
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit link' })).toBeNull())
      expect(screen.queryByRole('button', { name: 'Remove link' })).toBeNull()
      await user.keyboard('{Control>}k{/Control}')
      expect(screen.getByRole('textbox', { name: 'URL' })).toHaveProperty('value', '')
    })

    it('targets a link where the caret separates runs with the same href', async () => {
      const { body, user } = await openBody()
      paste(body, 'xy', `<p><a href="${url}"><strong>x</strong>y</a></p>`)
      selectEditorText(body.querySelector('strong')!.firstChild!, 1)
      expect((await screen.findByRole('link', { name: url })).getAttribute('href')).toBe(url)
      await user.keyboard('{Control>}k{/Control}')
      expect(screen.getByRole('textbox', { name: 'URL' })).toHaveProperty('value', url)
    })

    it.each(['empty URL', 'Remove'])('shows the link bar at the caret and unlinks via %s', async (method) => {
      const { body, user } = await openBody()
      paste(body, 'Read documentation', linkedText)
      const link = within(body).getByRole('link', { name: 'documentation' })
      selectEditorText(link.firstChild!, 3)
      const preview = await screen.findByRole('link', { name: url })
      expect(preview.getAttribute('href')).toBe(url)
      expect(preview.getAttribute('target')).toBe('_blank')
      const { editor } = body as HTMLElement & { editor: Editor }
      const transactions = vi.fn()
      editor.on('transaction', transactions)
      if (method === 'Remove') {
        await user.click(screen.getByRole('button', { name: 'Remove link' }))
      } else {
        await user.click(screen.getByRole('button', { name: 'Edit link' }))
        const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'URL' })
        expect(input.value).toBe(url)
        await user.clear(input)
        await user.keyboard('{Enter}')
      }
      expect(within(body).queryByRole('link')).toBeNull()
      expect(screen.queryByRole('link', { name: url })).toBeNull()
      expect(transactions).toHaveBeenCalledWith(expect.objectContaining({
        transaction: expect.objectContaining({ scrolledIntoView: true }),
      }))
      await savedBody('<p>Read documentation</p>')
    })

    it.each(['# x', '- x', '1. x', '> x', '**x**', '---'])('saves typed %j as literal text', async (input) => {
      const { body } = await openBody()
      for (const char of input) typeText(body, char)
      await savedBody(`<p>${input.replace('>', '&gt;')}</p>`)
    })

    it('pastes Markdown emphasis as literal text', async () => {
      const { body } = await openBody()
      paste(body, '**x**')
      await savedBody('<p>**x**</p>')
    })

    it('flattens pasted preformatted text without introducing nonbreaking spaces', async () => {
      const { body } = await openBody()
      const code = 'count =  2\nprint(count)'
      paste(body, code, `<pre><code>${code}</code></pre>`)
      await savedBody('<p>count =  2<br>print(count)</p>')
    })

    it.each([
      {
        shape: 'heading, preformatted text, inline code and rule',
        legacy: '<h1>Heading</h1><pre><code>line 1\n\tline   <em>2</em></code></pre><p>A <code>code</code> sample</p><hr>',
        flattened: '<p>Heading</p><p>line 1<br>\tline   <em>2</em></p><p>A code sample</p>',
        reparsed: '<p>Heading</p><p>line 1<br>line <em>2</em></p><p>A code sample</p>',
      },
      {
        shape: 'whitespace-only pre block',
        legacy: '<p>First</p><pre><code>\n\n</code></pre><p>Last</p>',
        flattened: '<p>First</p><p><br><br></p><p>Last</p>',
      },
      {
        shape: 'pre block with blank and indented lines before a terminal list',
        legacy: '<h1>Heading</h1><pre><code>one\n\n  two</code></pre><ul><li><p>Last</p></li></ul>',
        flattened: '<p>Heading</p><p>one<br><br>  two</p><ul><li><p>Last</p></li></ul><p></p>',
        reparsed: '<p>Heading</p><p>one<br><br>two</p><ul><li><p>Last</p></li></ul><p></p>',
      },
    ])('keeps text and line breaks through legacy reopen with $shape', async ({ legacy, flattened, reparsed = flattened }) => {
      const request = server.request.bind(server)
      vi.spyOn(server, 'request').mockImplementation((op) =>
        request(op.type === 'create_draft' ? { ...op, content: { ...op.content, body: legacy } } : op),
      )
      const { body, user } = await openBody()
      selectEditorText(body.querySelector('p')!.firstChild!, 1)
      await user.click(screen.getByRole('textbox', { name: 'Subject' }))
      await user.keyboard('Keep original')
      const [draft] = server.drafts.values()
      await waitFor(() => expect(server.drafts.get(draft.id)?.content.subject).toBe('Keep original'))
      expect(server.drafts.get(draft.id)?.content.body).toBe(legacy)
      expect(server.requests.some((op) => op.type === 'edit_draft' && op.field === 'body')).toBe(false)

      const insert = (element: HTMLElement, text: string) => {
        element.focus()
        const { editor } = element as HTMLElement & { editor: Editor }
        act(() => { editor.commands.setTextSelection(1) })
        typeText(element, text)
      }
      insert(body, 'Edited ')
      await savedBody(flattened.replace('<p>', '<p>Edited '))
      expect(server.drafts.get(draft.id)?.content.body).not.toMatch(/\u00a0|&nbsp;/i)

      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('form', { name: 'Compose' })).toBeNull())
      await backInHistory(1)
      await screen.findByRole('form', { name: 'Compose' })
      const reopened = screen.getByLabelText('Body').querySelector<HTMLElement>('.ProseMirror')!
      expect(reopened).not.toBe(body)
      insert(reopened, 'Reopened ')
      await savedBody(reparsed.replace('<p>', '<p>Reopened Edited '))
      expect(server.drafts.get(draft.id)?.content.body).not.toMatch(/\u00a0|&nbsp;/i)
    })

    it('removes formatting controls when another tab discards the draft', async () => {
      const { user } = await openBody()
      await user.keyboard('{Control>}k{/Control}')
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'URL' }))
      expect(formatting().getByRole<HTMLButtonElement>('button', { name: /^Bold / }).disabled).toBe(false)
      const [draft] = server.drafts.values()
      await server.request({ type: 'delete_draft', draft: draft.id })
      await screen.findByText('This draft was sent or discarded.')
      expect(screen.queryByRole('toolbar', { name: 'Message formatting' })).toBeNull()
      expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      // With the draft gone, the app's standard focus fallback takes over.
      await user.keyboard('{Shift}')
      expect(resting()).toBe(true)
    })

    it('shows the Quote button pressed in the quoted part of an HTML reply', async () => {
      const message = server.deliver('work', 'HTML message')
      server.html.set(message.message, '<p>Quoted message</p>')
      const user = await start()
      await user.keyboard('{Enter}')
      await screen.findByTitle('Message body')
      await user.keyboard('r')
      await screen.findByRole('toolbar', { name: 'Message formatting' })
      const body = screen.getByLabelText('Body').querySelector<HTMLElement>('.ProseMirror')!
      const quote = body.querySelector('blockquote p')!
      expect(quote.textContent).toBe('Body of HTML message')
      selectEditorText(quote.firstChild!, 1)
      await waitFor(() => expect(formatting().getByRole('button', { name: /^Quote / }).getAttribute('aria-pressed')).toBe('true'))
    })
  })

  describe('event descriptions', () => {
    async function openEvent() {
      server.addM365Account('office', [])
      const user = await start()
      await user.click(screen.getByRole('link', { name: 'Calendar' }))
      await screen.findByRole('region', { name: 'Calendar' })
      await user.keyboard('c')
      const form = within(await screen.findByRole('form', { name: 'New event' }))
      const subject = form.getByRole('textbox', { name: 'Subject' })
      await user.type(subject, 'Planning')
      const body = form.getByLabelText('Description').querySelector<HTMLElement>('.ProseMirror')!
      body.focus()
      return { user, form, subject, body }
    }

    async function expectCreatedBody(body: string | RegExp) {
      await waitFor(() => expect(server.eventRequests).toEqual([
        expect.objectContaining({
          type: 'create_event',
          fields: expect.objectContaining({ body: typeof body === 'string' ? body : expect.stringMatching(body) }),
        }),
      ]))
    }

    it('saves the selected event description intact with Ctrl+Enter', async () => {
      const { user, body } = await openEvent()
      paste(body, 'Keep this text')
      selectEditorText(body.querySelector('p')!.firstChild!, 0, 'Keep this text'.length)
      const { editor } = body as HTMLElement & { editor: Editor }
      expect(editor.state.selection.empty).toBe(false)
      const updated = vi.fn()
      editor.on('update', updated)

      await user.keyboard('{Control>}{Enter}{/Control}')
      await expectCreatedBody('<p>Keep this text</p>')
      expect(updated).not.toHaveBeenCalled()
    })

    it('inserts a hard break in the event description with Shift+Enter', async () => {
      const { user, form, body } = await openEvent()
      paste(body, 'FirstSecond')
      selectEditorText(body.querySelector('p')!.firstChild!, 'First'.length)
      fireEvent.keyDown(body, { key: 'Enter', shiftKey: true })
      await user.click(form.getByRole('button', { name: 'Save' }))
      await expectCreatedBody('<p>First<br>Second</p>')
    })

    it('saves a pasted HTML link', async () => {
      const { user, form, body } = await openEvent()
      paste(body, 'Read documentation', linkedText)
      const link = within(body).getByRole('link', { name: 'documentation' })
      expect(link.getAttribute('href')).toBe(url)
      const html = body.innerHTML
      await user.click(form.getByRole('button', { name: 'Save' }))
      await expectCreatedBody(html)
    })

    it('saves bold applied with the formatting toolbar', async () => {
      const { user, form, body } = await openEvent()
      paste(body, 'Planning notes')
      selectEditorText(body.querySelector('p')!.firstChild!, 0, 'Planning notes'.length)
      const toolbar = within(form.getByRole('toolbar', { name: 'Message formatting' }))
      await user.click(toolbar.getByRole('button', { name: /^Bold / }))
      expect(body.querySelector('strong')?.textContent).toBe('Planning notes')
      await user.click(form.getByRole('button', { name: 'Save' }))
      await expectCreatedBody('<p><strong>Planning notes</strong></p>')
    })

    it('saves a numbered list applied with Ctrl+Shift+7', async () => {
      const { user, form, body } = await openEvent()
      paste(body, 'First topic')
      await user.keyboard('{Control>}{Shift>}[Digit7]{/Shift}{/Control}')
      expect(body.querySelector('ol li')?.textContent).toBe('First topic')
      await user.click(form.getByRole('button', { name: 'Save' }))
      await expectCreatedBody(/<ol><li><p>First topic<\/p><\/li><\/ol>/)
    })

    it('saves a link applied with Ctrl+K in the description', async () => {
      const { user, form, body } = await openEvent()
      paste(body, 'Read more')
      selectEditorText(body.querySelector('p')!.firstChild!, 0, 'Read more'.length)
      await user.keyboard('{Control>}k{/Control}')
      const dialog = form.getByRole('dialog', { name: 'Edit link' })
      expect(screen.queryByRole('listbox', { name: 'Views' })).toBeNull()
      await user.type(within(dialog).getByRole('textbox', { name: 'URL' }), `${url}{Enter}`)
      expect(within(body).getByRole('link', { name: 'Read more' }).getAttribute('href')).toBe(url)
      await user.click(form.getByRole('button', { name: 'Save' }))
      await expectCreatedBody(/<a\b[^>]*href="https:\/\/example\.org\/path"[^>]*>Read more<\/a>/)
    })

    it('closes the link dialog on Escape and the event editor on a second Escape', async () => {
      const { user, form, body } = await openEvent()
      await user.keyboard('{Control>}k{/Control}')
      expect(form.getByRole('dialog', { name: 'Edit link' })).toBeTruthy()
      const { editor } = body as HTMLElement & { editor: Editor }
      const transactions = vi.fn()
      editor.on('transaction', transactions)
      await user.keyboard('{Escape}')
      expect(transactions).toHaveBeenCalledWith(expect.objectContaining({
        transaction: expect.objectContaining({ scrolledIntoView: true }),
      }))
      expect(form.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
      expect(screen.getByRole('form', { name: 'New event' }).contains(body)).toBe(true)
      expect(document.activeElement).toBe(body)
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('form', { name: 'New event' })).toBeNull())
      await screen.findByRole('region', { name: 'Calendar' })
    })

    it('opens the switcher with Ctrl+K in Subject', async () => {
      const { user, form, subject } = await openEvent()
      await user.click(subject)
      await user.keyboard('{Control>}k{/Control}')
      expect(await screen.findByRole('listbox', { name: 'Views' })).toBeTruthy()
      expect(form.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
    })

    it('saves a typed Markdown list marker as literal text', async () => {
      const { user, form, body } = await openEvent()
      for (const char of '- x') typeText(body, char)
      await user.click(form.getByRole('button', { name: 'Save' }))
      await expectCreatedBody('<p>- x</p>')
    })
  })
})

describe('compose', () => {
  it('composes with c, saves as typed, and sends with Ctrl+Enter', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('c')
    const to = await screen.findByRole('textbox', { name: 'To' })
    expect(location.pathname).toMatch(/^\/compose\//)
    expect(document.activeElement).toBe(to)
    await user.keyboard('bob@example.org')
    await user.click(screen.getByRole('textbox', { name: 'Subject' }))
    await user.keyboard('Lunch')
    const [draft] = server.drafts.values()
    await waitFor(() => expect(draft.id && server.drafts.get(draft.id)!.content.subject).toBe('Lunch'))
    expect(server.drafts.get(draft.id)!.content.to).toBe('bob@example.org')
    // Opening it changed nothing else: as another tab opening it at once
    // would too, and the two would add up.
    expect(server.drafts.get(draft.id)!.content.body).toBe('')

    // Shortcuts work from within the fields, and nowhere else.
    await user.keyboard('{Control>}{Enter}{/Control}')
    await screen.findByText("Sent 'Lunch'")
    expect(server.outbox.map((i) => i.draft.content.subject)).toEqual(['Lunch'])
    expect(location.pathname).toBe('/mail/work/INBOX')

    // Undo puts it back in the drafts.
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(server.drafts.size).toBe(1))
    expect(server.outbox).toEqual([])
    await user.keyboard('gd')
    const drafts = await screen.findByRole('list', { name: 'Drafts' })
    expect(within(drafts).getByText('Lunch')).toBeTruthy()
  })

  it('sends from an identity typed or picked, the account\'s own address without one', async () => {
    server.addAccount('home', [], [
      { address: 'me@example.net', name: 'Me' },
      { domain: 'shop.example', name: 'Shop' },
    ])
    server.deliver('home', 'Hello')
    const user = await start('/mail/home/INBOX')
    await user.keyboard('c')
    const from = (await screen.findByRole('combobox', { name: 'From' })) as HTMLInputElement
    expect(from.value).toBe('')
    expect(from.placeholder).toBe('home@example.com')
    const offered = [...from.list!.querySelectorAll('option')].map((o) => o.value)
    expect(offered).toEqual(['home@example.com', 'me@example.net'])
    await user.click(from)
    await user.keyboard('bob@Shop.Example')
    await screen.findByText('As Shop')
    const [draft] = server.drafts.values()
    await waitFor(() => expect(server.drafts.get(draft.id)!.content.from).toBe('bob@Shop.Example'))
    await user.clear(from)
    await user.keyboard('bob@example.org')
    await screen.findByText('Not one of the account’s addresses')
  })

  it('replies to the open message with r', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    await screen.findByText('Body of First')
    await user.keyboard('r')
    const subject = await screen.findByRole('textbox', { name: 'Subject' })
    // Writing starts in the body, at once: keys pressed next go there.
    const body = screen.getByRole('textbox', { name: 'Body' }) as HTMLTextAreaElement
    expect(document.activeElement).toBe(body)
    await user.keyboard('My reply')
    expect(body.value).toMatch(/^My reply\n\n[\s\S]*\n> Body of First/)
    expect((subject as HTMLInputElement).value).toBe('Re: First')
    expect((screen.getByRole('textbox', { name: 'To' }) as HTMLInputElement).value).toBe('Bob <bob@example.org>')
    const [draft] = server.drafts.values()
    expect(draft.in_reply_to).toBe(client.mail.list.value!.conversations[0].latest.message)
    expect(draft.content.format).toBe('plain')
    // Escape goes back, which the window does later: until it has, the
    // compose window is open, and its going back would be the next test's.
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Subject' })).toBeNull())
    await screen.findByText('Body of First')
  })

  it('starts typing at the top of a new plain draft', async () => {
    server.addAccount('plain', [], [], 'plain')
    server.deliver('plain', 'Hello')
    const user = await start('/mail/plain/INBOX')
    await user.keyboard('c')
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Body' })
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'To' }))
    body.focus()
    await user.keyboard('My note')
    expect(body.value).toBe('My note')
  })

  it('keeps HTML format when Ctrl+Shift+7 is pressed in the compose body', async () => {
    const user = await start()
    await user.keyboard('c')
    await screen.findByRole('button', { name: 'Switch to plain text' })
    const body = screen.getByLabelText('Body').querySelector<HTMLElement>('.ProseMirror')!
    body.focus()
    expect(document.activeElement).toBe(body)

    await user.keyboard('{Control>}{Shift>}[Digit7]{/Shift}{/Control}')

    expect(server.requests.filter((r) => r.type === 'set_draft_format')).toEqual([])
    expect(screen.getByRole('button', { name: 'Switch to plain text' })).toBeTruthy()
  })

  it('locks the body during both directions of a format conversion', async () => {
    const request = server.request.bind(server)
    let release!: () => void
    let received!: () => void
    const delay = () => {
      const sent = new Promise<void>((resolve) => { received = resolve })
      const pending = new Promise<void>((resolve) => { release = resolve })
      return { sent, pending }
    }
    let conversion = delay()
    vi.spyOn(server, 'request').mockImplementation(async (op) => {
      if (op.type !== 'set_draft_format') return request(op)
      received()
      await conversion.pending
      const body = op.format === 'plain' ? 'Saved text' : '<p>Saved text</p>'
      return { type: 'dispatched', tx_log_id: server.formatElsewhere(op.draft, op.format, body) }
    })

    const user = await start()
    await user.keyboard('c')
    const rich = () => screen.getByLabelText('Body').querySelector<HTMLElement>('.ProseMirror')!
    const toPlain = await screen.findByRole('button', { name: 'Switch to plain text' })
    expect(rich().getAttribute('contenteditable')).toBe('true')
    rich().focus()
    await user.keyboard('{Control>}k{/Control}')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'URL' }))
    await user.click(toPlain)
    await conversion.sent
    expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull()
    for (const button of formatting().getAllByRole<HTMLButtonElement>('button')) expect(button.disabled).toBe(true)
    expect(rich().getAttribute('contenteditable')).toBe('false')
    await user.keyboard('Ignored')
    expect(rich().textContent).toBe('')
    release()

    const plain = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Body' })
    await waitFor(() => expect(plain.readOnly).toBe(false))
    expect(plain.value).toBe('Saved text')
    expect(document.activeElement).toBe(plain)
    expect(screen.queryByRole('toolbar', { name: 'Message formatting' })).toBeNull()
    conversion = delay()
    plain.focus()
    await user.click(screen.getByRole('button', { name: 'Switch to HTML' }))
    await conversion.sent
    expect(plain.readOnly).toBe(true)
    await user.keyboard('Ignored')
    expect(plain.value).toBe('Saved text')
    release()
    await waitFor(() => expect(rich().getAttribute('contenteditable')).toBe('true'))
    expect(rich().textContent).toBe('Saved text')
    expect(document.activeElement).toBe(rich())
    selectEditorText(rich().querySelector('p')!.firstChild!, 0, 'Saved text'.length)
    await user.click(formatting().getByRole('button', { name: /^Bold / }))
    const [draft] = server.drafts.values()
    await waitFor(() => expect(server.drafts.get(draft.id)?.content.body).toBe('<p><strong>Saved text</strong></p>'))
  })

  it.each(['Switch to HTML', 'Send', 'Escape'])('keeps unsaved text if %s cannot flush', async (action) => {
    const user = await start()
    await user.keyboard('{Enter}')
    await screen.findByText('Body of First')
    await user.keyboard('r')
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Body' })
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' })
    const toggle = screen.getByRole<HTMLButtonElement>('button', { name: 'Switch to HTML' })
    const request = server.request.bind(server)
    const failing = vi.spyOn(server, 'request').mockImplementation((op) =>
      op.type === 'edit_draft' ? Promise.reject(new Error('Could not save draft')) : request(op),
    )

    await user.keyboard('Unsaved text')
    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(action === 'Send' ? send : toggle)

    await screen.findByText('Could not save draft')
    await waitFor(() => {
      expect(toggle.disabled).toBe(false)
      expect(send.disabled).toBe(false)
      expect(body.readOnly).toBe(false)
    })
    expect(body.value).toMatch(/^Unsaved text\n/)
    expect(failing.mock.calls.map(([op]) => op.type)).toContain('edit_draft')
    expect(failing.mock.calls.map(([op]) => op.type)).not.toContain('set_draft_format')
    expect(failing.mock.calls.map(([op]) => op.type)).not.toContain('send_draft')
    expect(screen.getByRole('textbox', { name: 'Body' })).toBe(body)
  })

  it.each(['Switch to HTML', 'Send', 'Escape'])('aborts %s if a remote switch discards the body during flush', async (action) => {
    const user = await start()
    await user.keyboard('{Enter}')
    await screen.findByText('Body of First')
    await user.keyboard('r')
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Body' })
    const subject = screen.getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
    const [draft] = server.drafts.values()
    const session = client.drafts.session(draft.id)
    const request = server.request.bind(server)
    let release!: () => void
    let received!: () => void
    const started = new Promise<void>((resolve) => { received = resolve })
    const pending = new Promise<void>((resolve) => { release = resolve })
    const spy = vi.spyOn(server, 'request').mockImplementation(async (op) => {
      if (op.type === 'edit_draft' && op.field === 'body') {
        received()
        await pending
      }
      return request(op)
    })

    await user.keyboard('Unsaved body')
    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(screen.getByRole('button', { name: action }))
    await started
    act(() => {
      fireEvent.input(subject, { target: { value: 'Pending subject' } })
      server.formatElsewhere(draft.id, 'html', '<p>Remote HTML body</p>')
      // A second switch makes the local toggle's target different again.
      server.formatElsewhere(draft.id, 'plain', 'Remote plain body')
    })
    await screen.findByText('Unsaved body edits were discarded because the draft format changed.')
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Switch to HTML' }).disabled).toBe(false))
    release()

    await waitFor(() => expect(server.drafts.get(draft.id)?.content.subject).toBe('Pending subject'))
    await waitFor(() => expect(session.state.value).toBe('saved'))
    await new Promise(requestAnimationFrame)
    expect(server.drafts.get(draft.id)?.content.body).toBe('Remote plain body')
    expect(screen.getByRole('textbox', { name: 'Body' })).toBe(body)
    expect(body.value).toBe('Remote plain body')
    expect(spy.mock.calls.map(([op]) => op.type)).not.toContain('set_draft_format')
    expect(spy.mock.calls.map(([op]) => op.type)).not.toContain('send_draft')
  })

  it('shows a subject save failure alongside a dismissible body discard notice', async () => {
    const user = await start()
    await user.keyboard('{Enter}')
    await screen.findByText('Body of First')
    await user.keyboard('r')
    const body = await screen.findByRole('textbox', { name: 'Body' })
    const subject = screen.getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
    const [draft] = server.drafts.values()
    let failSubject!: (error: Error) => void
    const started = new Promise<void>((resolve) => {
      vi.spyOn(server, 'request').mockImplementationOnce(() => {
        resolve()
        return new Promise((_resolve, reject) => { failSubject = reject })
      })
    })
    act(() => {
      fireEvent.input(subject, { target: { value: 'Unsaved subject' } })
      fireEvent.input(body, { target: { value: 'Unsaved body' } })
    })
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await started
    act(() => { server.formatElsewhere(draft.id, 'html', '<p>Remote body</p>') })
    const notice = await screen.findByText('Unsaved body edits were discarded because the draft format changed.')
    failSubject(new Error('Connection lost'))
    await screen.findByText('Connection lost')
    expect(notice.isConnected).toBe(true)
    expect(subject.value).toBe('Unsaved subject')

    await user.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(notice.isConnected).toBe(false)
    expect(screen.getByText('Connection lost')).toBeTruthy()
  })

  it('replies from the address the message was sent to', async () => {
    server.addAccount('home', [], [{ domain: 'shop.example', name: 'Shop' }])
    const sent = server.deliver('home', 'Order')
    server.recipients.set(sent.message, {
      to_addrs: ['undisclosed-recipients:;'],
      delivered_to: ['home@example.com', 'home+fwd@example.com'],
      original_to: ['orders@shop.example'],
    })
    const user = await start('/mail/home/INBOX')
    await user.keyboard('{Enter}')
    await screen.findByText('Body of Order')
    await user.keyboard('r')
    const from = (await screen.findByRole('combobox', { name: 'From' })) as HTMLInputElement
    expect(from.value).toBe('orders@shop.example')
    await screen.findByText('As Shop')
    const [draft] = server.drafts.values()
    expect(draft.content.from).toBe('orders@shop.example')
  })

  it('attaches files, and removes them', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('c')
    await screen.findByRole('textbox', { name: 'To' })
    await user.upload(screen.getByLabelText('Files to attach'), [
      new File(['hello'], 'hello.txt', { type: 'text/plain' }),
      new File(['%PDF'], 'report.pdf', { type: 'application/pdf' }),
    ])
    const list = await screen.findByRole('list', { name: 'Attachments' })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2))
    expect(list.textContent).toBe('hello.txt 5 B×report.pdf 4 B×')
    const [draft] = server.drafts.values()
    expect(server.drafts.get(draft.id)!.attachments.map((a) => [a.name, a.mime])).toEqual([
      ['hello.txt', 'text/plain'],
      ['report.pdf', 'application/pdf'],
    ])
    await user.click(within(list).getByRole('button', { name: 'Remove hello.txt' }))
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1))
    expect(server.drafts.get(draft.id)!.attachments.map((a) => a.name)).toEqual(['report.pdf'])
  })

  it('forwards the files of the open message with f', async () => {
    const first = server.deliver('work', 'With files')
    server.attachments.set(first.message, [
      { index: 0, name: null, mime: 'image/png', size: 10, inline: true },
      { index: 1, name: 'minutes.pdf', mime: 'application/pdf', size: 2048, inline: false },
    ])
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Enter}')
    await screen.findByRole('list', { name: 'Attachments' })
    await user.keyboard('f')
    const subject = await screen.findByRole('textbox', { name: 'Subject' })
    expect((subject as HTMLInputElement).value).toBe('Fwd: With files')
    const forwarded = await screen.findByRole('list', { name: 'Attachments' })
    expect(forwarded.textContent).toBe('minutes.pdf 2 KB×')
    const body = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Body' })
    body.focus()
    await user.keyboard('My forward')
    expect(body.value).toMatch(/^My forward\n\n-+ Forwarded message[\s\S]*\n> Body of With files/)
  })
})

describe('outbox', () => {
  it('lists what is not yet at the providers, by op, with what was refused', async () => {
    const user = await start('/history')
    await screen.findByText('The outbox is empty: everything you did is at the providers.')
    server.pend('work', { error: 'connection refused', since: Date.UTC(2026, 10, 10, 9) }, [
      { op: { id: 7, description: 'Starred 1 message', ts: Date.UTC(2026, 10, 10, 9) }, entries: 1, refused: [] },
      {
        op: { id: 5, description: 'Archived 3 messages', ts: Date.UTC(2026, 10, 10, 8) },
        entries: 3,
        refused: [{ reason: 'Invalid label', entries: 1 }],
      },
    ])
    const section = await screen.findByRole('region', { name: 'work' })
    expect(within(section).getByRole('alert').textContent).toMatch(/^Not reaching Gmail since .*: connection refused$/)
    const rows = within(section).getAllByRole('listitem')
    expect(rows.map((r) => r.querySelector('[class*=summary]')!.textContent)).toEqual([
      'Starred 1 message1 message waiting',
      'Archived 3 messages2 messages waiting; Gmail refused 1 message: Invalid label',
    ])
    // The nav counts both, and marks that something needs attention.
    const count = within(screen.getByRole('link', { name: /History/ })).getByText('2')
    expect(count.title).toBe('Something needs your attention')

    // Keeping Gmail's resolves the refusal.
    await user.click(within(rows[1]).getByRole('button', { name: 'Keep Gmail’s' }))
    expect((await screen.findByRole('status')).textContent).toContain('Kept what the provider has')
    await waitFor(() =>
      expect(within(section).queryByRole('button', { name: 'Keep Gmail’s' })).toBeNull(),
    )
    expect(within(section).getByText(/^2 messages waiting$/)).toBeTruthy()
  })

  it('lists a refused membership change until undone', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Party', false, 'invited')
    const user = await start(`/rooms/${room.id}`)
    await user.click(screen.getByRole('button', { name: 'Join' }))
    await screen.findByText('Joining…')
    server.refuseMembership(room.id, 'M_FORBIDDEN')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The homeserver refused: M_FORBIDDEN. Undo the change to keep the room as it is.',
    )
    expect(screen.getByText('not joined')).toBeTruthy()

    await user.click(screen.getByRole('link', { name: 'Undo the change' }))
    const section = await screen.findByRole('region', { name: 'mx' })
    const [row] = within(section).getAllByRole('listitem')
    expect(row.querySelector('[class*=summary]')!.textContent).toBe(
      "Joined 'Party'the homeserver refused: M_FORBIDDEN",
    )
    await user.click(within(row).getByRole('button', { name: 'Undo' }))
    await screen.findByText('The outbox is empty: everything you did is at the providers.')
  })

  it('lists Matrix messages sent though cancelled, until kept sent', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start('/history')
    server.sentThoughCancelledToRoom(room.id, { type: 'topic', topic: 'oops' })
    const section = await screen.findByRole('region', { name: 'mx' })
    const [row] = within(section).getAllByRole('listitem')
    expect(row.querySelector('[class*=from]')!.textContent).toBe('Lounge')
    expect(row.querySelector('[class*=summary]')!.textContent).toBe(
      'Topic: oopsCannot undo (already sent)',
    )
    expect(within(screen.getByRole('link', { name: /History/ })).getByText('1').title).toBe(
      'Something needs your attention',
    )
    await user.click(within(row).getByRole('button', { name: 'OK' }))
    await screen.findByText('The outbox is empty: everything you did is at the providers.')
  })

  it('lists Matrix messages being taken back, needing nothing of the user', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    await start('/history')
    server.sentThoughCancelledToRoom(room.id, text('oops'))
    const section = await screen.findByRole('region', { name: 'mx' })
    const [row] = within(section).getAllByRole('listitem')
    expect(row.querySelector('[class*=summary]')!.textContent).toBe('oopsUndoing…')
    expect(within(row).queryByRole('button')).toBeNull()
    expect(within(screen.getByRole('link', { name: /History/ })).getByText('1').title).not.toBe(
      'Something needs your attention',
    )
  })

  it('asks about mail sent though cancelled, until kept sent', async () => {
    const user = await start('/history')
    server.sentThoughCancelled('work', 'Lunch')
    const section = await screen.findByRole('region', { name: 'work' })
    expect(within(section).getByText('cannot undo (already sent)')).toBeTruthy()
    const count = within(screen.getByRole('link', { name: /History/ })).getByText('1')
    expect(count.title).toBe('Something needs your attention')
    await user.click(within(section).getByRole('button', { name: 'OK' }))
    await screen.findByText('The outbox is empty: everything you did is at the providers.')
  })
})

describe('matrix', () => {
  it('lists rooms in the nav, and reading one marks it read', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'Hello there' })
    const user = await start()
    const nav = screen.getByRole('navigation')
    // Its avatar, the initial, is not in its name; unread, it is bold.
    const link = await within(nav).findByRole('link', { name: 'Lounge' })
    expect(link.className).toMatch(/bold/)
    await user.click(link)
    expect(location.pathname).toBe(`/rooms/${room.id}`)
    // Read once wholly on screen.
    scrolledTo((await screen.findByText('Hello there')).closest('[data-event]')!)
    await waitFor(() => expect(link.className).not.toMatch(/bold/))
    expect(link.getAttribute('aria-current')).toBe('page')
    // Reading quietly: no notice.
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('notifies of what is unseen in the buckets that notify, as urgently as they say, one per conversation', async () => {
    const shown: Array<{ title: string; options: NotificationOptions; onclick: (() => void) | null; closes: number }> =
      []
    class FakeNotification {
      static permission = 'granted'
      onclick: (() => void) | null = null
      closes = 0
      constructor(
        readonly title: string,
        readonly options: NotificationOptions,
      ) {
        shown.push(this)
      }
      close() {
        this.closes++
      }
    }
    const played: string[] = []
    const defaultPath = new URL(DEFAULT_SOUND, document.baseURI).pathname
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
      played.push(new URL(this.src).pathname)
    })
    const paused = vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockReturnValue(true)
    vi.stubGlobal('Notification', FakeNotification)
    try {
      server.addAccount('a')
      server.addMatrixAccount()
      const lounge = server.addRoom('Lounge')
      // Unseen as the page opens: told by the badges, not notified of.
      const old = server.receive(lounge.id, { body: 'Earlier' })
      const message = (event: RoomEvent): Unseen => ({ kind: 'message', room: lounge.id, name: 'Lounge', sound: null, event })
      server.unseen('quiet', [message(old)])
      const user = await start('/todos')
      await within(screen.getByRole('navigation')).findByRole('link', { name: 'Lounge' })
      await waitFor(() => expect(server.requests.some((r) => r.type === 'subscribe' && r.of === 'unseen')).toBe(true))

      // Of a quiet bucket's: it goes by, silently.
      const lunch = server.receive(lounge.id, { body: 'Lunch?' })
      server.unseen('quiet', [message(old), message(lunch)])
      await waitFor(() => expect(shown).toHaveLength(1))
      expect(shown[0].title).toBe('Lounge')
      expect(shown[0].options).toEqual({
        body: 'Bob: Lunch?',
        tag: `room-${lounge.id}`,
        icon: '/logo-192.png',
        requireInteraction: false,
        silent: true,
      })

      expect(played).toEqual([])

      // A reply in its thread, not unseen (not followed), changes what is
      // listed of it, not what is shown: it is not shown again.
      const { event_id, sender, sender_name, kind, redacted, msgtype } = lunch
      const latest = { id: lunch.id + 1000, event_id: `${event_id}-reply`, sender, sender_name, kind, redacted, msgtype, body: 'Sure' }
      server.unseen('quiet', [message(old), message({ ...lunch, thread: { replies: 1, latest } })])

      // Of an interrupting bucket's: it stays until dismissed, with sound.
      const mail = (entry: Entry): Unseen => ({ kind: 'mail', conversation: 'a-t1', entry })
      const rent = server.deliver('a', 'Rent', ['INBOX', 'UNREAD'], 't1')
      server.unseen('interrupting', [mail(rent)])
      await waitFor(() => expect(shown).toHaveLength(2))
      expect(shown[1].title).toBe('Bob: Rent')
      expect(shown[1].options).toEqual({
        body: 'About rent',
        tag: 'mail-a-t1',
        icon: '/logo-192.png',
        requireInteraction: true,
        silent: true,
      })

      expect(played).toEqual([defaultPath])

      // A reply replaces it, as news; edited, it is shown again, quietly.
      const reply = server.deliver('a', 'Re: Rent', ['INBOX', 'UNREAD'], 't1')
      server.unseen('interrupting', [mail(rent), mail(reply)])
      await waitFor(() => expect(shown).toHaveLength(3))
      expect([shown[2].title, shown[2].options.tag, shown[2].options.silent]).toEqual(['Bob: Re: Rent', 'mail-a-t1', true])
      expect(played).toEqual([defaultPath, defaultPath])
      server.unseen('interrupting', [mail(rent), mail({ ...reply, snippet: 'Edited' })])
      await waitFor(() => expect(shown).toHaveLength(4))
      expect([shown[3].options.body, shown[3].options.silent]).toEqual(['Edited', true])
      expect(played).toHaveLength(2)
      // Seen: the conversation's message before stands again, quietly;
      // then none does, and it is taken back.
      server.unseen('interrupting', [mail(rent)])
      await waitFor(() => expect(shown).toHaveLength(5))
      expect([shown[4].title, shown[4].options.silent]).toEqual(['Bob: Rent', true])
      expect(played).toHaveLength(2)
      server.unseen('interrupting', [])
      await waitFor(() => expect(shown[4].closes).toBe(1))
      // Of the room: what was unseen as the page opened is not told of.
      server.unseen('quiet', [message(old)])
      await waitFor(() => expect(shown[0].closes).toBe(1))
      expect(shown).toHaveLength(5)

      // A click opens the room at the message, its line focused.
      const again = server.receive(lounge.id, { body: 'Now?' })
      server.unseen('quiet', [message(again)])
      await waitFor(() => expect(shown).toHaveLength(6))
      shown[5].onclick!()
      await waitFor(() => expect(location.pathname).toBe(`/rooms/${lounge.id}/at/${again.id}`))
      const timeline = await screen.findByRole('list', { name: 'Timeline' })
      await waitFor(() => expect(document.activeElement).toBe(timeline.querySelector(`[data-event="${again.id}"]`)))

      // Of a thread: in its thread, its line focused.
      const base = `/rooms/${lounge.id}`
      await user.click(screen.getByRole('link', { name: /Lounge/ }))
      await waitFor(() => expect(location.pathname).toBe(base))
      const inThread = server.receiveInThread(lounge.id, again, { body: 'In five' })
      server.unseen('quiet', [message(again), message(inThread)])
      await waitFor(() => expect(shown).toHaveLength(7))
      shown[6].onclick!()
      await waitFor(() => expect(location.pathname).toBe(`${base}/threads/${again.id}/at/${inThread.id}`))
      const thread = await screen.findByRole('list', { name: 'Thread messages' })
      await waitFor(() => expect(document.activeElement).toBe(thread.querySelector(`[data-event="${inThread.id}"]`)))

      await backInHistory()
      expect(location.pathname).toBe(base)
      expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()

      // An invitation, of a room not yet listed, by its name and inviter.
      const party = server.addRoom('Party', false, 'invited')
      const invitation = { id: 1, inviter: '@carol:example.org', inviter_name: 'Carol', stored_at: 0 }
      server.unseen('interrupting', [{ kind: 'invite', room: party.id, name: 'Party', invitation }])
      await waitFor(() => expect(shown).toHaveLength(8))
      expect(shown[7].title).toBe('Party')
      expect(shown[7].options).toEqual({
        body: 'Carol invites you',
        tag: `room-${party.id}`,
        icon: '/logo-192.png',
        requireInteraction: true,
        silent: true,
      })
      expect(played).toEqual([defaultPath, defaultPath, defaultPath])
      shown[7].onclick!()
      await waitFor(() => expect(location.pathname).toBe(`/rooms/${party.id}`))

      // Two new conversations in the same window update share one chime.
      played.length = 0
      play.mockImplementation(async function (this: HTMLMediaElement) {
        played.push(new URL(this.src).pathname)
        paused.mockReturnValue(false)
      })
      const bills = server.deliver('a', 'Bills', ['INBOX', 'UNREAD'], 't2')
      const receipts = server.deliver('a', 'Receipts', ['INBOX', 'UNREAD'], 't3')
      server.unseen('interrupting', [
        { kind: 'mail', conversation: 'a-t2', entry: bills },
        { kind: 'mail', conversation: 'a-t3', entry: receipts },
      ])
      await waitFor(() => expect(shown).toHaveLength(10))
      expect(shown.slice(8).map(({ title }) => title).sort()).toEqual(['Bob: Bills', 'Bob: Receipts'])
      expect(played).toEqual([defaultPath])
    } finally {
      paused.mockRestore()
      play.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it.each([
    { label: 'plays the room sound', sound: 'mxc://example.org/ding', urgency: 'interrupting', expected: 'custom' },
    { label: 'plays the default for an unset sound', sound: null, urgency: 'interrupting', expected: 'default' },
    { label: 'keeps a quiet message silent', sound: 'mxc://example.org/ding', urgency: 'quiet', expected: 'silent' },
    { label: 'plays the default for a malformed sound', sound: 'mxc://../x', urgency: 'interrupting', expected: 'default' },
  ] as const)('$label', async ({ sound, urgency, expected }) => {
    const shown = vi.fn()
    class FakeNotification {
      static permission = 'granted'
      constructor(title: string) {
        shown(title)
      }
      close() {}
    }
    const played: string[] = []
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
      played.push(new URL(this.src).pathname)
    })
    vi.stubGlobal('Notification', FakeNotification)
    try {
      server.addMatrixAccount()
      const room = server.addRoom('Lounge')
      await start('/todos')
      await waitFor(() => expect(server.requests.some((r) => r.type === 'subscribe' && r.of === 'unseen')).toBe(true))

      const event = server.receive(room.id, { body: 'Hello' })
      server.unseen(urgency, [{ kind: 'message', room: room.id, name: 'Lounge', sound, event }])
      await waitFor(() => expect(shown).toHaveBeenCalledWith('Lounge'))
      const paths = {
        custom: [`/api/rooms/${room.id}/sound/example.org/ding`],
        default: [new URL(DEFAULT_SOUND, document.baseURI).pathname],
        silent: [],
      }
      expect(played).toEqual(paths[expected])
    } finally {
      play.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('asks to notify from the nav, of every kind, until answered', async () => {
    let asked = 0
    class FakeNotification {
      static permission: NotificationPermission = 'default'
      static async requestPermission() {
        asked++
        FakeNotification.permission = 'granted'
        return FakeNotification.permission
      }
    }
    vi.stubGlobal('Notification', FakeNotification)
    try {
      // With mail alone: no Matrix account to be under.
      server.addAccount('a')
      const user = await start('/todos')
      const nav = screen.getByRole('navigation')
      await user.click(within(nav).getByRole('button', { name: 'Turn on notifications' }))
      expect(asked).toBe(1)
      await waitFor(() => expect(within(nav).queryByRole('button', { name: 'Turn on notifications' })).toBeNull())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("badges a bridged room's avatar with its network's icon", async () => {
    server.addMatrixAccount()
    const group = server.addRoom('Group')
    group.bridge = { name: 'Signal', icon: 'mxc://example.org/signal' }
    server.addRoom('Plain')
    await start()
    const nav = screen.getByRole('navigation')
    const link = await within(nav).findByRole('link', { name: 'Group' })
    const badge = within(link).getByTitle('Signal')
    expect(badge.getAttribute('src')).toBe(`/api/rooms/${group.id}/avatar/example.org/signal`)
    // Without an avatar of its own, the room still shows its initial.
    expect(badge.parentElement?.textContent).toBe('G')
    // A badge that fails to load is dropped.
    fireEvent.error(badge)
    expect(within(link).queryByTitle('Signal')).toBeNull()
    within(link).getByText('G')
    const plain = within(nav).getByRole('link', { name: 'Plain' })
    expect(plain.querySelector('img')).toBeNull()
  })

  it("badges no room whose avatar is its bridge's icon, as the bridge's space", async () => {
    server.addMatrixAccount()
    const space = server.addRoom('Signal (Alice)')
    space.space = true
    space.avatar = 'mxc://example.org/signal'
    space.bridge = { name: 'Signal', icon: 'mxc://example.org/signal' }
    await start()
    const nav = screen.getByRole('navigation')
    const row = (await within(nav).findByText('Signal (Alice)')).closest('li')!
    expect([...row.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      `/api/rooms/${space.id}/avatar/example.org/signal`,
    ])
    expect(within(row).queryByTitle('Signal')).toBeNull()
  })

  it('nests rooms in their spaces, which fold, with the marks of what is in them', async () => {
    server.addMatrixAccount()
    const general = server.addRoom('General')
    const team = server.addRoom('Team')
    team.space = true
    team.children = [general.room_id]
    team.avatar = 'mxc://example.org/team'
    server.addRoom('Elsewhere')
    server.receive(general.id, { body: 'Hi' })
    const user = await start()
    const nav = screen.getByRole('navigation')
    const rooms = within(nav).getByRole('region', { name: `Rooms of ${ME}` })
    const space = (await within(rooms).findByText('Team')).closest('li')!
    expect(space.querySelector('img')?.getAttribute('src')).toBe(`/api/rooms/${team.id}/avatar/example.org/team`)
    expect(within(space).getByRole('link', { name: 'General' }).className).toMatch(/bold/)
    expect(within(space).queryByRole('link', { name: 'Elsewhere' })).toBeNull()
    within(rooms).getByRole('link', { name: 'Elsewhere' })

    // The whole row folds it.
    const row = within(space).getByRole('button', { name: 'Team' })
    expect(row.getAttribute('aria-expanded')).toBe('true')
    await user.click(within(row).getByText('Team'))
    expect(within(space).queryByRole('link', { name: /General/ })).toBeNull()
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(within(row).getByText('Team').className).toMatch(/bold/)
    client.home.badges.value = badges({ rooms: [[general.id, { alert: 2, count: 0, dot: false }]] })
    await waitFor(() => expect(within(space).getByRole('button', { name: 'Team2' })).toBeTruthy())
  })

  it('moves top-level spaces by dragging them, with undo', async () => {
    server.addMatrixAccount()
    for (const name of ['Alpha', 'Beta', 'Gamma']) server.addRoom(name).space = true
    // With a room in it, its row is a button, which folds it.
    server.rooms.find((r) => r.name === 'Gamma')!.children = [server.addRoom('Inner').room_id]
    const user = await start()
    const rooms = within(screen.getByRole('navigation')).getByRole('region', { name: `Rooms of ${ME}` })
    const order = () => [...rooms.querySelectorAll('[class*=parent] [class*=name]')].map((n) => n.textContent)
    const item = (name: string) => within(rooms).getByText(name).closest('li')!
    // None ordered yet: by room id.
    await waitFor(() => expect(order()).toEqual(['Alpha', 'Beta', 'Gamma']))

    // A press on the row lets the browser start a drag (preventing it
    // would not), and gives the focus back once it ends.
    const search = screen.getByRole('searchbox')
    search.focus()
    const gamma = within(rooms).getByRole('button', { name: 'Gamma' })
    expect(fireEvent.mouseDown(gamma)).toBe(true)
    gamma.focus()
    fireEvent.dragEnd(item('Gamma'))
    expect(document.activeElement).toBe(search)

    // Onto the top of Alpha's row: before it. Only Gamma needs an order.
    const dataTransfer = { setData: vi.fn(), effectAllowed: 'none' }
    fireEvent.dragStart(within(item('Gamma')).getByText('Gamma'), { dataTransfer })
    fireEvent.dragOver(item('Alpha'), { dataTransfer, clientY: 0 })
    expect(item('Alpha').className).toMatch(/dropBefore/)
    fireEvent.drop(item('Alpha'), { dataTransfer, clientY: 0 })
    await waitFor(() => expect(order()).toEqual(['Gamma', 'Alpha', 'Beta']))
    expect(item('Alpha').className).not.toMatch(/drop/)
    const notice = await screen.findByRole('status')
    expect(notice.textContent).toContain("Moved 'Gamma'")

    // Pending in the outbox until the homeserver has it.
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /History/ }))
    const pending = await screen.findByText("Moved 'Gamma'", { selector: '[class*=subject]' })
    expect(pending.closest('li')!.textContent).toContain('to go: Gamma')
    server.spaceOrdersSet()
    await waitFor(() => expect(screen.queryByText("Moved 'Gamma'", { selector: '[class*=subject]' })).toBeNull())

    await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(order()).toEqual(['Alpha', 'Beta', 'Gamma']))
  })

  it('joins an invitation, and leaves the room, with undo in between', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Party', false, 'invited')
    const user = await start(`/rooms/${room.id}`)
    const nav = screen.getByRole('navigation')
    within(nav).getByRole('link', { name: 'Party (invited)' })
    expect(screen.queryByRole('textbox', { name: /message/i })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Join' }))
    await screen.findByText('Joining…')
    // Changed one's mind before it took effect.
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    await screen.findByRole('button', { name: 'Join' })

    await user.click(screen.getByRole('button', { name: 'Join' }))
    server.settleMembership(room.id)
    await screen.findByRole('button', { name: 'Leave' })
    within(nav).getByRole('link', { name: 'Party' })

    await user.click(screen.getByRole('button', { name: 'Leave' }))
    await screen.findByText('Leaving…')
    server.settleMembership(room.id)
    await screen.findByText('No such room.')
    expect(within(nav).queryByRole('link', { name: /^Party/ })).toBeNull()
  })

  it('tags a room by l, a favourite not of low priority, and new tags of the user', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.addRoom('Work').tags = ['u.work']
    const user = await start(`/rooms/${room.id}`)
    const tags = () => [...screen.getByRole('button', { name: 'Tags' }).querySelectorAll('[class*=chip]')].map((c) => c.textContent)
    expect(tags()).toEqual([])

    // Out of the room's box, which has the focus.
    await user.keyboard('{Escape}l')
    const picker = screen.getByRole('dialog', { name: 'Tag' })
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['☐Favourite', '☐Low priority', '☐work'])
    await user.keyboard('low{Enter}')
    await waitFor(() => expect(tags()).toEqual(['Low priority']))
    expect(server.requests).toContainEqual({ type: 'modify_room_tags', rooms: [room.id], add: ['m.lowpriority'], remove: [] })

    // A favourite is no longer of low priority.
    await user.click(screen.getByRole('button', { name: 'Tags' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Tag' })).getByRole('option', { name: '☐Favourite' }))
    await waitFor(() => expect(tags()).toEqual(['Favourite']))

    await user.keyboard('l')
    await user.keyboard('Reading list')
    const options = within(screen.getByRole('dialog', { name: 'Tag' })).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['☐New tag: Reading list'])
    await user.keyboard('{Enter}')
    await waitFor(() => expect(tags()).toEqual(['Favourite', 'Reading list']))

    // Untagged by choosing it again; undone, it is back.
    await user.keyboard('l')
    await user.click(within(screen.getByRole('dialog', { name: 'Tag' })).getByRole('option', { name: '☑Favourite' }))
    await waitFor(() => expect(tags()).toEqual(['Reading list']))
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(tags()).toEqual(['Favourite', 'Reading list']))
  })

  it('lists tags being set in the outbox, until the homeserver has them', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    await user.keyboard('{Escape}l')
    await user.keyboard('fav{Enter}')
    await waitFor(() => expect(room.tags).toEqual(['m.favourite']))
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /^History/ }))
    const pending = await screen.findByText("Tagged 'Lounge' m.favourite", { selector: '[class*=subject]' })
    expect(pending.closest('li')!.textContent).toContain('to go: +Favourite Lounge')
    server.roomTagsSet()
    await screen.findByText(/^The outbox is empty/)
  })

  it('shows events it does not display otherwise as raw JSON', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge', true)
    server.receive(room.id, {
      kind: 'org.example.custom',
      msgtype: null,
      raw: JSON.stringify({ type: 'org.example.custom', content: { answer: 42 } }),
    })
    server.receive(room.id, { kind: 'm.room.encrypted', msgtype: null, encryption: 'undecryptable' })
    await start(`/rooms/${room.id}`)
    expect(await screen.findByText('org.example.custom')).toBeTruthy()
    expect(screen.getByText(/"answer": 42/)).toBeTruthy()
    expect(screen.getByText('Unable to decrypt this message.')).toBeTruthy()
  })

  it('writes in the box, which Esc leaves to the shortcuts, and i, Enter or r go back to', async () => {
    server.addMatrixAccount()
    const lounge = server.addRoom('Lounge')
    const hall = server.addRoom('Hall')
    const user = await start(`/rooms/${lounge.id}`)
    const box = () => screen.getByRole('textbox', { name: /^Message / }) as HTMLTextAreaElement
    // Opened, the room's box has the focus: keys are text.
    expect(document.activeElement).toBe(box())
    await user.keyboard('gh')
    expect(box().value).toBe('gh')
    expect(location.pathname).toBe(`/rooms/${lounge.id}`)
    for (const key of ['i', '{Enter}', 'r']) {
      await user.keyboard('{Escape}')
      expect(document.activeElement).toBe(timelineRest())
      await user.keyboard(key)
      expect(document.activeElement).toBe(box())
    }
    expect(box().value).toBe('gh')

    // The page keys scroll the timeline, from the box or not.
    const scroller = screen.getByRole('list', { name: 'Timeline' }).parentElement!
    Object.defineProperty(scroller, 'clientHeight', { value: 400 })
    const scrolled = vi.spyOn(scroller, 'scrollBy')
    await user.keyboard('{PageUp}{Escape}{PageDown}')
    expect(scrolled.mock.calls).toEqual([[{ top: -350 }], [{ top: 350 }]])
    await user.keyboard('i')

    // Ctrl+K dismissed gives the focus back; to a room, it is its box's.
    await user.keyboard('{Control>}k{/Control}{Escape}')
    expect(document.activeElement).toBe(box())
    await user.keyboard('{Control>}k{/Control}hall{Enter}')
    expect(location.pathname).toBe(`/rooms/${hall.id}`)
    expect(document.activeElement).toBe(box())
    expect(box().getAttribute('aria-label')).toBe('Message Hall')
    // To the room on show, it stays.
    await user.keyboard('{Control>}k{/Control}hall{Enter}')
    expect(document.activeElement).toBe(box())

    // Alt+Shift and the second key of a g sequence go there, even while
    // typing; out of the box, so does the sequence.
    await user.keyboard('{Alt>}{Shift>}h{/Shift}{/Alt}')
    expect(location.pathname).toBe('/')
    // (What was written there is its draft, which the nav marks.)
    await user.click(within(document.querySelector('nav')!).getByRole('link', { name: /^Lounge/ }))
    expect(document.activeElement).toBe(box())
    await user.keyboard('{Escape}gk')
    expect(location.pathname).toBe('/todos')
    // A field outside the view, left behind, loses the focus.
    await user.keyboard('/{Control>}k{/Control}lounge{Enter}')
    expect(document.activeElement).toBe(box())
    await user.keyboard('{Escape}/{Alt>}{Shift>}k{/Shift}{/Alt}')
    expect(location.pathname).toBe('/todos')
    // With no list, it rests on the view.
    expect(document.activeElement).toBe(document.querySelector('main'))
  })

  it('acts by keys on the message that j and k move to, out of the box', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const theirs = server.receive(room.id, { body: 'Plans: https://example.org/plan' })
    const mine = server.receive(room.id, { sender: ME, sender_name: 'Me', body: 'Count me in' })
    const user = await start(`/rooms/${room.id}`)
    const timeline = screen.getByRole('list', { name: 'Timeline' })
    const lineOf = (event: { id: number }) => document.getElementById(`event-${event.id}`)
    await within(timeline).findByText('Count me in')
    const box = screen.getByRole('textbox', { name: 'Message Lounge' })
    const sent = () => server.requests.filter((r) => r.type === 'send_matrix_message').map((r) => r.content)

    // From no line, j or k goes to the latest; then they move.
    await user.keyboard('{Escape}k')
    expect(document.activeElement).toBe(lineOf(mine))
    await user.keyboard('kk')
    expect(document.activeElement).toBe(lineOf(theirs))
    await user.keyboard('jj')
    expect(document.activeElement).toBe(lineOf(mine))
    // As do the arrows.
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(lineOf(theirs))
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(lineOf(mine))
    // But for j, down from the latest goes on to the box below; up, from
    // its start, back to the latest.
    await user.keyboard('j')
    expect(document.activeElement).toBe(lineOf(mine))
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(box)
    await user.keyboard('hi{ArrowLeft}{ArrowUp}')
    expect(document.activeElement).toBe(box)
    await user.keyboard('{ArrowLeft}{ArrowUp}')
    expect(document.activeElement).toBe(lineOf(mine))
    // From no line, down is to the box too; up, to the latest.
    await user.keyboard('{Escape}{ArrowDown}')
    expect(document.activeElement).toBe(box)
    await user.keyboard('{Control>}a{/Control}{Backspace}{Escape}{ArrowUp}')
    expect(document.activeElement).toBe(lineOf(mine))

    // e edits one's own; r replies, both in the box, the line shown; Esc
    // cancels either, back on the line.
    await user.keyboard('e')
    expect(document.activeElement).toBe(box)
    expect(screen.getByText('Editing your message')).toBeTruthy()
    expect(lineOf(mine)!.className).toMatch(/target/)
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(lineOf(mine))
    expect(lineOf(mine)!.className).not.toMatch(/target/)
    await user.keyboard('kr')
    expect(document.activeElement).toBe(box)
    expect(screen.getByText(/Replying to/).textContent).toContain('Plans')
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(lineOf(theirs))
    // Not theirs to edit, nor to delete.
    await user.keyboard('e#')
    expect(document.activeElement).toBe(lineOf(theirs))
    expect(sent()).toEqual([])

    // + opens the reactions, at the first: the arrows move along them,
    // Enter takes one, and other keys type one; then the line has the
    // focus back.
    await user.keyboard('+')
    expect(document.activeElement).toBe(quickReaction('👍️'))
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowLeft}')
    expect(document.activeElement).toBe(quickReaction('👎️'))
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(lineOf(theirs))
    await user.keyboard('+🎉')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reaction' }))
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(lineOf(theirs))
    await user.keyboard('+{Escape}')
    expect(document.activeElement).toBe(lineOf(theirs))
    await user.keyboard('p')
    // Delete asks first: Esc keeps it, and Enter deletes; the line has the
    // focus back.
    await user.keyboard('j{Delete}')
    const ask = screen.getByRole('alertdialog', { name: 'Delete message' })
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Delete' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(lineOf(mine))
    // Backspace is the browser's, off macOS (Back, where it is).
    await user.keyboard('{Backspace}')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await user.keyboard('#{Enter}')
    expect(document.activeElement).toBe(lineOf(mine))
    expect(sent()).toEqual([
      { type: 'reaction', event: theirs.event_id, key: '👎️', shortcode: null },
      { type: 'reaction', event: theirs.event_id, key: '🎉', shortcode: null },
      { type: 'redaction', event: mine.event_id },
    ])
    expect(server.requests).toContainEqual({ type: 'set_pinned', room: room.id, event: theirs.event_id, pinned: true })

    // Enter shows the message's details, which follow the line j/k move to.
    await user.keyboard('k{Enter}')
    const details = () => screen.getByRole('complementary', { name: 'Message details' })
    expect(within(details()).getByText(theirs.event_id)).toBeTruthy()
    expect(document.activeElement).toBe(lineOf(theirs))
    await user.keyboard('j')
    expect(within(details()).getByText(mine.event_id)).toBeTruthy()
    // Esc closes them, keeping the line.
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(lineOf(mine))
    expect(screen.queryByRole('complementary', { name: 'Message details' })).toBeNull()

    // Tab goes on to a line's sender, whose profile Enter would open, and
    // its links, where Enter is the link's.
    await user.keyboard('k')
    const link = within(lineOf(theirs)!).getByRole('link', { name: 'https://example.org/plan' })
    await user.tab()
    expect(document.activeElement).toBe(within(lineOf(theirs)!).getByTitle(theirs.sender))
    await user.tab()
    expect(document.activeElement).toBe(link)
    const followed = vi.fn((event: Event) => event.preventDefault())
    link.addEventListener('click', followed)
    await user.keyboard('{Enter}')
    expect(followed).toHaveBeenCalled()
    expect(document.activeElement).toBe(link)
    // Other keys act on its line still. t opens its thread, whose box Esc
    // leaves for the thread's messages; then Esc closes the thread, for
    // the line.
    await user.keyboard('t')
    expect(document.activeElement).toBe(await screen.findByRole('textbox', { name: 'Reply in thread' }))
    await user.keyboard('{Escape}')
    const thread = screen.getByRole('list', { name: 'Thread messages' })
    expect(document.activeElement).toBe(thread.querySelector(`[data-event="${theirs.id}"]`))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    expect(document.activeElement).toBe(link)
  })

  it('moves between a room and its threads by the arrows', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'lunch then' })
    const other = server.receive(room.id, { body: 'Elsewhere' })
    const user = await start(`/rooms/${room.id}`)
    const timeline = screen.getByRole('list', { name: 'Timeline' })
    await within(timeline).findByText('Elsewhere')
    const line = (event: { id: number }) => timeline.querySelector(`[data-event="${event.id}"]`)
    const thread = () => screen.getByRole('list', { name: 'Thread messages' })
    const threadLine = (text: string) => within(thread()).getByText(text).closest('li')
    // → opens the line's thread, at its first message.
    await user.keyboard('{Escape}kk')
    expect(document.activeElement).toBe(line(root))
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(document.activeElement).toBe(threadLine('Plans')))
    // There, j/k move within it; ← goes back to its root's line.
    await user.keyboard('j')
    expect(document.activeElement).toBe(threadLine('lunch then'))
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(line(root))
    expect(screen.getByRole('complementary', { name: 'Thread' })).toBeTruthy()
    // From its root, → goes back to where the focus was in it.
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(threadLine('lunch then'))
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(line(root))
    // From a line with no thread of its own, → begins its thread, in
    // place of another's open; ← back to that line.
    await user.keyboard('j{ArrowRight}')
    await waitFor(() => expect(document.activeElement).toBe(threadLine('Elsewhere')))
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(line(other))
    // Home and End go to the first and last of the list that has the focus.
    await user.keyboard('{Home}')
    expect(document.activeElement).toBe(line(root))
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(document.activeElement).toBe(threadLine('Plans')))
    await user.keyboard('{End}')
    expect(document.activeElement).toBe(threadLine('lunch then'))
    await user.keyboard('{Home}')
    expect(document.activeElement).toBe(threadLine('Plans'))
    await user.keyboard('{End}')
    expect(document.activeElement).toBe(threadLine('lunch then'))
    // Down from its latest goes to its box; up, back.
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reply in thread' }))
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(threadLine('lunch then'))
    // Enter writes to the thread, from its messages; t, from the room's
    // line too. Esc leaves its box for its messages, at the latest.
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reply in thread' }))
    await user.keyboard('{Escape}{ArrowLeft}t')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reply in thread' }))
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(threadLine('lunch then'))
    // Read, Esc closes it, for its root's line.
    scrolledTo(threadLine('lunch then')!)
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Catching up on the thread' })).toBeNull())
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    expect(document.activeElement).toBe(line(root))
    // With none open, → opens the one a line would begin.
    await user.keyboard('j{ArrowRight}')
    await waitFor(() => expect(document.activeElement).toBe(threadLine('Elsewhere')))
    expect(line(other)).not.toBe(document.activeElement)
  })

  it('marks a room unread from a message, read again, and every room read, by keys', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const other = server.addRoom('Hall')
    const first = server.receive(room.id, { body: 'one' })
    const second = server.receive(room.id, { body: 'two' })
    const third = server.receive(room.id, { body: 'three' })
    const elsewhere = server.receive(other.id, { body: 'unread there' })
    const user = await start(`/rooms/${room.id}`)
    const list = screen.getByRole('list', { name: 'Timeline' })
    await within(list).findByText('three')
    const marks = () => server.requests.filter((r) => r.type === 'mark_room_read')
    const newLine = () => within(list).queryByRole('separator', { name: 'New messages' })

    // Done with it, by Esc (out of the box, then of the room): no line.
    await user.keyboard('{Escape}{Escape}')
    await waitFor(() => expect(marks()).toContainEqual({ type: 'mark_room_read', room: room.id, event: third.id, shown: false, fully: true }))
    expect(newLine()).toBeNull()

    // Shift+U on a line: unread from it on, the line before it; and so it
    // stays, though the messages are on screen.
    await user.keyboard('kk{Shift>}u{/Shift}')
    expect(marks().at(-1)).toEqual({ type: 'mark_room_read', room: room.id, event: first.id, shown: false, fully: true })
    await waitFor(() => expect(newLine()!.nextElementSibling).toBe(list.querySelector(`[data-event="${second.id}"]`)))
    const held = marks().length
    scrolledTo(list.querySelector(`[data-event="${third.id}"]`)!)
    await screen.findByRole('toolbar', { name: 'Catching up' })
    expect(marks()).toHaveLength(held)
    // Esc, from the line, then from nothing, marks it read again.
    await user.keyboard('{Escape}{Escape}')
    expect(marks().at(-1)).toEqual({ type: 'mark_room_read', room: room.id, event: third.id, shown: false, fully: true })
    await waitFor(() => expect(newLine()).toBeNull())

    // Shift+Esc: every room, once asked.
    await user.keyboard('{Shift>}{Escape}{/Shift}')
    expect(screen.getByRole('alertdialog', { name: 'Mark every room read' })).toBeTruthy()
    await user.keyboard('{Enter}')
    expect(marks().at(-1)).toEqual({ type: 'mark_room_read', room: other.id, event: elsewhere.id, shown: false, fully: true })
    expect(marks().filter((m) => m.room === room.id && m.event === third.id)).toHaveLength(2)
  })

  it('flags a message of a room for follow-up, which its to-do opens the room at', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const asked = server.receive(room.id, { body: 'Can you review this?\nBy Friday.', sender: '@bob:example.org', sender_name: 'Bob' })
    server.receive(room.id, { body: 'Later talk' })
    const user = await start(`/rooms/${room.id}`)
    const list = () => screen.getByRole('list', { name: 'Timeline' })
    await within(list()).findByText('Later talk')
    const line = () => list().querySelector<HTMLElement>(`[data-event="${asked.id}"]`)!

    // Shift+T, on its line, flags it: a to-do of it, titled by who said what.
    await user.keyboard('{Escape}kk{Shift>}t{/Shift}')
    expect(server.requests).toContainEqual({
      type: 'create_todo',
      title: 'Bob: Can you review this?',
      notes: '',
      due: null,
      message: null,
      room_event: asked.id,
    })
    await within(line()).findByRole('link', { name: 'Flagged' })

    // The to-do opens the room at the message, its line focused.
    await user.keyboard('gk')
    const todos = await screen.findByRole('listbox', { name: 'To-do list' })
    expect(within(todos).getByRole('link', { name: 'message' }).getAttribute('href')).toBe(`/rooms/${room.id}/at/${asked.id}`)
    await user.keyboard('{Enter}')
    expect(location.pathname).toBe(`/rooms/${room.id}/at/${asked.id}`)
    await waitFor(() => expect(document.activeElement).toBe(line()))
    // Flagged, Shift+T unflags it: its to-do is done.
    await user.keyboard('{Shift>}t{/Shift}')
    await waitFor(() => expect(within(line()).queryByRole('link', { name: 'Flagged' })).toBeNull())
    expect(server.requests).toContainEqual({ type: 'edit_todo', todo: expect.any(Number), edit: { field: 'done', done: true } })
  })

  it('moves through the parts of the window by F6, and within the nav and a panel by its keys', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.addRoom('Hall')
    const first = server.receive(room.id, { body: 'lunch plans' })
    const second = server.receive(room.id, { body: 'more lunch' })
    const user = await start(`/rooms/${room.id}`)
    const nav = document.querySelector('nav')!
    const list = screen.getByRole('list', { name: 'Timeline' })
    await within(list).findByText('more lunch')
    const line = (event: { id: number }) => list.querySelector(`[data-event="${event.id}"]`)
    const box = screen.getByRole('textbox', { name: 'Message Lounge' })
    const searchBox = () => screen.getByRole('searchbox', { name: 'Search Lounge' })
    const here = () => within(nav).getByRole('link', { name: 'Lounge' })
    expect(document.activeElement).toBe(box)

    // From the box, which is typed in, around: the search box, the nav at
    // the view on show, the timeline at its latest, and the box again.
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(searchBox())
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(here())
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(line(second))
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(box)
    // Back, to where the focus was in each.
    await user.keyboard('{Shift>}{F6}{/Shift}k{Shift>}{F6}{/Shift}')
    expect(document.activeElement).toBe(here())
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(line(first))
    // ←, from its messages, goes to the nav, beside them; → back.
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(here())
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(line(first))
    await user.keyboard('{Escape}{ArrowLeft}')
    expect(document.activeElement).toBe(here())
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(line(first))

    // In the nav, j/k and Home/End move among its links, and what folds
    // them; Enter follows one.
    await user.keyboard('{Shift>}{F6}{/Shift}')
    const links = [...nav.querySelectorAll('a[href], button')]
    const at = links.indexOf(here())
    await user.keyboard('k')
    expect(document.activeElement).toBe(links[at - 1])
    await user.keyboard('{Home}')
    expect(document.activeElement).toBe(links[0])
    await user.keyboard('{End}')
    expect(document.activeElement).toBe(links.at(-1))
    expect(location.pathname).toBe(`/rooms/${room.id}`)

    // At rest, on its messages with none chosen, F6 goes to its first
    // part, and Shift+F6 to the part before it.
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(timelineRest())
    await user.keyboard('{Shift>}{F6}{/Shift}')
    expect(nav.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}{F6}')
    expect(document.activeElement).toBe(line(first))

    // A search's results, beside the timeline: → goes to them, j/k move
    // among them, ← goes back, and → to where the focus was in them.
    await user.keyboard('/lunch{Enter}')
    const results = await screen.findByRole('list', { name: 'Results' })
    const found = within(results).getAllByRole('button')
    expect(found).toHaveLength(2)
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(line(first))
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(found[0])
    await user.keyboard('j')
    expect(document.activeElement).toBe(found[1])
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(line(first))
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(found[1])
    // F6 goes on from the box to the panel. Esc, in it, closes it for the
    // timeline.
    await user.keyboard('{ArrowLeft}{F6}')
    expect(document.activeElement).toBe(box)
    await user.keyboard('{F6}')
    expect(document.activeElement).toBe(found[1])
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Search' })).toBeNull())
    expect(document.activeElement).toBe(line(first))
  })

  it('moves through the nav by Alt and the arrows, from the box too, and to unread with Shift', async () => {
    server.addMatrixAccount()
    server.addRoom('Lounge')
    server.addRoom('Hall')
    const quiet = server.addRoom('Quiet')
    const user = await start('/')
    const links = () => [...document.querySelector('nav')!.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'))
    await within(document.querySelector('nav')!).findByRole('link', { name: 'Quiet' })
    const order = links()
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(location.pathname).toBe(order[1])
    await user.keyboard('{Alt>}{ArrowDown}{ArrowDown}{ArrowUp}{/Alt}')
    expect(location.pathname).toBe(order[2])

    // From a room's box, which has the focus, to the room after it.
    const rooms = order.filter((href) => href!.startsWith('/rooms/'))
    await user.click(within(document.querySelector('nav')!).getByRole('link', { name: 'Lounge' }))
    expect(document.activeElement?.tagName).toBe('TEXTAREA')
    const at = rooms.indexOf(location.pathname)
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(location.pathname).toBe(rooms[at + 1] ?? location.pathname)

    // With Shift, past those read, to one unread.
    server.receive(quiet.id, { body: 'psst' })
    await waitFor(() =>
      expect(within(document.querySelector('nav')!).getByRole('link', { name: /Quiet/ }).dataset.unread).toBe('true'),
    )
    await user.keyboard('{Escape}{Escape}')
    expect(location.pathname).toBe('/')
    await user.keyboard('{Alt>}{Shift>}{ArrowDown}{/Shift}{/Alt}')
    expect(location.pathname).not.toBe('/')
    const unread = [...document.querySelector('nav')!.querySelectorAll<HTMLElement>('a[data-unread]')]
    expect(location.pathname).toBe(unread[0].getAttribute('href'))
  })

  it('gives back, going back or forward, what had the focus there', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const said = server.receive(room.id, { body: 'Plans' })
    const user = await start(`/rooms/${room.id}`)
    const box = () => screen.getByRole('textbox', { name: 'Message Lounge' })
    await within(screen.getByRole('list', { name: 'Timeline' })).findByText('Plans')
    const away = async () => {
      await user.keyboard('gi')
      await screen.findByRole('listbox', { name: 'Messages' })
    }
    const back = async () => {
      history.back()
      await waitFor(() => expect(location.pathname).toBe(`/rooms/${room.id}`))
    }

    // Left at rest, it rests, not on its box.
    await user.keyboard('{Escape}')
    await away()
    await back()
    expect(document.activeElement).toBe(timelineRest())
    // Or its line.
    await user.keyboard('k')
    await away()
    await back()
    expect(document.activeElement).toBe(document.getElementById(`event-${said.id}`))
    // Or its box.
    await user.keyboard('i{Alt>}{Shift>}i{/Shift}{/Alt}')
    await screen.findByRole('listbox', { name: 'Messages' })
    await back()
    expect(document.activeElement).toBe(box())
  })

  it('goes up by Esc: out of the box, off the line, closes the panel, then home', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'lunch then' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(screen.getByRole('list', { name: 'Timeline' })).findByRole('link', { name: /1 reply/ }))
    const thread = screen.getByRole('list', { name: 'Thread messages' })
    // Caught up on, the thread too, Esc has no catching up to finish.
    scrolledTo((await within(thread).findByText('lunch then')).closest('li')!)
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Catching up on the thread' })).toBeNull())
    scrolledTo(document.getElementById(`event-${root.id}`)!)
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Catching up' })).toBeNull())
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reply in thread' }))
    // A thread's box, for its messages: the latest.
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(within(thread).getByText('lunch then').closest('li'))
    // From a line of it, the thread closes, for its root's.
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    expect(document.activeElement).toBe(document.getElementById(`event-${root.id}`))
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(timelineRest())
    expect(location.pathname).toBe(`/rooms/${room.id}`)
    await user.keyboard('{Escape}')
    expect(location.pathname).toBe('/')
  })

  it('moves the focus to a thread\'s box, and back to the room\'s once it closes', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'lunch then' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(screen.getByRole('list', { name: 'Timeline' })).findByRole('link', { name: /1 reply/ }))
    const reply = await screen.findByRole('textbox', { name: 'Reply in thread' })
    expect(document.activeElement).toBe(reply)
    await user.click(screen.getByRole('button', { name: 'Close thread' }))
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message Lounge' }))
  })

  it('recalls what was sent, marks text as Markdown, and opens the info, by keys', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { sender: ME, sender_name: 'Me', body: 'first sent' })
    server.receive(room.id, { body: 'not mine' })
    server.receive(room.id, { sender: ME, sender_name: 'Me', body: 'second sent' })
    const user = await start(`/rooms/${room.id}`)
    await within(screen.getByRole('list', { name: 'Timeline' })).findByText('second sent')
    const box = screen.getByRole('textbox', { name: 'Message Lounge' }) as HTMLTextAreaElement
    const shows = (text: string) => waitFor(() => expect(box.value).toBe(text))

    // Ctrl+Alt+Up recalls the account's messages, the latest first; Down,
    // back to what was being written.
    await user.keyboard('draft{Control>}{Alt>}{ArrowUp}{/Alt}{/Control}')
    await shows('second sent')
    await user.keyboard('{Control>}{Alt>}{ArrowUp}{ArrowUp}{/Alt}{/Control}')
    await shows('first sent')
    await user.keyboard('{Control>}{Alt>}{ArrowDown}{/Alt}{/Control}')
    await shows('second sent')
    await user.keyboard('{Control>}{Alt>}{ArrowDown}{ArrowDown}{/Alt}{/Control}')
    await shows('draft')
    // One recalled is sent again.
    await user.keyboard('{Control>}{Alt>}{ArrowUp}{/Alt}{/Control}')
    await shows('second sent')
    await user.keyboard('{Enter}')
    expect(server.requests).toContainEqual({ type: 'send_matrix_message', key: expect.any(String), room: room.id, content: text('second sent') })
    await shows('')

    // Ctrl+B marks what is typed next, or what is selected, and unmarks it.
    await user.keyboard('{Control>}b{/Control}bold')
    await shows('**bold**')
    box.setSelectionRange(2, 6)
    await user.keyboard('{Control>}b{/Control}')
    await shows('bold')
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 4])
    await user.keyboard('{Control>}i{/Control}')
    await shows('*bold*')
    await user.keyboard('{Control>}a{/Control}{Backspace}')

    // m shows the room's info, whose controls → goes to, and hides it.
    await user.keyboard('{Escape}m')
    const info = screen.getByRole('complementary', { name: 'Room info' })
    await user.keyboard('k{ArrowRight}')
    expect(info.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('complementary', { name: 'Room info' })).toBeNull()
  })

  it('sends with Enter, showing the message until it is synced back', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    const box = screen.getByRole('textbox', { name: 'Message Lounge' })
    expect(document.activeElement).toBe(box)
    await user.keyboard('First line{Shift>}{Enter}{/Shift}second line{Enter}')
    expect(await screen.findByRole('img', { name: 'Waiting to send' })).toBeTruthy()
    expect(screen.getByText('First line second line')).toBeTruthy()
    expect((box as HTMLTextAreaElement).value).toBe('')
    expect(server.requests).toContainEqual({ type: 'send_matrix_message', key: expect.any(String), room: room.id, content: text('First line\nsecond line') })
    // The room shows it: no notice.
    expect(screen.queryByRole('status')).toBeNull()

    server.echo(server.matrixSends[0].id)
    await waitFor(() => expect(screen.queryByRole('img', { name: 'Waiting to send' })).toBeNull())
    expect(screen.getByText('First line second line')).toBeTruthy()
  })
})

describe('sending at once', () => {
  it('clears the box at once, keeping what is typed meanwhile, the server slow to answer', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    const box = screen.getByRole('textbox', { name: 'Message Lounge' }) as HTMLTextAreaElement
    const release = server.hold()
    await user.keyboard('one{Enter}')
    expect(box.value).toBe('')
    expect(screen.getByText('one')).toBeTruthy()
    await user.keyboard('two')
    release()
    await waitFor(() => expect(server.matrixSends.map((s) => sendSummary(s.content))).toEqual(['one']))
    await waitFor(() => expect(screen.getAllByText('one')).toHaveLength(1))
    expect(box.value).toBe('two')
  })

  it('says why the server refused one, which can be sent again or given up', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    // Left elsewhere, as this tab does not know yet.
    server.rooms[0].membership = 'left'
    await user.keyboard('one{Enter}two{Enter}')
    const refused = `Not sent: room ${room.id} is not a joined room of a configured account`
    await waitFor(() => expect(screen.getAllByText(refused)).toHaveLength(2))
    const row = (body: string) => screen.getByText(body).closest('li')!
    await user.click(within(row('two')).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('two')).toBeNull()
    server.rooms[0].membership = 'joined'
    await user.click(within(row('one')).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(server.matrixSends.map((s) => sendSummary(s.content))).toEqual(['one']))
    await waitFor(() => expect(screen.queryByText(refused)).toBeNull())
  })
})

describe('room composer', () => {
  it('completes members, emoji and commands, and runs commands', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const member = (user: string, name: string) => ({
      user,
      name,
      membership: 'joined' as const,
      power: 0,
      kickable: false,
      bannable: false,
    })
    server.members.set(room.id, {
      members: [member(ME, 'Me'), member('@carol:example.org', 'Carol Danvers'), member('@bob:example.org', 'Bob')],
      powers: { invite: true, name: true, topic: true },
    })
    const user = await start(`/rooms/${room.id}`)
    const box = screen.getByRole('textbox', { name: 'Message Lounge' }) as HTMLTextAreaElement
    const options = () => within(screen.getByRole('listbox', { name: 'Suggestions' })).getAllByRole('option')
    const sent = () => server.requests.filter((r) => r.type === 'send_matrix_message').map((r) => r.content)

    await user.click(box)
    await user.keyboard('hi @dan')
    await waitFor(() => expect(options().map((o) => o.textContent)).toEqual(['Carol Danvers@carol:example.org']))
    await user.keyboard('{Tab}')
    expect(box.value).toBe('hi [Carol Danvers](https://matrix.to/#/@carol:example.org) ')
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.keyboard(':thumbsu')
    await waitFor(() => expect(options()[0].textContent).toContain('👍'))
    await user.keyboard('{Enter}')
    // A whole shortcode becomes its emoji.
    await user.keyboard(' :tada:')
    expect(box.value).toBe('hi [Carol Danvers](https://matrix.to/#/@carol:example.org) 👍️ 🎉')
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(sent()).toEqual([text('hi [Carol Danvers](https://matrix.to/#/@carol:example.org) 👍️ 🎉')]),
    )

    // Escape dismisses a completion; Enter then sends.
    await user.keyboard('@b')
    await waitFor(() => expect(options()).toHaveLength(1))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.keyboard('{Backspace}{Backspace}')

    // @room, after the members, if typed.
    await user.keyboard('@ro')
    await waitFor(() => expect(options().map((o) => o.textContent)).toEqual(['@roomNotify the whole room']))
    await user.keyboard('{Tab}')
    expect(box.value).toBe('@room ')
    await user.clear(box)

    await user.keyboard('/inv')
    expect(options().map((o) => o.textContent)).toEqual(['/invite <user-id>Invites the user to the room'])
    await user.keyboard('{Tab}@dave:example.org{Enter}')
    await user.keyboard('/plain **as is**{Enter}')
    await waitFor(() =>
      expect(sent().slice(1)).toEqual([
        { type: 'member', action: 'invite', user: '@dave:example.org', reason: null },
        text('**as is**', { format: 'plain' }),
      ]),
    )
    await user.keyboard('/frobnicate{Enter}')
    expect(screen.getByRole('alert').textContent).toBe(
      'Unknown command /frobnicate. To send it as a message, begin with //.',
    )
    expect(box.value).toBe('/frobnicate')
  })

  it('keeps what is written as the room\'s draft, with every tab', async () => {
    server.addMatrixAccount()
    const lounge = server.addRoom('Lounge')
    server.addRoom('Den')
    const at = { room: lounge.id, thread: null }
    const nav = () => screen.getByRole('navigation')
    const user = await start(`/rooms/${lounge.id}`)
    const box = () => screen.getByRole('textbox', { name: /^Message / }) as HTMLTextAreaElement

    await user.click(box())
    await user.keyboard('Shall we')
    // Saved once typing pauses, and marked in the nav, by a link to it.
    await waitFor(() => expect(server.roomDraft(at).text).toBe('Shall we'))
    const drafted = await within(nav()).findByRole('link', { name: 'Draft in Lounge' })
    expect(drafted.getAttribute('href')).toBe(`/rooms/${lounge.id}`)

    // Written in another tab meanwhile: both are in the box, the caret
    // where it was in the text.
    server.editRoomDraftElsewhere(at, { offset: 0, delete: '', insert: 'Hm. ' })
    await waitFor(() => expect(box().value).toBe('Hm. Shall we'))
    expect(box().selectionStart).toBe('Hm. Shall we'.length)
    await user.keyboard(' dance?')

    // Another room's box is its own; back, the room's is as it was left,
    // saved on leaving.
    await user.click(within(nav()).getByRole('link', { name: /^Den/ }))
    await waitFor(() => expect(box().getAttribute('aria-label')).toBe('Message Den'))
    expect(box().value).toBe('')
    expect(server.roomDraft(at).text).toBe('Hm. Shall we dance?')
    await user.click(within(nav()).getByRole('link', { name: /^Lounge/ }))
    await waitFor(() => expect(box().value).toBe('Hm. Shall we dance?'))

    // Sent, the box is emptied, as its draft is.
    await user.click(box())
    await user.keyboard('{Enter}')
    expect(box().value).toBe('')
    await waitFor(() => expect(server.roomDraft(at).text).toBe(''))
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: lounge.id,
      content: text('Hm. Shall we dance?'),
    })
    await waitFor(() => expect(within(nav()).queryByRole('link', { name: 'Draft in Lounge' })).toBeNull())
  })

  it("marks a thread's draft on its root, and the nav's mark of it goes to it", async () => {
    server.addMatrixAccount()
    const lounge = server.addRoom('Lounge')
    server.addRoom('Den')
    const root = server.receive(lounge.id, { body: 'Look at this' })
    server.receive(lounge.id, { body: 'Main line' })
    const at = { room: lounge.id, thread: root.id }
    const nav = () => screen.getByRole('navigation')
    const timeline = () => screen.getByRole('list', { name: 'Timeline' })
    const line = (text: string) => within(timeline()).getByText(text).closest('li')!
    const user = await start(`/rooms/${lounge.id}`)
    await within(timeline()).findByText('Main line')

    // Begun in a thread of no replies yet, and left there.
    await user.click(within(line('Look at this')).getByRole('button', { name: 'Reply in thread' }))
    const thread = screen.getByRole('complementary', { name: 'Thread' })
    await user.type(await within(thread).findByRole('textbox', { name: 'Reply in thread' }), 'ar')
    await waitFor(() => expect(server.roomDraft(at).text).toBe('ar'))
    await user.click(within(thread).getByRole('button', { name: 'Close thread' }))

    // The room's own box is empty; its root says the thread has one.
    expect((screen.getByRole('textbox', { name: 'Message Lounge' }) as HTMLTextAreaElement).value).toBe('')
    within(line('Look at this')).getByRole('link', { name: 'Draft' })
    const drafted = within(nav()).getByRole('link', { name: 'Draft in Lounge' })
    expect(drafted.getAttribute('href')).toBe(`/rooms/${lounge.id}/threads/${root.id}`)

    // From anywhere, the nav's mark opens the thread, at its box.
    await user.click(within(nav()).getByRole('link', { name: /^Den/ }))
    await screen.findByRole('textbox', { name: 'Message Den' })
    await user.click(within(nav()).getByRole('link', { name: 'Draft in Lounge' }))
    const box = await within(await screen.findByRole('complementary', { name: 'Thread' })).findByRole('textbox', {
      name: 'Reply in thread',
    })
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect((box as HTMLTextAreaElement).value).toBe('ar')
    // Closed, the room is as it was, and its mark goes there again.
    await user.click(screen.getByRole('button', { name: 'Close thread' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull())
    await user.click(within(nav()).getByRole('link', { name: 'Draft in Lounge' }))
    await screen.findByRole('complementary', { name: 'Thread' })

    // Emptied, it is marked no more.
    await user.clear(screen.getByRole('textbox', { name: 'Reply in thread' }))
    await waitFor(() => expect(server.roomDraft(at).text).toBe(''))
    expect(within(line('Look at this')).queryByRole('link', { name: 'Draft' })).toBeNull()
    expect(within(nav()).queryByRole('link', { name: 'Draft in Lounge' })).toBeNull()
  })

  it('sends at once what is typed and sent before it is saved, as no draft', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    await user.click(screen.getByRole('textbox', { name: 'Message Lounge' }))
    await user.keyboard('Quick{Enter}')
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        type: 'send_matrix_message',
        key: expect.any(String),
        room: room.id,
        content: text('Quick'),
      }),
    )
    expect(server.requests.filter((r) => r.type === 'edit_room_draft')).toEqual([])
  })

  it('replies to what the draft does, until sent', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const question = server.receive(room.id, { body: 'Lunch?' })
    const at = { room: room.id, thread: null }
    server.roomDrafts.set(`${room.id} `, { ...server.roomDraft(at), text: 'Where', reply_to: question })
    const user = await start(`/rooms/${room.id}`)
    const box = (await screen.findByRole('textbox', { name: 'Message Lounge' })) as HTMLTextAreaElement
    expect(box.value).toBe('Where')
    expect(screen.getByText(/^Replying to/).textContent).toContain('Lunch?')

    await user.click(box)
    await user.keyboard('?{Enter}')
    expect(screen.queryByText(/^Replying to/)).toBeNull()
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: text('Where?', { reply_to: question.event_id }),
    })
    await waitFor(() => expect(server.roomDraft(at)).toMatchObject({ text: '', reply_to: null }))
    expect(screen.queryByText(/^Replying to/)).toBeNull()
  })
})

describe('room timeline', () => {
  it.each([false, true])('refocuses the thread box when reopened (empty segments: %s)', async (alias) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Root message' })
    server.receiveInThread(room.id, root, { body: 'Reply message' })
    const canonical = `/rooms/${room.id}/threads/${root.id}`
    const path = alias ? `/rooms/${room.id}//threads//${root.id}` : canonical
    const user = await start(path)
    await expectFocus('thread-box')
    const line = document.getElementById(`event-${root.id}`)!
    line.focus()
    expect(document.activeElement).toBe(line)
    await user.click(within(line).getByRole('link', { name: /1 reply/ }))
    expect(location.pathname).toBe(path)
    await expectFocus('thread-box')
  })

  it('restores an archived history line after a timeline reset while away', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const archived = server.receive(room.id, { body: 'Archived message' })
    for (let i = 0; i < TIMELINE_PAGE + 5; i++) {
      server.receive(room.id, { body: `Newer message ${i}` })
    }
    const url = `/rooms/${room.id}/at/${archived.id}`
    const user = await start(url)
    await expectFocus(`event-${archived.id}`)
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: 'Drafts' }))
    await waitFor(() => expect(location.pathname).toBe('/drafts'))

    client.reset()
    const events = client.matrix.timeline(room.id).events
    await waitFor(() => expect(events.value?.[0].id).toBeGreaterThan(archived.id))

    await backInHistory()
    expect(location.pathname).toBe(url)
    await waitFor(() => {
      expect(document.activeElement?.id, 'archived message focus after Back').toBe(`event-${archived.id}`)
    })
  })

  const day = (iso: string) => new Date(iso).getTime()
  const timeline = () => screen.getByRole('list', { name: 'Timeline' })

  it('highlights the messages the push rules do, but the account\'s own', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'Lunch, @room', highlight: true })
    server.receive(room.id, { body: 'Just chatting' })
    server.receive(room.id, { body: 'Said my name', sender: ME, sender_name: 'Me', highlight: true })
    await start(`/rooms/${room.id}`)
    const line = async (text: string) => (await within(timeline()).findByText(text)).closest('li')!
    expect((await line('Lunch, @room')).className).toMatch(/mention/)
    expect((await line('Just chatting')).className).not.toMatch(/mention/)
    expect((await line('Said my name')).className).not.toMatch(/mention/)
  })
  const line = (text: string | RegExp) => within(timeline()).getByText(text).closest('li')!
  const member = (user: string, membership: string, prev?: string) =>
    JSON.stringify({ type: 'm.room.member', state_key: user, content: { membership }, unsigned: prev ? { prev_content: { membership: prev } } : {} })

  it('lays events out a line each, with days apart and a line where the unread begin', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const read = server.receive(room.id, { body: 'Yesterday', ts: day('2026-11-09T12:00') })
    server.receive(room.id, { body: 'Mine', sender: ME, sender_name: 'Me', ts: day('2026-11-10T09:00') })
    server.receive(room.id, { body: 'Unread', ts: day('2026-11-10T09:05') })
    room.read_up_to = server.marker(room.id, read.id)
    room.fully_read = room.read_up_to
    await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Unread')
    const separators = within(timeline()).getAllByRole('separator')
    expect(separators.map((s) => s.textContent)).toEqual(['2026-11-09', '2026-11-10', 'New'])
    // After the account's own: the unread are those of others.
    expect(line('Unread').previousElementSibling).toBe(separators[2])
    const unread = line('Unread')
    expect(unread.querySelector('time')!.textContent).toBe('09:05')
    expect(within(unread).getByTitle('@bob:example.org').textContent).toContain('Bob')
  })

  it('reads what is on screen, catches up over what was, and finishes by Esc', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Old' })
    const first = server.receive(room.id, { body: 'First' })
    server.receive(room.id, { body: `hey ${ME}` })
    const last = server.receive(room.id, { body: 'Last' })
    room.read_up_to = server.marker(room.id, old.id)
    room.fully_read = room.read_up_to
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Last')
    const bar = screen.getByRole('toolbar', { name: 'Catching up' })
    expect(within(bar).getByTitle(/^Jump to first unread/).textContent).toBe('3 new messages')
    expect(within(bar).getByTitle(/^Jump to the mention/).textContent).toBe('@1')
    // The latest on screen is read, by its showing; catching up waits for
    // what is before it.
    scrolledTo(line('Last'))
    await waitFor(() =>
      expect(server.requests).toContainEqual({ type: 'mark_room_read', room: room.id, event: last.id, shown: true, fully: false }),
    )
    expect(server.requests.some((r) => r.type === 'mark_room_fully_read')).toBe(false)
    scrolledTo(line('First'))
    await waitFor(() =>
      expect(server.requests).toContainEqual({ type: 'mark_room_fully_read', room: room.id, event: first.id }),
    )
    // The mention, not yet shown, still counts.
    await waitFor(() => expect(within(bar).getByTitle(/^Jump to first unread/).textContent).toBe('2 new messages'))
    expect(within(bar).getByTitle(/^Jump to the mention/).textContent).toBe('@1')
    // The "New" line stays where catching up was when the room opened.
    expect(line('First').previousElementSibling!.textContent).toBe('New')
    // Out of the box, then done with the room.
    await user.keyboard('{Escape}{Escape}')
    expect(server.requests).toContainEqual({ type: 'mark_room_read', room: room.id, event: last.id, shown: false, fully: true })
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Catching up' })).toBeNull())
    expect(location.pathname).toBe(`/rooms/${room.id}`)
  })

  const mentionButton = () => screen.queryByTitle(/^Jump to the mention/)

  function mentionAfterUnseenMessage() {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Already caught up' })
    const earlier = server.receive(room.id, { body: 'Earlier message outside the viewport' })
    const mention = server.receive(room.id, { body: 'A mention for you', highlight: true })
    const latest = server.receive(room.id, { body: 'Latest message' })
    room.read_up_to = room.fully_read = server.marker(room.id, old.id)
    return { room, old, earlier, mention, latest }
  }

  function mentionOnEarlierPage() {
    const { room, old, mention } = mentionAfterUnseenMessage()
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `Filler ${i}` })
    const second = server.receive(room.id, { body: 'Another mention', highlight: true })
    room.read_up_to = server.marker(room.id, second.id)
    return { room, old, mention }
  }

  const mentionMarks = () => server.requests.filter((r) => r.type === 'catch_up_room')

  it.each([
    ['at fully read', 'equal', 'internal', 'catch-up must move forward'],
    ['behind fully read', 'behind', 'internal', 'catch-up must move forward'],
    ['with a stale origin and a backward target', 'stale', 'conflict', "'Lounge' was caught up on since"],
    ['to another room’s event with a stale origin', 'foreign', 'not_found', undefined],
  ] as const)('rejects catch-up %s without changing markers or logging it', async (_label, scenario, code, message) => {
    const { room, old, earlier, mention, latest } = mentionAfterUnseenMessage()
    const fully = server.marker(room.id, mention.id)
    const read = server.marker(room.id, latest.id)
    room.fully_read = fully
    room.read_up_to = read
    const other = server.addRoom('Other')
    const foreign = server.receive(other.id, { body: 'In another room' })
    const event = scenario === 'foreign' ? foreign.id : scenario === 'equal' ? mention.id : earlier.id
    const from = scenario === 'stale' || scenario === 'foreign' ? old.id : mention.id
    const head = server['head']()

    await expect(server.request({ type: 'catch_up_room', room: room.id, from, event })).rejects.toMatchObject({
      error: { code, message: message ?? `no event ${event} in room ${room.id}` },
    })
    expect(room.fully_read).toEqual(fully)
    expect(room.read_up_to).toEqual(read)
    expect(server['head']()).toBe(head)
  })

  const expectCatchUpRefused = () =>
    expect(client.ops.notice.value).toEqual({ kind: 'failed', message: "'Lounge' was caught up on since" })

  function holdRoomRefresh() {
    const release = Promise.withResolvers<void>()
    const refreshing = Promise.withResolvers<void>()
    const request = server.request.bind(server)
    const spy = vi.spyOn(server, 'request').mockImplementation(async (body) => {
      if (body.type === 'list_rooms') {
        refreshing.resolve()
        await release.promise
      }
      return request(body)
    })
    return { release: release.resolve, refreshing: refreshing.promise, restore: () => spy.mockRestore() }
  }

  it('catches up to a mention jumped to, which stays so after reopening', async () => {
    const { room, old, mention } = mentionAfterUnseenMessage()
    vi.spyOn(server as unknown as { homeBuckets: typeof server['homeBuckets'] }, 'homeBuckets').mockReturnValue([
      {
        name: 'Rooms',
        query: 'is:room',
        items: () => server['matrixRooms']().map((room) => ({ kind: 'room', room, hits: null })),
      },
    ])
    const user = await start('/')
    const lounge = () => screen.findByRole('link', { name: 'Lounge' })
    const roomState = () => client.matrix.rooms.value!.find((r) => r.id === room.id)!
    await user.click(await lounge())
    await within(timeline()).findByText('Latest message')
    scrolledTo(line('Latest message'))
    await waitFor(() => expect(roomState().unread).toBe(0))
    expect(mentionButton()?.textContent).toBe('@1')

    const scroll = vi.spyOn(line('A mention for you'), 'scrollIntoView')
    try {
      await user.click(mentionButton()!)
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'center' }))
    } finally {
      scroll.mockRestore()
    }
    expect(server.requests).toContainEqual({
      type: 'catch_up_room', room: room.id, from: old.id, event: mention.id,
    })
    expect(server.requests.filter((r) => r.type === 'mark_room_read' && r.fully)).toEqual([])
    await waitFor(() => expect(mentionButton()).toBeNull())

    await user.click(screen.getByRole('link', { name: /^Home/ }))
    await screen.findByRole('region', { name: 'Home' })
    expect(roomState().mentions).toBe(0)
    const row = await within(screen.getByRole('region', { name: 'Home' })).findByRole('option', { name: /Lounge/ })
    expect(within(row).queryByTitle('Mentioning you')).toBeNull()
    await user.click(await lounge())
    await within(timeline()).findByText('A mention for you')
    expect(mentionButton()).toBeNull()
  })

  it('keeps a mention seen out of order in the catch-up bar', async () => {
    const { room, mention } = mentionAfterUnseenMessage()
    await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('A mention for you')
    scrolledTo(line('A mention for you'))
    await waitFor(() => expect(client.matrix.rooms.value![0].read_up_to?.event).toBe(mention.id))

    expect(mentionButton()?.textContent).toBe('@1')
    expect(client.matrix.rooms.value![0].mentions).toBe(1)
    expect(server.requests.filter((r) => r.type === 'mark_room_fully_read' && r.event === mention.id)).toEqual([])
  })

  it('jumps to loaded mentions oldest first even when the newer one was seen', async () => {
    const { room, old, mention } = mentionAfterUnseenMessage()
    const second = server.receive(room.id, { body: 'Another mention', highlight: true })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Another mention')
    scrolledTo(line('Another mention'))
    await waitFor(() => expect(client.matrix.rooms.value![0].read_up_to?.event).toBe(second.id))
    expect(mentionButton()?.textContent).toBe('@2')

    await user.click(mentionButton()!)
    expect(mentionMarks()).toEqual([{ type: 'catch_up_room', room: room.id, from: old.id, event: mention.id }])
    await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))
    await user.click(mentionButton()!)
    expect(mentionMarks().at(-1)).toEqual({ type: 'catch_up_room', room: room.id, from: mention.id, event: second.id })
    await waitFor(() => expect(mentionButton()).toBeNull())
  })

  it('pages back to the fully-read marker to find the oldest mention', async () => {
    const { room, old, mention } = mentionOnEarlierPage()
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Another mention')
    expect(within(timeline()).queryByText('A mention for you')).toBeNull()
    expect(mentionButton()?.textContent).toBe('@1')

    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    try {
      await user.click(mentionButton()!)
      const target = (await within(timeline()).findByText('A mention for you')).closest('li')
      await waitFor(() => {
        expect(scroll.mock.calls.some(([options], i) =>
          scroll.mock.contexts[i] === target && typeof options === 'object' && options.block === 'center',
        )).toBe(true)
      })
    } finally {
      scroll.mockRestore()
    }
    expect(mentionMarks()).toEqual([
      { type: 'catch_up_room', room: room.id, from: old.id, event: mention.id },
    ])
    await waitFor(() => {
      expect(client.matrix.rooms.value?.find((candidate) => candidate.id === room.id)?.fully_read?.event).toBe(mention.id)
      expect(mentionButton()?.textContent).toBe('@1')
    })
  })

  it('refuses duplicate jumps during paging and before the marker refresh', async () => {
    const { room, old, mention } = mentionOnEarlierPage()
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Another mention')
    const paging = Promise.withResolvers<void>()
    const releasePage = Promise.withResolvers<void>()
    const releaseRooms = Promise.withResolvers<void>()
    const refreshing = Promise.withResolvers<void>()
    const request = server.request.bind(server)
    const spy = vi.spyOn(server, 'request').mockImplementation(async (body) => {
      if (body.type === 'list_timeline' && body.page.type === 'before') {
        paging.resolve()
        await releasePage.promise
      }
      if (body.type === 'list_rooms') {
        refreshing.resolve()
        await releaseRooms.promise
      }
      return request(body)
    })

    try {
      await user.click(mentionButton()!)
      await paging.promise
      await user.click(mentionButton()!)
      releasePage.resolve()

      await refreshing.promise
      await waitFor(() => expect(mentionMarks()).toHaveLength(2))
      await waitFor(expectCatchUpRefused)
      await waitFor(() => expect(mentionButton()?.textContent).toBe('@2'))
      client.ops.notice.value = null
      await user.click(mentionButton()!)
      const jump = { type: 'catch_up_room', room: room.id, from: old.id, event: mention.id }
      expect(mentionMarks()).toEqual([jump, jump, jump])
      expect(room.fully_read?.event).toBe(mention.id)
      await waitFor(expectCatchUpRefused)
      expect(server['undoable'].size).toBe(1)
      releaseRooms.resolve()
      await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))

      line('Another mention').focus()
      await user.keyboard('z')
      await waitFor(() => expect(mentionButton()?.textContent).toBe('@2'))
      expect(server.requests.filter((r) => r.type === 'undo')).toHaveLength(1)
    } finally {
      releasePage.resolve()
      releaseRooms.resolve()
      spy.mockRestore()
    }
  })

  it('can jump again after undo beats the marker refresh', async () => {
    const { room, old, mention, latest } = mentionAfterUnseenMessage()
    room.read_up_to = server.marker(room.id, latest.id)
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('A mention for you')
    const refresh = holdRoomRefresh()
    try {
      await user.click(mentionButton()!)
      await refresh.refreshing
      expect(room.fully_read?.event).toBe(mention.id)
      line('A mention for you').focus()
      await user.keyboard('z')
      await waitFor(() => expect(room.fully_read?.event).toBe(old.id))
      expect(mentionButton()?.textContent).toBe('@1')
      refresh.release()

      await user.click(mentionButton()!)
      await waitFor(() => expect(room.fully_read?.event).toBe(mention.id))
      const jump = { type: 'catch_up_room', room: room.id, from: old.id, event: mention.id }
      expect(mentionMarks()).toEqual([jump, jump])
    } finally {
      refresh.release()
      refresh.restore()
    }
  })

  it('refuses to skip a mention when the bar still shows the marker before undo', async () => {
    const { room, old, mention } = mentionAfterUnseenMessage()
    const second = server.receive(room.id, { body: 'Another mention', highlight: true })
    room.read_up_to = server.marker(room.id, second.id)
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Another mention')
    await user.click(mentionButton()!)
    await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))

    const refresh = holdRoomRefresh()
    try {
      line('Another mention').focus()
      await user.keyboard('z')
      await refresh.refreshing
      expect(room.fully_read?.event).toBe(old.id)
      expect(mentionButton()?.textContent).toBe('@1')

      await user.click(mentionButton()!)
      await waitFor(expectCatchUpRefused)
      expect(mentionMarks().at(-1)).toEqual({
        type: 'catch_up_room', room: room.id, from: mention.id, event: second.id,
      })
      expect(room.fully_read?.event).toBe(old.id)

      refresh.release()
      await waitFor(() => expect(mentionButton()?.textContent).toBe('@2'))
      await user.click(mentionButton()!)
      await waitFor(() => expect(room.fully_read?.event).toBe(mention.id))
      expect(mentionMarks().at(-1)).toEqual({
        type: 'catch_up_room', room: room.id, from: old.id, event: mention.id,
      })
    } finally {
      refresh.release()
      refresh.restore()
    }
  })

  it('refuses the stale jump after reopening a room before its marker refresh', async () => {
    const { room, old, mention, latest } = mentionAfterUnseenMessage()
    room.read_up_to = server.marker(room.id, latest.id)
    const other = server.addRoom('Other')
    server.receive(other.id, { body: 'Other room message' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('A mention for you')
    const refresh = holdRoomRefresh()
    try {
      await user.click(mentionButton()!)
      await refresh.refreshing
      expect(room.fully_read?.event).toBe(mention.id)
      await user.click(screen.getByRole('link', { name: 'Other' }))
      await within(timeline()).findByText('Other room message')
      await user.click(screen.getByRole('link', { name: 'Lounge' }))
      await within(timeline()).findByText('A mention for you')

      await user.click(mentionButton()!)
      await waitFor(expectCatchUpRefused)
      const jump = { type: 'catch_up_room', room: room.id, from: old.id, event: mention.id }
      expect(mentionMarks()).toEqual([jump, jump])
      expect(server['undoable'].size).toBe(1)
      refresh.release()
      await waitFor(() => expect(mentionButton()).toBeNull())

      line('A mention for you').focus()
      await user.keyboard('z')
      await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))
      expect(server.requests.filter((r) => r.type === 'undo')).toHaveLength(1)
    } finally {
      refresh.release()
      refresh.restore()
    }
  })

  it('abandons a pending mention jump when switching rooms during paging', async () => {
    const { room, old, mention } = mentionOnEarlierPage()
    const other = server.addRoom('Other')
    server.receive(other.id, { body: 'Other room message' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Another mention')
    const paging = Promise.withResolvers<void>()
    const releasePage = Promise.withResolvers<void>()
    const request = server.request.bind(server)
    const spy = vi.spyOn(server, 'request').mockImplementation(async (body) => {
      if (body.type === 'list_timeline' && body.page.type === 'before') {
        paging.resolve()
        await releasePage.promise
      }
      return request(body)
    })

    try {
      await user.click(mentionButton()!)
      await paging.promise
      const pending = client.matrix.timeline(room.id).loadEarlier()
      await user.click(screen.getByRole('link', { name: 'Other' }))
      await within(timeline()).findByText('Other room message')
      releasePage.resolve()
      await pending
      await new Promise(requestAnimationFrame)
      expect(mentionMarks()).toEqual([])

      await user.click(screen.getByRole('link', { name: 'Lounge' }))
      await within(timeline()).findByText('Another mention')
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
      try {
        await user.click(mentionButton()!)
        const target = (await within(timeline()).findByText('A mention for you')).closest('li')
        await waitFor(() => {
          expect(scroll.mock.calls.some(([options], index) =>
            scroll.mock.contexts[index] === target && typeof options === 'object' && options.block === 'center',
          )).toBe(true)
        })
      } finally {
        scroll.mockRestore()
      }
      expect(mentionMarks()).toEqual([
        { type: 'catch_up_room', room: room.id, from: old.id, event: mention.id },
      ])
      expect(room.fully_read?.event).toBe(mention.id)
    } finally {
      releasePage.resolve()
      spy.mockRestore()
    }
  })

  it('abandons a pending mention jump if the room is left during paging', async () => {
    const { room } = mentionOnEarlierPage()
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Another mention')
    const paging = Promise.withResolvers<void>()
    const releasePage = Promise.withResolvers<void>()
    const request = server.request.bind(server)
    const spy = vi.spyOn(server, 'request').mockImplementation(async (body) => {
      if (body.type === 'list_timeline' && body.page.type === 'before') {
        paging.resolve()
        await releasePage.promise
      }
      return request(body)
    })

    try {
      await user.click(mentionButton()!)
      await paging.promise
      const pending = client.matrix.timeline(room.id).loadEarlier()
      server.settleMembership(room.id)
      await screen.findByText('No such room.')
      releasePage.resolve()
      await pending
      await new Promise(requestAnimationFrame)
      expect(mentionMarks()).toEqual([])
    } finally {
      releasePage.resolve()
      spy.mockRestore()
    }
  })

  it('moves both markers when jumping after marking the room unread and restores both on undo', async () => {
    const { room, earlier, mention, latest } = mentionAfterUnseenMessage()
    room.read_up_to = room.fully_read = server.marker(room.id, latest.id)
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('A mention for you')
    await user.keyboard('{Escape}')
    line('A mention for you').focus()
    await user.keyboard('{Shift>}u{/Shift}')
    await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))
    expect(room.fully_read?.event).toBe(earlier.id)
    expect(room.read_up_to?.event).toBe(earlier.id)

    await user.click(mentionButton()!)
    expect(mentionMarks()).toEqual([
      { type: 'catch_up_room', room: room.id, from: earlier.id, event: mention.id },
    ])
    expect(room.fully_read?.event).toBe(mention.id)
    expect(room.read_up_to?.event).toBe(mention.id)
    await waitFor(() => expect(mentionButton()).toBeNull())

    await user.keyboard('z')
    await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))
    expect(room.fully_read?.event).toBe(earlier.id)
    expect(room.read_up_to?.event).toBe(earlier.id)
  })

  it('undoes a Shift+PageDown mention jump while preserving a newer read marker', async () => {
    const { room, old, mention, latest } = mentionAfterUnseenMessage()
    room.read_up_to = server.marker(room.id, latest.id)
    const request = vi.spyOn(server, 'request')
    try {
      const user = await start(`/rooms/${room.id}`)
      await within(timeline()).findByText('A mention for you')
      expect(mentionButton()?.textContent).toBe('@1')
      await user.keyboard('{Escape}{Shift>}{PageDown}{/Shift}')
      await waitFor(() => expect(server.requests).toContainEqual({
        type: 'catch_up_room', room: room.id, from: old.id, event: mention.id,
      }))
      await waitFor(() => expect(mentionButton()).toBeNull())
      expect(room.fully_read?.event).toBe(mention.id)
      expect(room.read_up_to?.event).toBe(latest.id)
      const index = request.mock.calls.findIndex(([body]) => body.type === 'catch_up_room' && body.event === mention.id)
      const response = await request.mock.results[index].value
      if (response.type !== 'dispatched') throw new Error(`Expected a dispatched mention jump, got ${response.type}`)

      const newer = server.receive(room.id, { body: 'Read after jumping' })
      await server.request({ type: 'mark_room_read', room: room.id, event: newer.id, shown: true, fully: false })
      expect(room.read_up_to?.event).toBe(newer.id)
      await user.keyboard('z')
      expect(server.requests).toContainEqual({ type: 'undo', tx_log_id: response.tx_log_id })
      await waitFor(() => expect(mentionButton()?.textContent).toBe('@1'))
      expect(room.fully_read?.event).toBe(old.id)
      expect(room.read_up_to?.event).toBe(newer.id)
    } finally {
      request.mockRestore()
    }
  })

  it('summarizes state events, folding runs of membership changes', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, {
      kind: 'm.room.topic',
      msgtype: null,
      raw: JSON.stringify({ type: 'm.room.topic', state_key: '', content: { topic: 'Cats' } }),
    })
    server.receive(room.id, { kind: 'm.room.member', msgtype: null, raw: member('@bob:example.org', 'join') })
    server.receive(room.id, { body: 'Hi' })
    for (const name of ['carol', 'dave', 'erin']) {
      server.receive(room.id, {
        kind: 'm.room.member',
        msgtype: null,
        sender: `@${name}:example.org`,
        sender_name: null,
        raw: member(`@${name}:example.org`, 'leave', 'join'),
      })
    }
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Bob changed the topic to "Cats"')
    within(timeline()).getByText('Bob joined')
    const run = within(timeline()).getByText('3 membership changes: carol left, dave left…')
    await user.click(run)
    within(timeline()).getByText('erin left')
  })

  it('copies a code block by its button', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, {
      body: '```\nls -l\ncd /\n```',
      html: '<p>Try:</p><pre><code>ls -l\ncd /\n</code></pre>',
    })
    const user = await start(`/rooms/${room.id}`)
    const line = (await within(timeline()).findByText('Try:')).closest('li')!
    await user.click(within(line).getByRole('button', { name: 'Copy code' }))
    expect(await navigator.clipboard.readText()).toBe('ls -l\ncd /\n')
    expect(within(line).getByRole('button', { name: 'Copied' })).toBeTruthy()
    expect(line.querySelectorAll('pre')).toHaveLength(1)
  })

  function receiveCatImage(room: number) {
    return server.receive(room, {
      msgtype: 'm.image',
      body: 'cat.png',
      raw: JSON.stringify({
        content: { msgtype: 'm.image', body: 'cat.png', url: 'mxc://example.org/cat', info: { w: 640, h: 480 } },
      }),
    })
  }

  it('shows HTML, media, and edits with their history', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: '**bold**', html: '<strong>bold</strong> <a href="https://x.org">x</a>' })
    const image = receiveCatImage(room.id)
    server.receive(room.id, {
      msgtype: 'm.file',
      body: 'notes.pdf',
      raw: JSON.stringify({ content: { msgtype: 'm.file', body: 'notes.pdf', url: 'mxc://example.org/n', info: { size: 2048 } } }),
    })
    const edited = server.receive(room.id, { body: 'Frist' })
    edited.edit = { event_id: '$e2', ts: edited.ts + 2, content: JSON.stringify({ msgtype: 'm.text', body: 'First' }), html: null }
    const edit = (body: string, ts: number) =>
      ({ ...edited, edit: null, raw: JSON.stringify({ content: { 'm.new_content': { body } } }), ts })
    server.edits.set(edited.id, [edit('Firs', edited.ts + 1), edit('First', edited.ts + 2)])
    const user = await start(`/rooms/${room.id}`)

    const bold = await within(timeline()).findByText('bold')
    expect(bold.tagName).toBe('STRONG')
    within(timeline()).getByRole('link', { name: 'x' })
    const img = within(timeline()).getByRole('img', { name: 'cat.png' })
    expect(img.getAttribute('src')).toBe(`/api/rooms/${room.id}/events/${image.id}/thumbnail/example.org/cat`)
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual(['320', '240'])
    const file = within(timeline()).getByRole('link', { name: /notes\.pdf/ })
    expect(file.textContent).toBe('notes.pdf (2 KB)')

    expect(within(line('First')).queryByText('Frist')).toBeNull()
    await user.click(within(line('First')).getByRole('button', { name: '(edited)' }))
    const history = await screen.findByRole('dialog', { name: 'Edit history' })
    await within(history).findByText('Firs')
    expect([...history.querySelectorAll('li div')].map((d) => d.textContent)).toEqual(['Frist', 'Firs', 'First'])
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('draws a still timeline image on load and follows reduced motion changes', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const image = receiveCatImage(room.id)
    const media = '(prefers-reduced-motion: reduce)'
    const preference = Object.assign(new EventTarget(), {
      media,
      matches: true,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })
    const matchMedia = window.matchMedia
    const drawImage = vi.fn()
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    window.matchMedia = (query) => query === media ? preference : matchMedia(query)
    try {
      await start(`/rooms/${room.id}`)
      const link = await within(timeline()).findByRole('link', { name: 'cat.png' })
      const img = within(link).getByRole('img', { name: 'cat.png' })
      expect(img.getAttribute('src')).toBe(`/api/rooms/${room.id}/events/${image.id}/thumbnail/example.org/cat`)
      expect(link.querySelectorAll('canvas')).toHaveLength(1)
      expect(drawImage).not.toHaveBeenCalled()

      fireEvent.load(img)
      expect(drawImage.mock.calls.map(([source]) => source)).toEqual([img])

      preference.matches = false
      act(() => { preference.dispatchEvent(new Event('change')) })
      expect(link.querySelector('canvas')).toBeNull()
      expect(within(link).getByRole('img', { name: 'cat.png' })).toBe(img)

      preference.matches = true
      act(() => { preference.dispatchEvent(new Event('change')) })
      expect(link.querySelectorAll('canvas')).toHaveLength(1)
      expect(drawImage.mock.calls.map(([source]) => source)).toEqual([img, img])
    } finally {
      window.matchMedia = matchMedia
      context.mockRestore()
    }
  })

  it('reacts, showing the reaction being sent, and takes it back', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const event = server.receive(room.id, {
      body: 'Lunch?',
      reactions: [{ key: '👍', shortcode: null, senders: [{ sender: '@bob:example.org', sender_name: 'Bob', event_id: '$r1' }] }],
    })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Lunch?')
    const chip = within(line('Lunch?')).getByRole('button', { name: '👍 1' })
    expect(chip.getAttribute('title')).toBe('Bob reacted with 👍')
    await user.click(chip)
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: { type: 'reaction', event: event.event_id, key: '👍', shortcode: null },
    })
    await within(line('Lunch?')).findByRole('button', { name: '👍 2', pressed: true })
    // Not listed apart while it goes out.
    expect(within(timeline()).queryByRole('img', { name: 'Waiting to send' })).toBeNull()

    server.change(room.id, event, {
      reactions: [
        {
          key: '👍',
          shortcode: null,
          senders: [
            { sender: '@bob:example.org', sender_name: 'Bob', event_id: '$r1' },
            { sender: ME, sender_name: 'Me', event_id: '$r2' },
          ],
        },
      ],
    })
    server.settleSends(room.id)
    await user.click(await within(line('Lunch?')).findByRole('button', { name: '👍 2', pressed: true }))
    expect(server.requests).toContainEqual({ type: 'send_matrix_message', key: expect.any(String), room: room.id, content: { type: 'redaction', event: '$r2' } })
    await within(line('Lunch?')).findByRole('button', { name: '👍 1', pressed: false })

    // Any other, from the picker.
    await user.click(within(line('Lunch?')).getByRole('button', { name: 'React' }))
    await user.click(quickReaction('🎉'))
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: { type: 'reaction', event: event.event_id, key: '🎉', shortcode: null },
    })
  })

  it('shows a custom reaction as its image, and reacts with it by its shortcode', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const bob = { sender: '@bob:example.org', sender_name: 'Bob', event_id: '$r1' }
    const event = server.receive(room.id, {
      body: 'Lunch?',
      reactions: [
        { key: 'mxc://example.org/cat', shortcode: ':cat:', senders: [bob] },
        { key: 'mxc://example.org/dog', shortcode: null, senders: [{ ...bob, event_id: '$r2' }] },
      ],
    })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Lunch?')
    const chip = within(line('Lunch?')).getByRole('button', { name: ':cat: 1' })
    expect(chip.getAttribute('title')).toBe('Bob reacted with :cat:')
    expect(within(chip).getByRole('img').getAttribute('src')).toBe(
      `/api/rooms/${room.id}/events/${event.id}/media/example.org/cat`,
    )
    expect(within(line('Lunch?')).getByRole('button', { name: 'a custom reaction 1' }).getAttribute('title')).toBe(
      'Bob reacted with a custom reaction',
    )
    await user.click(chip)
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: { type: 'reaction', event: event.event_id, key: 'mxc://example.org/cat', shortcode: ':cat:' },
    })
    await within(line('Lunch?')).findByRole('button', { name: ':cat: 2', pressed: true })
  })

  it("offers the room's image packs to react with, as typed narrows them", async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.imagePacks.set(room.id, [
      { name: null, images: [{ shortcode: 'mine', url: 'mxc://example.org/mine', body: null }] },
      {
        name: 'Work',
        images: [
          { shortcode: 'party_parrot', url: 'mxc://example.org/parrot', body: 'Party parrot' },
          { shortcode: 'shipit', url: 'mxc://example.org/shipit', body: 'squirrel' },
        ],
      },
    ])
    const event = server.receive(room.id, { body: 'Lunch?' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Lunch?')
    await user.click(within(line('Lunch?')).getByRole('button', { name: 'React' }))
    const picker = screen.getByRole('dialog', { name: 'React' })
    const work = await within(picker).findByRole('region', { name: 'Work' })
    within(picker).getByRole('region', { name: 'Your emoji' })
    const parrot = within(work).getByRole('button', { name: 'React with :party_parrot:' })
    expect(parrot.querySelector('img')!.getAttribute('src')).toBe(`/api/rooms/${room.id}/emotes/example.org/parrot`)

    // By shortcode, or what the image shows.
    await user.type(within(picker).getByRole('textbox', { name: 'Reaction' }), 'squir')
    expect(within(picker).queryByRole('region', { name: 'Your emoji' })).toBeNull()
    expect(within(picker).getAllByRole('button', { name: /^React with :/ }).map((b) => b.title)).toEqual([':shipit:'])
    await user.click(within(picker).getByRole('button', { name: 'React with :shipit:' }))
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: { type: 'reaction', event: event.event_id, key: 'mxc://example.org/shipit', shortcode: ':shipit:' },
    })

    // A shortcode typed whole is its image.
    await user.click(within(line('Lunch?')).getByRole('button', { name: 'React' }))
    await screen.findByRole('region', { name: 'Work' })
    await user.type(screen.getByRole('textbox', { name: 'Reaction' }), ':mine:{Enter}')
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: { type: 'reaction', event: event.event_id, key: 'mxc://example.org/mine', shortcode: ':mine:' },
    })
  })

  it('offers every emoji by its group, and finds them as typed, or reacts with what is typed', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const event = server.receive(room.id, { body: 'Lunch?' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Lunch?')
    const open = async () => {
      await user.click(within(line('Lunch?')).getByRole('button', { name: 'React' }))
      return screen.getByRole('dialog', { name: 'React' })
    }
    const reacted = (key: string) =>
      expect(server.requests).toContainEqual({
        type: 'send_matrix_message',
        key: expect.any(String),
        room: room.id,
        content: { type: 'reaction', event: event.event_id, key, shortcode: null },
      })
    let picker = await open()
    const food = await within(picker).findByRole('region', { name: 'Food & drink' })
    within(picker).getByRole('button', { name: 'Food & drink' })
    await user.click(within(food).getByRole('button', { name: 'React with 🍕' }))
    reacted('🍕')

    // Found by shortcode or name, as typed at once, its box having the
    // focus: best first; Enter takes the first, and gives the focus back
    // to the box being written in.
    const writing = screen.getByRole('textbox', { name: 'Message Lounge' })
    await user.click(writing)
    picker = await open()
    await within(picker).findByRole('region', { name: 'Smileys & emotion' })
    const box = within(picker).getByRole('textbox', { name: 'Reaction' })
    expect(document.activeElement).toBe(box)
    await user.keyboard('thumbs')
    expect(within(picker).queryByRole('region', { name: 'Smileys & emotion' })).toBeNull()
    expect(within(picker).queryByRole('navigation', { name: 'Groups' })).toBeNull()
    const found = within(picker).getByRole('region', { name: 'Emoji' })
    expect(within(found).getAllByRole('button').map((b) => b.textContent)).toEqual(['👍️', '👎️'])
    expect(within(found).getAllByRole('button').map((b) => b.title)).toEqual([':+1:', ':-1:'])
    await user.keyboard('{Enter}')
    reacted('👍️')
    expect(document.activeElement).toBe(writing)

    // As does Esc; but a click elsewhere takes the focus there.
    await open()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'React' })).toBeNull()
    expect(document.activeElement).toBe(writing)
    await open()
    await user.click(line('Lunch?'))
    expect(screen.queryByRole('dialog', { name: 'React' })).toBeNull()
    expect(document.activeElement).toBe(line('Lunch?'))

    // A shortcode typed whole is its emoji, the first found or not.
    picker = await open()
    await user.type(within(picker).getByRole('textbox', { name: 'Reaction' }), ':thumbsdown:{Enter}')
    reacted('👎️')

    // What is typed, as it is, if nothing is found or if asked.
    picker = await open()
    await user.type(within(picker).getByRole('textbox', { name: 'Reaction' }), 'smile')
    await user.click(within(within(picker).getByRole('region', { name: 'As text' })).getByRole('button', { name: 'React with smile' }))
    reacted('smile')
    picker = await open()
    await user.type(within(picker).getByRole('textbox', { name: 'Reaction' }), 'nope nope{Enter}')
    reacted('nope nope')
  })

  it('replies, edits the last message by Up and e, and deletes', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const question = server.receive(room.id, { body: 'Lunch?' })
    const mine = server.receive(room.id, { body: 'Sure', sender: ME, sender_name: 'Me' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Sure')
    await user.click(within(line('Lunch?')).getByRole('button', { name: 'Reply' }))
    const box = screen.getByRole('textbox', { name: 'Message Lounge' })
    expect(document.activeElement).toBe(box)
    screen.getByText(/^Replying to/)
    await user.keyboard('Where?{Enter}')
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: text('Where?', { reply_to: question.event_id }),
    })
    await waitFor(() => expect(screen.queryByText(/^Replying to/)).toBeNull())

    await user.keyboard('{ArrowUp}e')
    // Its text as the server makes it.
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe('Sure'))
    await user.keyboard(' thing{Enter}')
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: text('Sure thing', { replaces: mine.event_id }),
    })
    // Shown on the message while it goes out.
    await within(timeline()).findByText('(saving…)')
    expect((box as HTMLTextAreaElement).value).toBe('')

    // An edit cancelled leaves the draft as it was.
    await user.keyboard('draft')
    await user.click(within(line('Lunch?')).getByRole('button', { name: 'Reply' }))
    await user.keyboard('{Escape}')
    expect((box as HTMLTextAreaElement).value).toBe('draft')

    await user.click(within(line(/^Sure/)).getByRole('button', { name: 'Options' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    // Asked first; the box has the focus back.
    await user.click(within(screen.getByRole('alertdialog', { name: 'Delete message' })).getByRole('button', { name: 'Delete' }))
    expect(document.activeElement).toBe(box)
    expect(server.requests).toContainEqual({ type: 'send_matrix_message', key: expect.any(String), room: room.id, content: { type: 'redaction', event: mine.event_id } })
    await within(timeline()).findByText('Deleting…')
  })

  it('edits a message as the server makes its text, which may be a command', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const mine = server.receive(room.id, { body: 'Sure', sender: ME, sender_name: 'Me' })
    // HTML Markdown formats otherwise, sent as it is.
    server.editTexts.set(mine.id, '/html <ul><li><p>Sure</p></li></ul>')
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Sure')
    const box = screen.getByRole('textbox', { name: 'Message Lounge' }) as HTMLTextAreaElement
    await user.click(box)
    await user.keyboard('{ArrowUp}e')
    await waitFor(() => expect(box.value).toBe('/html <ul><li><p>Sure</p></li></ul>'))
    // Not a command that is no message.
    const sent = () => server.requests.filter((r) => r.type === 'send_matrix_message')
    await user.keyboard('{Control>}a{/Control}/topic Lunch{Enter}')
    expect(screen.getByRole('alert').textContent).toMatch(/An edit is of a message/)
    expect(sent()).toEqual([])
    await user.keyboard('{Control>}a{/Control}/html <ul><li><p>Sure!</p></li></ul>{Enter}')
    expect(sent()).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: text('<ul><li><p>Sure!</p></li></ul>', { format: 'html', replaces: mine.event_id }),
    })
  })

  it('previews the pages messages link, but in encrypted rooms', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const secret = server.addRoom('Secret', true)
    const url = 'https://example.org/post'
    server.previews.set(url, {
      title: 'A post',
      description: 'About things',
      site_name: 'Example',
      image: 'mxc://example.org/img',
      image_width: 1200,
      image_height: 630,
    })
    const message = server.receive(room.id, { body: `Read ${url}, and https://matrix.to/#/@bob:example.org` })
    server.receive(secret.id, { body: `Read ${url}` })
    const user = await start(`/rooms/${room.id}`)
    const preview = await within(timeline()).findByRole('link', { name: /A post/ })
    expect(preview.getAttribute('href')).toBe(url)
    expect(preview.textContent).toContain('About things')
    expect(preview.querySelector('img')!.getAttribute('src')).toBe(
      `/api/rooms/${room.id}/events/${message.id}/preview/example.org/img?url=${encodeURIComponent(url)}`,
    )
    // Only the page's: not the user's.
    expect(server.requests.filter((r) => r.type === 'preview_url')).toEqual([
      { type: 'preview_url', room: room.id, event: message.id, url },
    ])

    await user.click(await screen.findByRole('link', { name: /^Secret/ }))
    await screen.findByRole('heading', { name: 'Secret' })
    await within(timeline()).findByRole('link', { name: url })
    expect(server.requests.filter((r) => r.type === 'preview_url')).toHaveLength(1)
  })

  function roomBucket() {
    server.addMatrixAccount()
    const { id } = server.addRoom('Lounge')
    const event = server.receive(id, { body: 'Quarterly bills: rent is due today.' })
    vi.spyOn(server as unknown as { homeBuckets: typeof server['homeBuckets'] }, 'homeBuckets').mockReturnValue([
      {
        name: 'Quarterly Bills',
        query: '(rent)',
        items: () => server['matrixRooms']().map((room) => ({ kind: 'room', room, hits: { count: 1, latest: event } })),
      },
    ])
    const request = server.request.bind(server)
    vi.spyOn(server, 'request').mockImplementation((body) => {
      // The fake room search only matches words. Supply the expansion
      // here while leaving the app's original request observable.
      if (body.type === 'search_room') {
        if (body.query === 'bucket:"Quarterly Bills"') return request({ ...body, query: 'rent' })
        if (body.query === 'bucket:"quarterly bills" today') return request({ ...body, query: 'rent today' })
      }
      return request(body)
    })
    return id
  }

  it('highlights a bucket’s matching words when opening a room hit from Home', async () => {
    const room = roomBucket()
    const user = await start('/')
    const home = within(screen.getByRole('region', { name: 'Home' }))
    await user.click(await home.findByRole('option', { name: /Lounge/ }))
    expect(decodeURIComponent(location.pathname)).toBe(`/rooms/${room}/search/bucket:"Quarterly Bills"`)
    const results = await screen.findByRole('list', { name: 'Results' })
    await waitFor(() => expect([...results.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['rent']))
  })

  it('highlights terms from a direct room search and its bucket', async () => {
    const room = roomBucket()
    const query = 'bucket:"quarterly bills" today'
    await start(`/rooms/${room}/search/${encodeURIComponent(query)}`)
    const results = await screen.findByRole('list', { name: 'Results' })
    await waitFor(() => expect([...results.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['rent', 'today']))
  })

  it('searches the room, showing what it finds in the timeline or its thread', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Lunch at noon?' })
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `filler ${i}` })
    const root = server.receive(room.id, { body: 'Plans' })
    const match = server.receiveInThread(room.id, root, { body: 'lunch then' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Plans')
    expect(within(timeline()).queryByText('Lunch at noon?')).toBeNull()

    // The box at the top searches the room on show, not mail.
    await user.keyboard('{Escape}/')
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search Lounge' }))
    expect(screen.queryByRole('link', { name: 'Search help' })).toBeNull()
    await user.keyboard('LUNCH{Enter}')
    expect(location.pathname).toBe(`/rooms/${room.id}/search/LUNCH`)
    const search = screen.getByRole('complementary', { name: 'Search' })
    search.style.position = 'static'
    const results = await within(search).findByRole('list', { name: 'Results' })
    const found = within(results).getAllByRole('button')
    expect(found.map((b) => b.textContent)).toEqual([
      expect.stringContaining('lunch then'),
      expect.stringContaining('Lunch at noon?'),
    ])
    expect(within(found[1]).getByText('Lunch').tagName).toBe('MARK')

    // One far back: earlier pages load until it shows, highlighted, its
    // line focused.
    await user.click(found[1])
    await within(timeline()).findByText('Lunch at noon?')
    expect(line('Lunch at noon?').id).toBe(`event-${old.id}`)
    await waitFor(() => expect(document.activeElement).toBe(line('Lunch at noon?')))
    expect(line('Lunch at noon?').className).toMatch(/highlight/)
    expect(location.pathname).toBe(`/rooms/${room.id}/search/LUNCH/at/${old.id}`)
    expect(screen.getByRole('complementary', { name: 'Search' })).toBe(search)
    // One of a thread: its thread opens, at it, as highlighted.
    await user.click(found[0])
    const thread = await screen.findByRole('complementary', { name: 'Thread' })
    const reply = (await within(thread).findByText('lunch then')).closest('li')!
    await waitFor(() => expect(document.activeElement).toBe(reply))
    expect(reply.className).toMatch(/highlight/)
    const threadPath = `/rooms/${room.id}/threads/${root.id}/at/${match.id}`
    expect(location.pathname).toBe(threadPath)
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('')

    // Searching again shows over the thread; closing it shows the thread.
    await user.type(screen.getByRole('searchbox'), 'plans{Enter}')
    await within(screen.getByRole('complementary', { name: 'Search' })).findByRole('list', { name: 'Results' })
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Close search' }))
    await screen.findByRole('complementary', { name: 'Thread' })
    expect(location.pathname).toBe(threadPath)
    expect(screen.queryByRole('complementary', { name: 'Search' })).toBeNull()

    await backInHistory()
    expect(location.pathname).toBe(`/rooms/${room.id}`)
    expect(screen.queryByRole('complementary', { name: 'Search' })).toBeNull()
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
  })

  it.each(['room', 'info'])('opens a timeline result from search covering the %s', async (under) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Lunch at noon?' })
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `filler ${i}` })
    const base = `/rooms/${room.id}`
    const user = await start(base)
    if (under === 'info') await user.click(screen.getByRole('link', { name: /members?$/ }))

    await user.type(screen.getByRole('searchbox', { name: 'Search Lounge' }), 'Lunch{Enter}')
    const search = screen.getByRole('complementary', { name: 'Search' })
    // jsdom does not apply the CSS module's phone media query.
    search.style.position = 'absolute'
    await user.click(await within(search).findByRole('button', { name: /Lunch at noon/ }))

    await waitFor(() => expect(location.pathname).toBe(`${base}/at/${old.id}`))
    const result = (await within(timeline()).findByText('Lunch at noon?')).closest('li')
    await waitFor(() => expect(document.activeElement).toBe(result))
    expect(screen.queryByRole('complementary', { name: 'Search' })).toBeNull()
    expect(screen.queryByRole('complementary', { name: 'Room info' })).toBeNull()

    await backInHistory()
    expect(location.pathname).toBe(base)
    expect(screen.queryByRole('complementary', { name: 'Search' })).toBeNull()
    expect(screen.queryByRole('complementary', { name: 'Room info' })).toBeNull()
  })

  it.each(['double activation', 'Escape', 'room switch'])('completes one search result traversal despite %s', async (input) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.addRoom('Elsewhere')
    const root = server.receive(room.id, { body: 'Plans' })
    const reply = server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const base = `/rooms/${room.id}`
    history.replaceState(null, '', '/todos')
    history.pushState(null, '', base)
    const user = await start(base)
    await user.click(screen.getByRole('link', { name: /members?$/ }))
    await user.type(screen.getByRole('searchbox'), 'Lunch{Enter}')
    const result = await screen.findByRole('button', { name: /Lunch on Saturday/ })
    const elsewhere = screen.getByRole('link', { name: 'Elsewhere' })
    const popped = vi.fn()
    window.addEventListener('popstate', popped)
    try {
      fireEvent.click(result)
      if (input === 'double activation') fireEvent.click(result)
      else if (input === 'Escape') fireEvent.keyDown(result, { key: 'Escape' })
      else fireEvent.click(elsewhere)

      const thread = await screen.findByRole('list', { name: 'Thread messages' })
      await waitFor(() => expect(document.activeElement).toBe(thread.querySelector(`[data-event="${reply.id}"]`)))
      expect(location.pathname).toBe(`${base}/threads/${root.id}/at/${reply.id}`)
      expect(popped).toHaveBeenCalledTimes(1)
      await backInHistory()
      expect(location.pathname).toBe(base)
      await backInHistory()
      expect(location.pathname).toBe('/todos')
      expect(popped).toHaveBeenCalledTimes(3)
    } finally {
      window.removeEventListener('popstate', popped)
    }
  })

  it.each(['thread', 'timeline'])('opens a %s result after the entry under search changed', async (destination) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Lunch plans' })
    const reply = server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const base = `/rooms/${room.id}`
    history.replaceState(null, '', '/todos')
    history.pushState(null, '', `${base}/info`)
    const user = await start(`${base}/info`)
    await user.type(screen.getByRole('searchbox'), 'Lunch{Enter}')
    await screen.findByRole('list', { name: 'Results' })
    await backInHistory()
    await user.click(screen.getByRole('button', { name: 'Close room info' }))
    history.forward()
    const search = await screen.findByRole('complementary', { name: 'Search' })
    search.style.position = 'absolute'
    const thread = destination === 'thread'
    await user.click(await within(search).findByRole('button', { name: thread ? /Lunch on Saturday/ : /Lunch plans/ }))
    await waitFor(() => expect(location.pathname).toBe(thread ? `${base}/threads/${root.id}/at/${reply.id}` : `${base}/at/${root.id}`))
    await backInHistory()
    expect(location.pathname).toBe(base)
    await backInHistory()
    expect(location.pathname).toBe('/todos')
  })

  it.each(['Escape', 'Close'])('restores focus after %s closes search over a loaded thread', async (action) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Lunch plans' })
    const reply = server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const path = `/rooms/${room.id}/threads/${root.id}/at/${reply.id}`
    const user = await start(path)
    const thread = await screen.findByRole('list', { name: 'Thread messages' })
    await waitFor(() => expect(document.activeElement).toBe(thread.querySelector(`[data-event="${reply.id}"]`)))
    const timelineLine = line('Lunch plans')
    timelineLine.focus()
    await user.type(screen.getByRole('searchbox'), 'Lunch{Enter}')
    const search = screen.getByRole('complementary', { name: 'Search' })
    ;(await within(search).findByRole('button', { name: /Lunch on Saturday/ })).focus()
    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(within(search).getByRole('button', { name: 'Close search' }))
    await waitFor(() => expect(location.pathname).toBe(path))
    expect(document.activeElement).toBe(action === 'Escape' ? timelineLine : screen.getByRole('textbox', { name: 'Message Lounge' }))
  })

  it('restores the focus of a visited jump without revealing its original target again', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const x = server.receive(room.id, { body: 'First target' })
    server.receive(room.id, { body: 'Another line' })
    const path = `/rooms/${room.id}/at/${x.id}`
    const user = await start(path)
    const target = await within(timeline()).findByText('First target')
    const original = target.closest('li')!
    await waitFor(() => expect(document.activeElement).toBe(original))
    const other = line('Another line')
    other.focus()
    const scrolled = vi.spyOn(original, 'scrollIntoView')
    try {
      await user.type(screen.getByRole('searchbox'), 'target{Enter}')
      const result = await screen.findByRole('button', { name: /First target/ })
      result.focus()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(location.pathname).toBe(path))
      expect(document.activeElement).toBe(other)
      history.forward()
      await screen.findByRole('complementary', { name: 'Search' })
      await backInHistory()
      expect(location.pathname).toBe(path)
      expect(document.activeElement).toBe(other)
      expect(scrolled).not.toHaveBeenCalled()
    } finally {
      scrolled.mockRestore()
    }
  })

  it.each(['search', 'jump'])('cancels a delayed timeline reveal after leaving a %s result', async (origin) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const far = server.receive(room.id, { body: 'Archived lunch' })
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `filler ${i}` })
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const request = server.request.bind(server)
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    let started = false
    server.request = async (body) => {
      if (body.type === 'list_timeline' && body.page.type === 'before') {
        started = true
        await pending
      }
      return request(body)
    }
    const base = `/rooms/${room.id}`
    const user = await start(origin === 'jump' ? `${base}/at/${far.id}` : base)
    if (origin === 'search') {
      await user.type(screen.getByRole('searchbox'), 'Lunch{Enter}')
      await user.click(await screen.findByRole('button', { name: /Archived lunch/ }))
    }
    await waitFor(() => expect(started).toBe(true))
    if (origin === 'search') await user.click(screen.getByRole('button', { name: /Lunch on Saturday/ }))
    else await user.click(screen.getByRole('link', { name: /members?$/ }))
    const panel = await screen.findByRole('complementary', { name: origin === 'search' ? 'Thread' : 'Room info' })
    const focus = origin === 'search' ? (await within(panel).findByText('Lunch on Saturday')).closest('li') : document.activeElement
    if (origin === 'search') await waitFor(() => expect(document.activeElement).toBe(focus))
    release()
    await within(timeline()).findByText('Archived lunch')
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    expect(document.activeElement).toBe(focus)
    expect(panel.isConnected).toBe(true)
  })

  it('keeps the last desktop result focused when search closes', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'First lunch' })
    const second = server.receive(room.id, { body: 'Second lunch' })
    const base = `/rooms/${room.id}`
    const user = await start(base)
    await within(timeline()).findByText('First lunch')
    const first = line('First lunch')
    first.focus()
    const search = async () => {
      await user.type(screen.getByRole('searchbox'), 'Lunch{Enter}')
      return screen.findByRole('button', { name: /Second lunch/ })
    }
    const beforeChoice = await search()
    beforeChoice.focus()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(location.pathname).toBe(base))
    expect(document.activeElement).toBe(first)

    const result = await search()
    const panel = screen.getByRole('complementary', { name: 'Search' })
    await user.click(result)
    const secondLine = line('Second lunch')
    await waitFor(() => expect(document.activeElement).toBe(secondLine))
    expect(location.pathname).toBe(`${base}/search/Lunch/at/${second.id}`)
    expect(screen.getByRole('complementary', { name: 'Search' })).toBe(panel)
    const length = history.length
    result.focus()
    await user.click(result)
    expect(document.activeElement).toBe(secondLine)
    expect(history.length).toBe(length)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(location.pathname).toBe(base))
    expect(document.activeElement).toBe(secondLine)
  })

  it('rebuilds the selected desktop search result from its URL', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Archived lunch' })
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `filler ${i}` })
    const base = `/rooms/${room.id}`
    const path = `${base}/search/Lunch/at/${old.id}`
    history.replaceState(null, '', '/todos')
    history.pushState(null, '', path)
    const user = await start(path)
    const search = screen.getByRole('complementary', { name: 'Search' })
    await within(search).findByRole('button', { name: /Archived lunch/ })
    await within(timeline()).findByText('Archived lunch')
    await waitFor(() => expect(document.activeElement).toBe(line('Archived lunch')))
    await user.click(within(search).getByRole('button', { name: 'Close search' }))
    expect(location.pathname).toBe(base)
    await backInHistory()
    expect(location.pathname).toBe('/todos')
  })

  it.each(['bare room', 'timeline jump'])('keeps a %s with extra slashes under the thread result', async (from) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    const reply = server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const base = `/rooms/${room.id}`
    const predecessor = from === 'bare room' ? `${base}//` : `${base}//at/${root.id}/`
    history.replaceState(null, '', '/todos')
    history.pushState(null, '', predecessor)
    const user = await start(predecessor)

    await user.type(screen.getByRole('searchbox'), 'Lunch{Enter}')
    await user.click(await screen.findByRole('button', { name: /Lunch on Saturday/ }))
    await waitFor(() => expect(location.pathname).toBe(`${base}/threads/${root.id}/at/${reply.id}`))

    await backInHistory()
    expect(location.pathname).toBe(predecessor)
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    await backInHistory()
    expect(location.pathname).toBe('/todos')
  })

  it.each(['/rooms/1//info', '/rooms//1/info'])('shows the matched room info at %s', async (alias) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const base = `/rooms/${room.id}`
    history.replaceState(null, '', base)
    history.pushState(null, '', alias)
    const user = await start(alias)
    expect(screen.getByRole('searchbox', { name: 'Search Lounge' })).toBeTruthy()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Lounge' }).getAttribute('aria-current')).toBe('page')
    const info = screen.getByRole('complementary', { name: 'Room info' })
    await user.click(within(info).getByRole('button', { name: 'Close room info' }))
    expect(location.pathname).toBe(base)
    await backInHistory()
    expect(location.pathname).toBe(base)
    expect(screen.queryByRole('complementary', { name: 'Room info' })).toBeNull()
  })

  it.each(['/rooms/1//search/Lunch', '/rooms//1/search/Lunch'])('replaces the search matched at %s', async (alias) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'Lunch plans' })
    const base = `/rooms/${room.id}`
    history.replaceState(null, '', '/drafts')
    history.pushState(null, '', alias)
    const user = await start(alias)
    const box = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search Lounge' })
    expect(box.value).toBe('Lunch')
    const search = screen.getByRole('complementary', { name: 'Search' })
    await within(search).findByRole('button', { name: /Lunch plans/ })
    await user.clear(box)
    await user.type(box, 'plans{Enter}')
    expect(location.pathname).toBe(`${base}/search/plans`)
    await backInHistory()
    expect(location.pathname).toBe('/drafts')
    await backInHistory(1)
    await user.click(screen.getByRole('button', { name: 'Close search' }))
    expect(location.pathname).toBe(base)
    await backInHistory()
    expect(location.pathname).toBe('/drafts')
  })

  it('replaces room info with a thread chosen from search', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    const reply = server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const base = `/rooms/${room.id}`
    const user = await start(base)

    await user.click(screen.getByRole('link', { name: /members?$/ }))
    expect(location.pathname).toBe(`${base}/info`)
    await user.type(screen.getByRole('searchbox', { name: 'Search Lounge' }), 'Lunch{Enter}')
    const results = await screen.findByRole('list', { name: 'Results' })
    expect(location.pathname).toBe(`${base}/search/Lunch`)
    await user.click(within(results).getByRole('button', { name: /Lunch on Saturday/ }))
    await screen.findByRole('complementary', { name: 'Thread' })
    expect(location.pathname).toBe(`${base}/threads/${root.id}/at/${reply.id}`)

    await user.click(screen.getByRole('button', { name: 'Close thread' }))
    expect(location.pathname).toBe(base)
    await backInHistory()
    expect(location.pathname).toBe(base)
    expect(screen.queryByRole('complementary', { name: 'Room info' })).toBeNull()
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
  })

  it('focuses a reply chosen from search over its already loaded thread', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    const reply = server.receiveInThread(room.id, root, { body: 'Lunch on Saturday' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(timeline()).findByRole('link', { name: /1 reply/ }))
    await within(screen.getByRole('list', { name: 'Thread messages' })).findByText('Lunch on Saturday')

    await user.type(screen.getByRole('searchbox', { name: 'Search Lounge' }), 'Lunch{Enter}')
    const results = await screen.findByRole('list', { name: 'Results' })
    await user.click(within(results).getByRole('button', { name: /Lunch on Saturday/ }))
    const thread = await screen.findByRole('list', { name: 'Thread messages' })
    expect(document.activeElement).toBe(thread.querySelector(`[data-event="${reply.id}"]`))
  })

  it('opens details for an event outside the loaded timeline by URL', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Archived note' })
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `filler ${i}` })
    await start(`/rooms/${room.id}/events/${old.id}`)
    const details = screen.getByRole('complementary', { name: 'Message details' })
    await within(details).findByText(old.event_id, { exact: true })
    expect(within(timeline()).queryByText('Archived note')).toBeNull()
  })

  it('can close details for an event that is missing', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const base = `/rooms/${room.id}`
    const user = await start(`${base}/events/999`)
    const details = screen.getByRole('complementary', { name: 'Message details' })
    await within(details).findByText('Message not found.')
    await user.click(within(details).getByRole('button', { name: 'Close message details' }))
    expect(location.pathname).toBe(base)
    expect(screen.queryByRole('complementary', { name: 'Message details' })).toBeNull()
  })

  it('pins messages, which a bar under the header shows in turn', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Rules: be kind' })
    for (let i = 0; i < TIMELINE_PAGE; i++) server.receive(room.id, { body: `filler ${i}` })
    const latest = server.receive(room.id, { body: 'Meet at noon' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Meet at noon')
    expect(screen.queryByRole('button', { name: 'Pinned messages' })).toBeNull()

    await user.click(within(line('Meet at noon')).getByRole('button', { name: 'Options' }))
    await user.click(screen.getByRole('menuitem', { name: 'Pin' }))
    expect(server.requests).toContainEqual({ type: 'set_pinned', room: room.id, event: latest.event_id, pinned: true })
    // Shown at once; then as the sync brings it back, with one pinned
    // before.
    await screen.findByRole('button', { name: 'Pinned messages' })
    server.pin(room.id, [old.event_id, latest.event_id])
    const bar = await screen.findByRole('button', { name: 'Pinned messages' })
    await within(bar).findByText(/Meet at noon/)
    expect(bar.textContent).toContain('1 of 2')

    // A click shows it, and the next: one far back loads until it shows.
    await user.click(bar)
    await within(bar).findByText(/Rules: be kind/)
    await user.click(bar)
    await within(timeline()).findByText('Rules: be kind')
    expect(line('Rules: be kind').id).toBe(`event-${old.id}`)

    await user.click(within(line('Rules: be kind')).getByRole('button', { name: 'Options' }))
    await user.click(screen.getByRole('menuitem', { name: 'Unpin' }))
    expect(server.requests).toContainEqual({ type: 'set_pinned', room: room.id, event: old.event_id, pinned: false })
  })

  it('follows threads, from the menu or by f, and lists them in the outbox', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const plans = server.receive(room.id, { body: 'Plans?' })
    const lunch = server.receive(room.id, { body: 'Lunch?' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Lunch?')

    // One with no replies yet too.
    await user.click(within(line('Plans?')).getByRole('button', { name: 'Options' }))
    await user.click(screen.getByRole('menuitem', { name: 'Follow thread' }))
    expect(server.requests).toContainEqual({ type: 'set_followed', room: room.id, root: plans.event_id, followed: true })
    // Followed at once, as asked for.
    await user.click(within(line('Plans?')).getByRole('button', { name: 'Options' }))
    await screen.findByRole('menuitem', { name: 'Unfollow thread' })
    await user.keyboard('{Escape}')

    // f, again to unfollow.
    line('Lunch?').focus()
    await user.keyboard('f')
    expect(server.requests).toContainEqual({ type: 'set_followed', room: room.id, root: lunch.event_id, followed: true })
    await user.click(within(line('Lunch?')).getByRole('button', { name: 'Options' }))
    await screen.findByRole('menuitem', { name: 'Unfollow thread' })
    await user.keyboard('{Escape}')
    line('Lunch?').focus()
    await user.keyboard('f')
    expect(server.requests).toContainEqual({ type: 'set_followed', room: room.id, root: lunch.event_id, followed: false })

    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /^History/ }))
    const section = await screen.findByRole('region', { name: 'mx' })
    // Newest first.
    expect(within(section).getAllByRole('listitem').map((row) => row.querySelector('[class*=summary]')!.textContent)).toEqual([
      'Unfollowed a threadto go: unfollow in Lounge',
      'Followed a threadto go: follow in Lounge',
      'Followed a threadto go: follow in Lounge',
    ])
  })

  it('follows a thread from its panel', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans?' })
    server.receiveInThread(room.id, root, { body: 'Saturday' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(timeline()).findByRole('link', { name: /1 reply/ }))
    const thread = screen.getByRole('complementary', { name: 'Thread' })
    const follow = await within(thread).findByRole('button', { name: 'Follow' })
    expect(follow.getAttribute('aria-pressed')).toBe('false')
    await user.click(follow)
    expect(server.requests).toContainEqual({ type: 'set_followed', room: room.id, root: root.event_id, followed: true })
    const following = await within(thread).findByRole('button', { name: 'Following' })
    expect(following.getAttribute('aria-pressed')).toBe('true')
    await user.click(following)
    expect(server.requests).toContainEqual({ type: 'set_followed', room: room.id, root: root.event_id, followed: false })
    await within(thread).findByRole('button', { name: 'Follow' })
  })

  it('offers no following where the homeserver keeps no follows', async () => {
    server.addMatrixAccount(false)
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans?' })
    server.receiveInThread(room.id, root, { body: 'Saturday' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(timeline()).findByRole('link', { name: /1 reply/ }))
    const thread = screen.getByRole('complementary', { name: 'Thread' })
    await within(thread).findByText('Saturday')
    expect(within(thread).queryByRole('button', { name: /^Follow/ })).toBeNull()
    await user.click(within(line('Plans?')).getByRole('button', { name: 'Options' }))
    expect(screen.queryByRole('menuitem', { name: /Follow/ })).toBeNull()
    await user.keyboard('{Escape}')
    line('Plans?').focus()
    await user.keyboard('f')
    expect(server.requests.filter((r) => r.type === 'set_followed')).toEqual([])
  })

  it('reads a thread as its replies show, and by its Mark as read', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans?' })
    const saturday = server.receiveInThread(room.id, root, { body: 'Saturday' })
    const sunday = server.receiveInThread(room.id, root, { body: 'Or Sunday' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(timeline()).findByRole('link', { name: /2 replies/ }))
    const thread = screen.getByRole('complementary', { name: 'Thread' })
    const bar = await within(thread).findByRole('toolbar', { name: 'Catching up on the thread' })
    expect(bar.textContent).toContain('2 new replies')
    // Shown, it is read up to it, quietly.
    scrolledTo((await within(thread).findByText('Saturday')).closest('li')!)
    await waitFor(() =>
      expect(server.requests).toContainEqual({ type: 'mark_thread_read', room: room.id, root: root.id, event: saturday.id, shown: true }),
    )
    await waitFor(() => expect(within(thread).getByRole('toolbar').textContent).toContain('1 new reply'))
    await user.click(within(thread).getByRole('button', { name: 'Mark as read' }))
    expect(server.requests).toContainEqual({ type: 'mark_thread_read', room: room.id, root: root.id, event: sunday.id, shown: false })
    await waitFor(() => expect(within(thread).queryByRole('toolbar')).toBeNull())
  })

  it('marks a thread read by Esc while behind, then closes it', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans?' })
    const saturday = server.receiveInThread(room.id, root, { body: 'Saturday' })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await within(timeline()).findByRole('link', { name: /1 reply/ }))
    const thread = screen.getByRole('complementary', { name: 'Thread' })
    ;(await within(thread).findByText('Saturday')).closest('li')!.focus()
    await user.keyboard('{Escape}')
    expect(server.requests).toContainEqual({ type: 'mark_thread_read', room: room.id, root: root.id, event: saturday.id, shown: false })
    await waitFor(() => expect(within(thread).queryByRole('toolbar')).toBeNull())
    expect(screen.getByRole('complementary', { name: 'Thread' })).toBeTruthy()
    ;(await within(thread).findByText('Saturday')).closest('li')!.focus()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull())
  })

  it('closes a thread on Back without replacing the room or scrolling its timeline', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'Saturday' })
    const base = `/rooms/${room.id}`
    const user = await start(base)
    const view = () => screen.getByRole('region', { name: 'Lounge' })
    const scroller = () => within(view()).getByRole('group', { name: 'Messages' })
    const composer = () => within(view()).getByRole('textbox', { name: 'Message Lounge' })
    const roomNode = view()
    const timelineNode = timeline()
    const scrollNode = scroller()
    const composerNode = composer()
    const summary = await within(timelineNode).findByRole('link', { name: /1 reply/ })
    const originalLine = line('Plans')
    originalLine.focus()
    scrollNode.scrollTop = 120

    const expectSameRoom = () => {
      expect(view()).toBe(roomNode)
      expect(timeline()).toBe(timelineNode)
      expect(scroller()).toBe(scrollNode)
      expect(scrollNode.scrollTop).toBe(120)
      expect(composer()).toBe(composerNode)
    }
    await user.click(summary)
    await screen.findByRole('complementary', { name: 'Thread' })
    expect(location.pathname).toBe(`${base}/threads/${root.id}`)
    expectSameRoom()

    const restore = vi.spyOn(originalLine, 'focus')
    await backInHistory()
    expect(restore).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement).toBe(originalLine)
    expect(location.pathname).toBe(base)
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    expectSameRoom()
  })

  it('positions a remounted timeline at its restored line', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'Earlier message' })
    const base = `/rooms/${room.id}`
    const user = await start(base)
    const original = (await within(timeline()).findByText('Earlier message')).closest('li')!
    original.focus()
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: 'Drafts' }))
    await waitFor(() => expect(location.pathname).toBe('/drafts'))

    const positioned = vi.spyOn(Element.prototype, 'scrollIntoView')
    try {
      await backInHistory()
      const restored = line('Earlier message')
      expect(restored).not.toBe(original)
      expect(document.activeElement).toBe(restored)
      expect(positioned.mock.contexts).toContain(restored)
    } finally {
      positioned.mockRestore()
    }
  })

  it('does not carry focus from a same-URL Back into reopening a cached thread', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'Saturday' })
    server.receive(room.id, { body: 'Something else' })
    const base = `/rooms/${room.id}`
    const user = await start(base)
    const summary = await within(timeline()).findByRole('link', { name: /1 reply/ })

    line('Plans').focus()
    await user.click(summary)
    let thread = screen.getByRole('complementary', { name: 'Thread' })
    await within(thread).findByText('Saturday')
    const threadBox = () => within(thread).getByRole('textbox')
    await waitFor(() => expect(document.activeElement).toBe(threadBox()))
    await user.click(within(thread).getByRole('button', { name: 'Close thread' }))
    line('Something else').focus()

    await backInHistory()
    expect(location.pathname).toBe(base)
    await expectFocus(`event-${root.id}`)
    await backInHistory(1)
    await expectFocus(line('Something else').id)
    await backInHistory()
    await user.click(summary)
    thread = screen.getByRole('complementary', { name: 'Thread' })
    await expectFocus(threadBox().id)
  })

  describe('focus ownership', () => {
    function focusRoom() {
      server.addMatrixAccount()
      const room = server.addRoom('Lounge')
      const root = server.receive(room.id, { body: 'Plans' })
      const reply = server.receiveInThread(room.id, root, { body: 'Quarterly first' })
      const other = server.receiveInThread(room.id, root, { body: 'Quarterly second' })
      const anchor = server.receive(room.id, { body: 'Quarterly anchor' })
      const base = `/rooms/${room.id}`
      const thread = `${base}/threads/${root.id}`
      return { room, root, reply, other, anchor, base, thread, target: `${thread}/at/${reply.id}` }
    }

    function holdDrafts() {
      const request = server.request.bind(server)
      const { promise, resolve } = Promise.withResolvers<void>()
      server.request = async (body) => {
        if (body.type === 'list_room_drafts') await promise
        return request(body)
      }
      return resolve
    }

    async function searchResult(user: Awaited<ReturnType<typeof start>>) {
      await user.keyboard('/')
      await user.type(screen.getByRole('searchbox'), 'Quarterly{Enter}')
      const search = await screen.findByRole('complementary', { name: 'Search' })
      return within(search).findByRole('button', { name: /Quarterly first/ })
    }

    async function preloadRoom() {
      client.reset()
      await waitFor(() => {
        expect(client.matrix.rooms.value).not.toBeNull()
        expect(client.matrix.drafts.drafts.value).not.toBeNull()
      })
    }

    it('records the room box without a focus change after mounting', async () => {
      const { base } = focusRoom()
      await preloadRoom()
      const user = await start(base)
      await expectFocus('message-box')
      await user.click(await within(timeline()).findByRole('link', { name: /2 replies/ }))
      await expectFocus('thread-box')
      await backInHistory()
      await expectFocus('message-box')
    })

    it('records the opened reply on its first showing', async () => {
      const { target, reply, root, room } = focusRoom()
      await preloadRoom()
      const thread = client.matrix.thread(room.id, root.id)
      await waitFor(() => expect(thread.state.value).not.toBeNull())
      const user = await start(target)
      await expectFocus(`thread-event-${reply.id}`)
      await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /^Inbox/ }))
      await screen.findByRole('listbox', { name: 'Messages' })
      await backInHistory()
      await expectFocus(`thread-event-${reply.id}`)
    })

    it.each(['reply', 'jump', 'search Escape'])('keeps %s focus when drafts arrive late', async (from) => {
      const { base, target, reply, anchor } = focusRoom()
      const release = holdDrafts()
      const user = await start(from === 'reply' ? target : from === 'jump' ? `${base}/at/${anchor.id}` : base)
      const id = from === 'reply' ? `thread-event-${reply.id}` : `event-${anchor.id}`
      if (from === 'search Escape') {
        ;(await within(timeline()).findByText('Quarterly anchor')).closest('li')!.focus()
        ;(await searchResult(user)).focus()
        await user.keyboard('{Escape}')
        await waitFor(() => expect(location.pathname).toBe(base))
      }
      await expectFocus(id)
      release()
      await waitFor(() => expect(document.getElementById(from === 'reply' ? 'thread-box' : 'message-box')).toBeTruthy())
      await expectFocus(id)
    })

    it.each(['room', 'thread'])('focuses the late %s box when still at rest', async (view) => {
      const { base, thread } = focusRoom()
      const release = holdDrafts()
      await start(view === 'thread' ? thread : base)
      const id = view === 'thread' ? 'thread-box' : 'message-box'
      expect(document.getElementById(id)).toBeNull()
      release()
      await expectFocus(id)
    })

    it.each(['reply', 'other reply', 'timeline line', 'phone reply'])('returns to the %s after search Escape', async (from) => {
      const { target, reply, other, anchor } = focusRoom()
      const user = await start(target)
      await expectFocus(`thread-event-${reply.id}`)
      const id = from === 'other reply' ? `thread-event-${other.id}`
        : from === 'timeline line' ? `event-${anchor.id}` : `thread-event-${reply.id}`
      document.getElementById(id)!.focus()
      const result = await searchResult(user)
      if (from === 'phone reply') result.closest('aside')!.style.position = 'absolute'
      result.focus()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(location.pathname).toBe(target))
      await expectFocus(id)
    })

    it.each(['result button', 'timeline line'])('keeps the displayed search result on Escape from the %s', async (from) => {
      const { base, root, anchor } = focusRoom()
      const user = await start(base)
      ;(await within(timeline()).findByText('Plans')).closest('li')!.focus()
      await expectFocus(`event-${root.id}`)
      await searchResult(user)
      const result = screen.getByRole('button', { name: /Quarterly anchor/ })
      result.closest('aside')!.style.position = 'static'
      await user.click(result)
      await expectFocus(`event-${anchor.id}`)
      if (from === 'result button') result.focus()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(location.pathname).toBe(base))
      await expectFocus(`event-${anchor.id}`)
    })

    it('enters the timeline on Escape from a linked search', async () => {
      const { base, anchor } = focusRoom()
      const user = await start(`${base}/search/Quarterly`)
      ;(await screen.findByRole('button', { name: /Quarterly first/ })).focus()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(location.pathname).toBe(base))
      await expectFocus(`event-${anchor.id}`)
    })

    it('leaves focus to a fresh route that overtakes a pending arrival', async () => {
      const { base, target, reply, anchor } = focusRoom()
      const user = await start(base)
      ;(await within(timeline()).findByText('Quarterly anchor')).closest('li')!.focus()
      await expectFocus(`event-${anchor.id}`)
      await user.click(screen.getByRole('link', { name: /^\d+ members?$/ }))
      await screen.findByRole('complementary', { name: 'Room info' })

      // A second navigation in the same dispatch, before Preact commits.
      const link = document.createElement('a')
      link.href = target
      document.body.append(link)
      try {
        window.addEventListener('popstate', () => fireEvent.click(link), { once: true })
        await backInHistory()
        expect(location.pathname).toBe(target)
        await expectFocus(`thread-event-${reply.id}`)
      } finally {
        link.remove()
      }
    })

    it('keeps the view focus when leaving the room via its header search field', async () => {
      const { base, anchor } = focusRoom()
      const user = await start(base)
      ;(await within(timeline()).findByText('Quarterly anchor')).closest('li')!.focus()
      await user.keyboard('/')
      expect(document.activeElement).toBe(screen.getByRole('searchbox'))
      await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /^Inbox/ }))
      await screen.findByRole('listbox', { name: 'Messages' })
      await backInHistory()
      await expectFocus(`event-${anchor.id}`)
    })
  })

  it('stays on the bare room on Back after closing a thread', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    server.receiveInThread(room.id, root, { body: 'Saturday' })
    const base = `/rooms/${room.id}`
    const user = await start(base)

    await user.click(await within(timeline()).findByRole('link', { name: /1 reply/ }))
    await user.click(await screen.findByRole('button', { name: 'Close thread' }))
    expect(location.pathname).toBe(base)
    await backInHistory()
    expect(location.pathname).toBe(base)
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
  })

  it('opens threads beside the timeline, which sum them up, and replies in them', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans?' })
    server.receive(room.id, { body: 'Main line' })
    server.receiveInThread(room.id, root, { body: 'Saturday', sender: '@carol:example.org', sender_name: 'Carol' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Main line')
    // The thread's message is the thread's; its root sums it up.
    expect(within(timeline()).getAllByText('Saturday')).toHaveLength(1)
    const summary = within(line('Plans?')).getByRole('link', { name: /1 reply/ })
    expect(summary.textContent).toContain('Saturday')

    await user.click(summary)
    const thread = screen.getByRole('complementary', { name: 'Thread' })
    await within(thread).findByText('Saturday')
    within(thread).getByText('Plans?')
    const box = within(thread).getByRole('textbox', { name: 'Reply in thread' })
    await user.type(box, 'Works for me{Enter}')
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: text('Works for me', { thread: root.event_id }),
    })
    // Being sent, in the thread, not the timeline.
    await within(thread).findByText('Works for me')
    expect(within(timeline()).queryByText('Works for me')).toBeNull()

    // A reply within the thread.
    const threadLine = within(thread).getByText('Saturday').closest('li')!
    await user.click(within(threadLine).getByRole('button', { name: 'Reply' }))
    await user.keyboard('Which time?{Enter}')
    expect(server.requests).toContainEqual({
      type: 'send_matrix_message',
      key: expect.any(String),
      room: room.id,
      content: text('Which time?', { thread: root.event_id, reply_to: '$3' }),
    })

    // As more come, the thread and its summary follow.
    server.receiveInThread(room.id, root, { body: 'Noon' })
    await within(thread).findByText('Noon')
    await within(line('Plans?')).findByRole('link', { name: /2 replies/ })

    await user.click(within(thread).getByRole('button', { name: 'Close thread' }))
    expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull()
    // Any other message may start one.
    await user.click(within(line('Main line')).getByRole('button', { name: 'Reply in thread' }))
    await within(screen.getByRole('complementary', { name: 'Thread' })).findByText('Main line')
  })

  it('shows who is typing and how far members have read, and says when the account types', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const first = server.receive(room.id, { body: 'First' })
    const second = server.receive(room.id, { body: 'Second' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Second')

    server.typing(room.id, [{ user: '@bob:example.org', name: 'Bob' }])
    await screen.findByText('Bob is typing…')
    server.typing(room.id, [
      { user: '@bob:example.org', name: 'Bob' },
      { user: '@carol:example.org', name: null },
    ])
    await screen.findByText('Bob and carol are typing…')
    server.typing(room.id, [])
    await waitFor(() => expect(screen.queryByText(/typing/)).toBeNull())

    // On the last listed event at or before the one read.
    server.read(room.id, [
      { member: { user: '@bob:example.org', name: 'Bob' }, event: first.id, pos: first.pos, ts: null },
      // An event not listed, as a reaction.
      { member: { user: '@carol:example.org', name: 'Carol' }, event: second.id + 10, pos: second.pos + 10, ts: null },
    ])
    await within(line('First')).findByLabelText('Read by Bob')
    within(line('Second')).getByLabelText('Read by Carol')

    await user.keyboard('h')
    expect(server.requests).toContainEqual({ type: 'set_typing', room: room.id, typing: true })
    await user.keyboard('{Backspace}')
    expect(server.requests).toContainEqual({ type: 'set_typing', room: room.id, typing: false })
  })

  it('shows events decrypted late, and drops those that turn out reactions', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge', true)
    const hello = server.receive(room.id, { body: 'Hello' })
    const secret = server.receive(room.id, { kind: 'm.room.encrypted', msgtype: null, encryption: 'undecryptable' })
    const reaction = server.receive(room.id, { kind: 'm.room.encrypted', msgtype: null, encryption: 'undecryptable' })
    await start(`/rooms/${room.id}`)
    await waitFor(() => expect(within(timeline()).getAllByText(/Unable to decrypt/)).toHaveLength(2))

    server.change(room.id, secret, { kind: 'm.room.message', msgtype: 'm.text', body: 'Secret', encryption: 'decrypted' })
    await within(timeline()).findByText('Secret')
    server.relation(room.id, reaction, hello, {
      reactions: [{ key: '👍', shortcode: null, senders: [{ sender: '@bob:example.org', sender_name: 'Bob', event_id: reaction.event_id }] }],
    })
    await waitFor(() => expect(within(timeline()).queryByText(/Unable to decrypt/)).toBeNull())
    within(line('Hello')).getByRole('button', { name: /👍/ })
  })

  it('creates rooms, starts direct chats and joins rooms, opening them', async () => {
    server.addMatrixAccount()
    server.addRoom('Lobby', false, 'left')
    const user = await start()
    const starter = async () => {
      await user.click(await screen.findByRole('button', { name: 'Start a conversation' }))
      return screen.getByRole('dialog', { name: 'Start a conversation' })
    }
    let dialog = await starter()
    await user.type(within(dialog).getByLabelText('Name'), 'Plans')
    await user.type(within(dialog).getByLabelText('Invite'), '@bob:example.org, @carol:example.org')
    await user.click(within(dialog).getByRole('button', { name: 'Create room' }))
    expect(await screen.findByRole('heading', { name: 'Plans' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(server.requests.find((r) => r.type === 'create_matrix_room')).toEqual({
      type: 'create_matrix_room',
      account: 'mx',
      room: { name: 'Plans', topic: null, invite: ['@bob:example.org', '@carol:example.org'], encrypted: true, alias: null },
    })

    dialog = await starter()
    await user.click(within(dialog).getByRole('tab', { name: 'Direct chat' }))
    await user.type(within(dialog).getByLabelText('User'), 'bob{Enter}')
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', 'not a Matrix user id: "bob"')
    await user.type(within(dialog).getByLabelText('User'), ':example.org')
    await user.clear(within(dialog).getByLabelText('User'))
    await user.type(within(dialog).getByLabelText('User'), '@bob:example.org{Enter}')
    expect(await screen.findByRole('heading', { name: 'bob' })).toBeTruthy()

    dialog = await starter()
    await user.click(within(dialog).getByRole('tab', { name: 'Join a room' }))
    await user.type(within(dialog).getByLabelText('Address or id'), '#lobby:example.org{Enter}')
    expect(await screen.findByRole('heading', { name: 'Lobby' })).toBeTruthy()
  })

  it('lists members by power, and changes them, and the name, from the room info', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    room.joined_members = 3
    const member = (user: string, name: string | null, power: number | null, membership: MemberState = 'joined') => ({
      user,
      name,
      power,
      membership,
      kickable: power !== null && power < 50,
      bannable: power !== null && power < 50,
    })
    server.members.set(room.id, {
      members: [
        member('@carol:example.org', 'Carol', 0),
        member(ME, 'Me', 50),
        member('@bob:example.org', 'Bob', null),
        member('@dave:example.org', null, 0, 'invited'),
        member('@eve:example.org', 'Eve', 0, 'banned'),
        member('@gone:example.org', 'Gone', 0, 'left'),
      ],
      powers: { invite: true, name: true, topic: false },
    })
    const user = await start(`/rooms/${room.id}`)
    await user.click(await screen.findByRole('link', { name: '3 members' }))
    const info = await screen.findByRole('complementary', { name: 'Room info' })
    const joined = await within(info).findByRole('region', { name: 'Joined' })
    expect(within(joined).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual([
      'Bob',
      'Me',
      'Carol',
    ])
    expect(within(within(joined).getByRole('listitem', { name: 'Bob' })).getByText('Owner')).toBeTruthy()
    expect(within(info).queryByText('Gone')).toBeNull()

    // A member's profile, from the list, and back to it.
    const profile = async (name: string) => {
      const list = screen.getByRole('complementary', { name: 'Room info' })
      await user.click(within(list).getByRole('link', { name: new RegExp(`^${name}`) }))
      return screen.getByRole('complementary', { name: 'Member' })
    }
    const back = (panel: HTMLElement) => user.click(within(panel).getByRole('button', { name: 'Back to room info' }))
    let panel = await profile('Bob')
    expect(within(panel).getByText('@bob:example.org')).toBeTruthy()
    expect(within(panel).getByText('Owner')).toBeTruthy()
    expect(within(panel).queryByRole('button', { name: 'Remove' })).toBeNull()
    await back(panel)
    // Removing, with a reason.
    panel = await profile('Carol')
    await user.click(within(panel).getByRole('button', { name: 'Remove' }))
    await user.type(within(panel).getByLabelText('Reason'), 'noisy{Enter}')
    await back(panel)
    panel = await profile('dave')
    expect(within(panel).getByText('Invited')).toBeTruthy()
    await user.click(within(panel).getByRole('button', { name: 'Revoke invitation' }))
    await user.click(within(panel).getByRole('button', { name: 'Revoke invitation' }))
    await back(panel)
    panel = await profile('Eve')
    await user.click(within(panel).getByRole('button', { name: 'Unban' }))
    await user.click(within(panel).getByRole('button', { name: 'Unban' }))
    await back(panel)
    const info2 = screen.getByRole('complementary', { name: 'Room info' })
    await user.type(within(info2).getByLabelText('User to invite'), '@frank:example.org{Enter}')
    // The topic is not the account's to change; the name is.
    expect(within(info2).getByLabelText('Topic')).toHaveProperty('disabled', true)
    const name = within(info2).getByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Parlour')
    await user.click(within(info2).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(server.requests.filter((r) => r.type === 'send_matrix_message').map((r) => r.content)).toEqual([
        { type: 'member', user: '@carol:example.org', action: 'kick', reason: 'noisy' },
        { type: 'member', user: '@dave:example.org', action: 'kick', reason: null },
        { type: 'member', user: '@eve:example.org', action: 'unban', reason: null },
        { type: 'member', user: '@frank:example.org', action: 'invite', reason: null },
        { type: 'name', name: 'Parlour' },
      ]),
    )
    // Its id, and a link to it, to copy.
    expect(within(info2).getByText('!lounge:example.org')).toBeTruthy()
    expect(within(info2).queryByText('Address')).toBeNull()
    await user.click(within(info2).getByRole('button', { name: 'Copy link' }))
    expect(await navigator.clipboard.readText()).toBe('https://matrix.to/#/!lounge%3Aexample.org?via=example.org')
    expect(within(info2).getByRole('button', { name: 'Copy link' }).textContent).toBe('Copied')
    await user.click(within(info2).getByRole('button', { name: 'Close room info' }))
    expect(screen.queryByRole('complementary', { name: 'Room info' })).toBeNull()
  })

  it("opens a sender's profile, to mention them or message them", async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.members.set(room.id, {
      members: [
        { user: '@bob:example.org', name: 'Bob', power: 100, membership: 'joined', kickable: false, bannable: false },
        { user: ME, name: 'Me', power: 0, membership: 'joined', kickable: false, bannable: false },
      ],
      powers: { invite: false, name: false, topic: false },
    })
    server.receive(room.id, { body: 'Hello', sender: '@bob:example.org', sender_name: 'Bob' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Hello')
    await user.click(within(line('Hello')).getByRole('link', { name: 'Bob' }))
    const panel = await screen.findByRole('complementary', { name: 'Member' })
    expect(within(panel).getByRole('heading', { name: 'Bob' })).toBeTruthy()
    expect(await within(panel).findByText('Admin')).toBeTruthy()
    // From the timeline, there is no room info to go back to.
    expect(within(panel).queryByRole('button', { name: 'Back to room info' })).toBeNull()

    const box = screen.getByLabelText('Message Lounge') as HTMLTextAreaElement
    await user.type(box, 'Hi ')
    await user.click(within(panel).getByRole('button', { name: 'Mention' }))
    expect(box.value).toBe('Hi [Bob](https://matrix.to/#/@bob:example.org) ')
    expect(document.activeElement).toBe(box)

    await user.click(within(panel).getByRole('button', { name: 'Message' }))
    expect(await screen.findByRole('heading', { name: 'bob' })).toBeTruthy()
  })

  it('shows links to users and rooms as pills, which open them', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const other = server.addRoom('Kitchen')
    server.members.set(room.id, {
      members: [
        { user: '@carol:example.org', name: 'Carol', power: 0, membership: 'joined', kickable: false, bannable: false },
        { user: ME, name: 'Me', power: 0, membership: 'joined', kickable: false, bannable: false },
      ],
      powers: { invite: false, name: false, topic: false },
    })
    server.addRoom('Garden')
    const kitchen = `https://matrix.to/#/${encodeURIComponent(other.room_id)}?via=example.org`
    server.receive(room.id, {
      body: `Ask https://matrix.to/#/%40carol%3Aexample.org in ${kitchen} or https://matrix.to/#/#hall:example.org`,
    })
    server.receive(room.id, {
      body: 'Dave: hi, see Garden',
      html: '<a href="https://matrix.to/#/@dave:example.org" target="_blank" rel="noopener noreferrer">Dave</a>: hi, see <a href="https://matrix.to/#/%23garden:example.org" target="_blank" rel="noopener noreferrer">Garden</a>',
    })
    server.receive(room.id, { body: 'Or https://matrix.to/#/#kitchen:example.org' })
    const user = await start(`/rooms/${room.id}`)
    // Of text, named as the room has them.
    const carol = await within(timeline()).findByRole('link', { name: 'Carol' })
    expect(carol.className).toContain('pill')
    // By its id, and by its address, once the homeserver has resolved it.
    await waitFor(() =>
      expect(
        within(timeline())
          .getAllByRole('link', { name: 'Kitchen' })
          .map((a) => [a.getAttribute('href'), a.className.includes('pill')]),
      ).toEqual([
        [kitchen, true],
        ['https://matrix.to/#/#kitchen:example.org', true],
      ]),
    )
    // A room the account has not is a pill to matrix.to.
    const hall = within(timeline()).getByRole('link', { name: '#hall:example.org' })
    expect(hall.className).toContain('pill')
    expect(hall.getAttribute('href')).toBe('https://matrix.to/#/#hall:example.org')
    expect(server.requests).toContainEqual({ type: 'resolve_room_alias', account: 'mx', alias: '#hall:example.org' })

    await user.click(carol)
    let panel = await screen.findByRole('complementary', { name: 'Member' })
    expect(within(panel).getByText('@carol:example.org')).toBeTruthy()
    // Of HTML, too.
    const dave = within(timeline()).getByRole('link', { name: 'Dave' })
    expect(dave.className).toContain('pill')
    await user.click(dave)
    panel = await screen.findByRole('complementary', { name: 'Member' })
    expect(within(panel).getByText('@dave:example.org')).toBeTruthy()

    await user.click(within(timeline()).getAllByRole('link', { name: 'Kitchen' })[0])
    expect(await screen.findByRole('heading', { name: 'Kitchen' })).toBeTruthy()

    // Of HTML, by its address, once resolved.
    await user.click(screen.getByRole('link', { name: /^Lounge/ }))
    await screen.findByRole('heading', { name: 'Lounge' })
    await waitFor(() =>
      expect(server.requests).toContainEqual({ type: 'resolve_room_alias', account: 'mx', alias: '#garden:example.org' }),
    )
    await user.click(await within(timeline()).findByRole('link', { name: 'Garden' }))
    expect(await screen.findByRole('heading', { name: 'Garden' })).toBeTruthy()
  })

  it('loads earlier events as their start comes into view, until it is out of view', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    for (let i = 1; i <= 2 * TIMELINE_PAGE + 10; i++) server.receive(room.id, { body: `Message ${i}` })
    await start(`/rooms/${room.id}`)
    await within(timeline()).findByText(`Message ${2 * TIMELINE_PAGE + 10}`)
    expect(within(timeline()).queryByText('Message 1')).toBeNull()
    scrolledTo(within(timeline()).getByRole('button', { name: 'Load earlier events' }).closest('li')!)
    // Page after page, while it stays in view.
    await within(timeline()).findByText('Message 1')
    expect(within(timeline()).queryByRole('button', { name: 'Load earlier events' })).toBeNull()
  })

  it('fetches events missing where a gap is, in place', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const first = server.receive(room.id, { body: 'First' })
    const later = server.receive(room.id, { body: 'Later' })
    server.gap(room.id, first, [{ body: 'Oldest' }])
    server.gap(room.id, later, [{ body: 'Missed one' }, { body: 'Missed two' }])
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Later')
    const gaps = within(timeline()).getAllByRole('separator', { name: 'Events missing' })
    expect(gaps).toHaveLength(2)

    // As it comes into view; or else by its button.
    scrolledTo(gaps[1])
    await within(timeline()).findByText('Missed two')
    const bodies = () =>
      within(timeline())
        .getAllByText(/^(Oldest|First|Missed one|Missed two|Later)$/)
        .map((e) => e.textContent!.trim())
    expect(bodies()).toEqual(['First', 'Missed one', 'Missed two', 'Later'])
    expect(within(timeline()).getAllByRole('separator', { name: 'Events missing' })).toHaveLength(1)

    await user.click(within(timeline()).getByRole('button', { name: 'Fetch them' }))
    await within(timeline()).findByText('Oldest')
    expect(bodies()).toEqual(['Oldest', 'First', 'Missed one', 'Missed two', 'Later'])
    expect(within(timeline()).queryByRole('separator', { name: 'Events missing' })).toBeNull()
  })

  const sentContent = () => server.requests.flatMap((r) => (r.type === 'send_matrix_message' ? [r.content] : []))
  const uploadedFile = (body: string) => new File([body], `${body}.txt`, { type: 'text/plain' })
  const fileContent = (body: string) => ({
    type: 'file',
    blob: `blob:${body}`,
    name: `${body}.txt`,
    mime: 'text/plain',
    reply_to: null,
    caption: null,
    thread: null,
  })

  it('sends one attachment with the message as its caption', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const at = { room: room.id, thread: null }
    const user = await start(`/rooms/${room.id}`)
    await user.upload(screen.getByLabelText('Files'), uploadedFile('hello'))
    await screen.findByRole('button', { name: 'Remove hello.txt' })
    await user.keyboard('Here{Enter}')
    await waitFor(() => expect(server.roomDraft(at).attachments).toEqual([]))
    expect(sentContent()).toEqual([{ ...fileContent('hello'), caption: { body: 'Here', format: 'markdown' } }])
    expect(screen.queryByRole('list', { name: 'Files to send' })).toBeNull()
    expect(server.requests).toContainEqual({
      type: 'attach_to_room_draft',
      at,
      blob: 'blob:hello',
      name: 'hello.txt',
      mime: 'text/plain',
    })
  })

  it('sends the text followed by each attachment when there are several', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    await user.upload(screen.getByLabelText('Files'), [uploadedFile('first'), uploadedFile('second')])
    await screen.findByRole('button', { name: 'Remove second.txt' })
    await user.keyboard('Here{Enter}')
    await waitFor(() => expect(sentContent()).toEqual([text('Here'), fileContent('first'), fileContent('second')]))
  })

  it('sends an emote followed by the attachment', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start(`/rooms/${room.id}`)
    await user.upload(screen.getByLabelText('Files'), uploadedFile('hello'))
    await screen.findByRole('button', { name: 'Remove hello.txt' })
    await user.keyboard('/me waves{Enter}')
    await waitFor(() => expect(sentContent()).toEqual([text('waves', { emote: true }), fileContent('hello')]))
  })

  it('sends a file from the thread composer into that thread', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'Plans' })
    const user = await start(`/rooms/${room.id}`)
    await within(timeline()).findByText('Plans')
    await user.click(within(line('Plans')).getByRole('button', { name: 'Reply in thread' }))
    const thread = within(await screen.findByRole('complementary', { name: 'Thread' }))
    await user.upload(await thread.findByLabelText('Files'), uploadedFile('hello'))
    await thread.findByRole('button', { name: 'Remove hello.txt' })
    await user.keyboard('{Enter}')
    await waitFor(() => expect(sentContent()).toEqual([{ ...fileContent('hello'), thread: root.event_id }]))
  })
})

describe('Tab', () => {
  /** What Tab stops at, over the page, by what each is called, with
   * `here` for what has the focus: those before it, by Shift+Tab, and
   * those after it. (Past the page's ends is the browser's own.) */
  async function stops(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
    const from = document.activeElement as HTMLElement
    const walk = async (shift: boolean) => {
      const names: string[] = []
      from.focus()
      for (;;) {
        await user.tab({ shift })
        const at = document.activeElement!
        if (at === document.body) return names
        const line = at.matches('[data-event]') ? `line: ${at.querySelector('[class*=body]')!.textContent}` : null
        names.push(line ?? at.getAttribute('aria-label') ?? at.getAttribute('title') ?? at.textContent!.trim())
      }
    }
    const before = await walk(true)
    const after = await walk(false)
    from.focus()
    return [...before.reverse(), 'here', ...after]
  }

  it('stops once at the nav and at a list, and at the controls of the row the cursor is on', async () => {
    const user = await start('/mail/work/INBOX')
    // The list has the focus, as a whole.
    const list = screen.getByRole('listbox', { name: 'Messages' })
    expect(document.activeElement).toBe(list)
    expect(await stops(user)).toEqual([
      'Menu',
      'Search',
      'Search help',
      'Account',
      // The nav: its link to the view on show.
      'Inbox3',
      'Select all',
      'Select',
      'here',
      // The first row's.
      'Select',
      'Star',
    ])
    // The cursor's row moves, and its controls with it.
    await user.keyboard('j')
    expect(list.getAttribute('aria-activedescendant')).toBe(rows()[1].id)
    await user.tab()
    expect(rows()[1].contains(document.activeElement)).toBe(true)
    // In a field of the row, the shortcuts count: nothing is typed there.
    await user.keyboard('k')
    expect(list.getAttribute('aria-activedescendant')).toBe(rows()[0].id)
    // Esc, from anywhere, goes back to the list.
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(list)
  })

  it('stops once at a room\'s messages: at them all with none chosen, else at the line chosen and its controls', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    server.addRoom('Hall')
    server.receive(room.id, { body: 'see https://example.org/one' })
    server.receive(room.id, { body: 'and https://example.org/two' })
    const user = await start(`/rooms/${room.id}`)
    await within(screen.getByRole('list', { name: 'Timeline' })).findByText(/two/)
    const above = [
      'Menu',
      'Search Lounge',
      'Account',
      // The nav: its link to the room.
      'LLounge',
      'Tags',
      'Room info (m)',
      'Leave',
      'Jump to first unread (Shift+PgUp)',
      'Mark as read (Esc)',
    ]
    // From the box.
    expect(await stops(user)).toEqual([...above, 'Messages', 'Attach files', 'here'])
    // A line chosen is the stop, and what it holds the next ones.
    await user.keyboard('{Escape}k')
    expect(await stops(user)).toEqual([
      ...above,
      'here',
      '@bob:example.org',
      'https://example.org/two',
      'React',
      'Reply',
      'Reply in thread',
      'Options',
      'Attach files',
      'Message Lounge',
    ])
    // Esc chooses none: the messages are the stop again.
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(timelineRest())
    expect(await stops(user)).toEqual([...above, 'here', 'Attach files', 'Message Lounge'])
  })
})

describe('switcher', () => {
  beforeEach(() => localStorage.removeItem('uplink.recent'))

  const options = () =>
    within(screen.getByRole('listbox', { name: 'Views' }))
      .getAllByRole('option')
      .map((o) => o.textContent)

  it('unfolds the nav over the view switched to, and scrolls to it', async () => {
    server.addAccount('home', ['Family', 'Family/Kids'])
    const user = await start('/mail/work/INBOX')
    const nav = within(screen.getByRole('navigation'))
    await user.click(nav.getByRole('button', { name: 'Collapse Family' }))
    await user.click(nav.getByRole('button', { name: /home@example.com/ }))
    expect(nav.queryByRole('link', { name: 'Kids' })).toBeNull()
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
    await user.keyboard('{Control>}k{/Control}kids{Enter}')
    const kids = await nav.findByRole('link', { name: 'Kids' })
    expect(kids.getAttribute('aria-current')).toBe('page')
    await waitFor(() => expect(scrolled.mock.contexts).toContain(kids))
    const folded = JSON.parse(localStorage.getItem('uplink.nav.collapsed')!)
    expect(folded).not.toContain('mail:home')
    expect(folded).not.toContain('home:Family')
    scrolled.mockRestore()

    // What is in view already stays as folded as it is.
    await user.click(nav.getByRole('button', { name: 'Collapse Family' }))
    await user.keyboard('{Control>}k{/Control}home inbox{Enter}')
    await waitFor(() => expect(nav.getByRole('link', { name: /Inbox/, current: 'page' })).toBeTruthy())
    expect(nav.queryByRole('link', { name: 'Kids' })).toBeNull()
    await user.click(nav.getByRole('button', { name: 'Expand Family' }))
  })

  it('switches to the view visited before, with Ctrl+K Enter, even while typing', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const user = await start('/mail/work/INBOX')
    await user.click(await within(screen.getByRole('navigation')).findByRole('link', { name: 'Lounge' }))
    await screen.findByRole('list', { name: 'Timeline' })
    // From the room's composer.
    await user.click(screen.getByRole('textbox', { name: /message/i }))
    await user.keyboard('{Control>}k{/Control}')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Filter views' }))
    // The most recent first, the one on show last; then the nav's order.
    expect(options()[0]).toBe('Inboxwork@example.com')
    expect(options().at(-1)).toBe(`LLounge${ME}`)
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(location.pathname).toBe('/mail/work/INBOX')
    expect(localStorage.getItem('uplink.recent')).toBe(JSON.stringify(['/mail/work/INBOX', `/rooms/${room.id}`]))

    await user.keyboard('{Control>}k{/Control}')
    expect(options()[0]).toBe(`LLounge${ME}`)
    // Ctrl+K again closes it.
    await user.keyboard('{Control>}k{/Control}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('moves a page at a time, keeping one option of the last page in view', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Control>}k{/Control}')
    // jsdom does no layout: a list showing four options.
    const list = screen.getByRole('listbox', { name: 'Views' })
    Object.defineProperty(list, 'clientHeight', { value: 100 })
    for (const option of list.children) Object.defineProperty(option, 'offsetHeight', { value: 25 })
    const highlighted = () => within(list).getAllByRole('option').findIndex((o) => o.getAttribute('aria-selected') === 'true')
    const last = within(list).getAllByRole('option').length - 1
    expect(last).toBeGreaterThan(6)
    await user.keyboard('{PageDown}')
    expect(highlighted()).toBe(3)
    await user.keyboard('{PageDown}')
    expect(highlighted()).toBe(6)
    await user.keyboard('{PageUp}')
    expect(highlighted()).toBe(3)
    await user.keyboard('{PageDown}'.repeat(last))
    expect(highlighted()).toBe(last)
    await user.keyboard('{PageUp}'.repeat(last))
    expect(highlighted()).toBe(0)
  })

  it('filters by every word typed, of the name or the account', async () => {
    server.addAccount('home', ['Projects'])
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Control>}k{/Control}')
    await user.keyboard('proj')
    expect(options()).toEqual(['Projectswork@example.com', 'Projectshome@example.com'])
    await user.keyboard(' home{ArrowDown}{ArrowUp}{Enter}')
    const nav = screen.getByRole('navigation')
    const current = nav.querySelector('[aria-current=page]')!
    expect(current.textContent).toBe('Projects')
    expect(current.closest('section')!.textContent).toContain('home@example.com')
  })
})

describe('home', () => {
  const bucketRows = (name: string) =>
    within(screen.getByRole('group', { name })).queryAllByRole('option').map((row) => row.querySelector('[class*=title]')!.textContent)

  it('marks a preview from a followed thread', async () => {
    server.addMatrixAccount()
    const threaded = server.addRoom('Lunch')
    const root = server.receive(threaded.id, { body: 'Lunch plans?', followed: true })
    server.receiveInThread(threaded.id, root, { body: 'Saturday at noon' })
    const plain = server.addRoom('Lobby')
    server.receive(plain.id, { body: 'Hello there' })

    await start('/')
    const home = within(await screen.findByRole('region', { name: 'Home' }))
    const lunch = await home.findByRole('option', { name: /Lunch/ })
    expect(lunch.querySelector('[class*=text]')!.textContent).toBe('Bob: Saturday at noon')
    expect(within(lunch).getByRole('img', { name: 'In a thread' })).toBeTruthy()

    const lobby = await home.findByRole('option', { name: /Lobby/ })
    expect(lobby.querySelector('[class*=text]')!.textContent).toBe('Bob: Hello there')
    expect(within(lobby).queryByRole('img', { name: 'In a thread' })).toBeNull()
  })

  it('opens the followed thread for a reply shown in Urgent', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lunch')
    const root = server.receive(room.id, { body: 'Lunch plans?', followed: true })
    room.read_up_to = server.marker(room.id, root.id)
    const reply = server.receiveInThread(room.id, root, { body: 'Saturday at noon' })
    vi.spyOn(server as unknown as { homeBuckets: typeof server['homeBuckets'] }, 'homeBuckets').mockReturnValue([
      {
        name: 'Urgent',
        query: 'is:followed is:notifying is:new',
        badge: 'alert',
        items: () => server['matrixRooms']().map((room) => ({ kind: 'room', room, hits: null })),
      },
    ])

    const user = await start('/')
    const urgent = within(await screen.findByRole('group', { name: 'Urgent' }))
    const row = await urgent.findByRole('option', { name: /Lunch/ })
    expect(within(row).getByText(/Saturday at noon/)).toBeTruthy()
    expect(within(row).getByRole('img', { name: 'In a thread' })).toBeTruthy()

    await user.click(row)
    await screen.findByRole('list', { name: 'Timeline' })
    expect(location.pathname).toBe(`/rooms/${room.id}/threads/${root.id}/at/${reply.id}`)
    const thread = await screen.findByRole('complementary', { name: 'Thread' })
    await within(thread).findByText('Saturday at noon')
  })

  it('previews the main message ahead of a quiet reply in an unfollowed thread', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lunch')
    const root = server.receive(room.id, { body: 'Lunch plans?' })
    server.receiveInThread(room.id, root, { body: 'Saturday at noon' })

    await start('/')
    const home = within(await screen.findByRole('region', { name: 'Home' }))
    const row = await home.findByRole('option', { name: /Lunch/ })
    expect(row.querySelector('[class*=text]')!.textContent).toBe('Bob: Lunch plans?')
    expect(within(row).queryByRole('img', { name: 'In a thread' })).toBeNull()
  })

  it('lists the buckets, and e is done with any row, s stars it', async () => {
    server.addMatrixAccount()
    const lobby = server.addRoom('Lobby')
    server.receive(lobby.id, { body: 'Hello there' })
    server.addRoom('Quiet')
    const user = await start('/')
    expect(screen.getByRole('link', { name: /^Home/ }).getAttribute('aria-current')).toBe('page')
    await waitFor(() => expect(bucketRows('Now')).toEqual(['Lobby']))
    const detail = () => {
      const row = within(screen.getByRole('group', { name: 'Now' })).getAllByRole('option')[0]
      return [row.querySelector('[class*=text]')!.textContent, row.querySelector('[title$=unread]')?.textContent]
    }
    // A room says what its latest message does, as mail its snippet, and
    // at the end how many are unread.
    expect(detail()).toEqual(['Bob: Hello there', '1'])
    server.receive(lobby.id, { body: 'Lunch?\nAt noon', sender_name: 'Carol', sender: '@carol:example.org' })
    await waitFor(() => expect(detail()).toEqual(['Carol: Lunch? At noon', '2']))
    expect(bucketRows('Inbox')).toHaveLength(3)
    expect(within(screen.getByRole('group', { name: 'Later' })).getByText('Nothing.')).toBeTruthy()
    expect(within(screen.getByRole('navigation', { name: 'Buckets' })).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Now 1',
      'Inbox 3',
      'Later 0',
    ])

    await client.todos.create('Pay rent')
    // To-dos come first.
    await waitFor(() => expect(bucketRows('Now')).toEqual(['Pay rent', 'Lobby']))
    const focused = () => screen.getByRole('region', { name: 'Home' }).querySelector('[aria-current=true] [class*=title]')!.textContent
    // The cursor stays on its row as another comes before it.
    expect(focused()).toBe('Lobby')
    await user.keyboard('k')
    expect(focused()).toBe('Pay rent')
    await user.keyboard('e')
    await waitFor(() => expect(bucketRows('Now')).toEqual(['Lobby']))
    // The room: s favourites it, e reads it.
    await user.keyboard('s')
    await waitFor(() => expect(server.rooms.find((r) => r.id === lobby.id)!.tags).toEqual(['m.favourite']))
    await user.keyboard('e')
    await waitFor(() => expect(bucketRows('Now')).toEqual([]))
    // Mail: e archives it.
    expect(focused()).toBe(bucketRows('Inbox')[0])
    await user.keyboard('e')
    await waitFor(() => expect(bucketRows('Inbox')).toHaveLength(2))
    // A heading opens its bucket as a list.
    const inbox = screen.getByRole('group', { name: 'Inbox' })
    expect(decodeURIComponent(within(inbox).getByRole('link', { name: /^Inbox/ }).getAttribute('href')!)).toBe(
      '/search/bucket:Inbox',
    )
    // Opening mail opens it in a list of the bucket's, whose list is home:
    // back (u) is home, where the cursor is where it was.
    const subject = () =>
      screen.getByRole('region', { name: 'Home' }).querySelector('[aria-current=true] [class*=subject]')!.textContent
    const [first, second] = [...inbox.querySelectorAll('[class*=subject]')].map((s) => s.textContent)
    await user.keyboard('j')
    expect(subject()).toBe(second)
    await user.keyboard('gh')
    await screen.findByRole('region', { name: 'Home' })
    await user.keyboard('{Enter}')
    expect(decodeURIComponent(location.pathname)).toMatch(/^\/search\/bucket:Inbox\/\d+$/)
    await screen.findByRole('heading', { name: new RegExp(second!) })
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('bucket:Inbox ')
    // j and k go through the bucket's mail, still of home.
    await user.keyboard('k')
    await screen.findByRole('heading', { name: new RegExp(first!) })
    await user.keyboard('j')
    await screen.findByRole('heading', { name: new RegExp(second!) })
    await user.keyboard('u')
    await screen.findByRole('region', { name: 'Home' })
    expect(location.pathname).toBe('/')
    expect(subject()).toBe(second)
    // Its row gone, the cursor goes to the next, or else the last.
    await user.keyboard('k')
    expect(subject()).toBe(first)
    await user.keyboard('{Enter}')
    await screen.findByRole('heading', { name: new RegExp(first!) })
    // Archived, it goes back home too.
    await user.keyboard('e')
    await screen.findByRole('region', { name: 'Home' })
    await waitFor(() => expect(bucketRows('Inbox')).toHaveLength(1))
    expect(subject()).toBe(second)
  })

  it('quotes a bucket name with spaces in its heading link', async () => {
    vi.spyOn(server as unknown as { homeBuckets: typeof server['homeBuckets'] }, 'homeBuckets').mockReturnValue([
      { name: 'Very urgent', query: 'is:mention', items: () => [] },
    ])
    await start('/')
    const bucket = within(await screen.findByRole('group', { name: 'Very urgent' }))
    const heading = bucket.getByRole('link', { name: /^Very urgent/ })
    expect(decodeURIComponent(heading.getAttribute('href')!)).toBe('/search/bucket:"Very urgent"')
  })

  function readRoomWithMention() {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Already caught up' })
    server.receive(room.id, { body: 'A mention for you', highlight: true })
    const latest = server.receive(room.id, { body: 'Latest message' })
    room.read_up_to = server.marker(room.id, latest.id)
    room.fully_read = server.marker(room.id, old.id)
    return { room, latest }
  }

  function showRoomsInHome() {
    // The fake's default buckets omit Urgent and show only unread rooms.
    vi.spyOn(server as unknown as { homeBuckets: typeof server['homeBuckets'] }, 'homeBuckets').mockReturnValue([
      {
        name: 'Urgent',
        query: 'is:mention is:new',
        items: () => server['matrixRooms']()
          .filter((room) => room.mentions > 0)
          .map((room) => ({ kind: 'room', room, hits: null })),
      },
      {
        name: 'Starred',
        query: 'is:room is:starred',
        items: () => server['matrixRooms']()
          .filter((room) => room.tags.includes('m.favourite'))
          .map((room) => ({ kind: 'room', room, hits: null })),
      },
    ])
  }

  it('catches up a read room in Urgent when e is pressed on its row', async () => {
    const { room, latest } = readRoomWithMention()
    showRoomsInHome()
    const user = await start('/')
    const urgent = within(await screen.findByRole('group', { name: 'Urgent' }))
    const row = await urgent.findByRole('option', { name: /Lounge/ })
    expect(row.getAttribute('aria-current')).toBe('true')
    expect(client.matrix.rooms.value!.find((r) => r.id === room.id)).toMatchObject({ unread: 0, mentions: 1 })

    await user.keyboard('e')
    expect(server.requests).toContainEqual({ type: 'mark_room_read', room: room.id, event: latest.id, shown: false, fully: true })
    await waitFor(() => expect(screen.queryByRole('option', { name: /Lounge/ })).toBeNull())
  })

  it('sends no room read request when e is pressed on a caught-up room', async () => {
    const { room, latest } = readRoomWithMention()
    room.fully_read = server.marker(room.id, latest.id)
    room.tags = ['m.favourite']
    showRoomsInHome()
    const user = await start('/')
    const starred = within(await screen.findByRole('group', { name: 'Starred' }))
    const row = await starred.findByRole('option', { name: /Lounge/ })
    expect(row.getAttribute('aria-current')).toBe('true')

    const before = server.requests.length
    await user.keyboard('e')
    expect(server.requests.slice(before).filter((r) => r.type === 'mark_room_read' || r.type === 'mark_room_fully_read')).toEqual([])
  })

  it('offers Mark as read for a mixed selection whose room still needs catching up', async () => {
    const { room, latest } = readRoomWithMention()
    server.deliver('work', 'Lounge plans', ['INBOX'])
    const user = await start()
    await user.keyboard('/')
    screen.getByRole<HTMLInputElement>('searchbox').select()
    await user.keyboard('lounge{Enter}')
    await waitFor(() => expect(rows()).toHaveLength(2))
    const toolbar = within(screen.getByRole('toolbar', { name: 'Selection' }))
    await user.click(toolbar.getByRole('checkbox', { name: 'Select all' }))
    expect(toolbar.getByText('2 selected')).toBeTruthy()
    const markAsRead = toolbar.getByRole<HTMLButtonElement>('button', { name: 'Mark as read' })
    expect(markAsRead.disabled).toBe(false)

    await user.click(markAsRead)
    expect(server.requests).toContainEqual({ type: 'mark_room_read', room: room.id, event: latest.id, shown: false, fully: true })
  })

  it('is kept current while elsewhere, to show at once', async () => {
    const user = await start('/mail/work/INBOX')
    await vi.waitFor(() => expect(client.home.rows.value).toHaveLength(3))
    await client.todos.create('Pay rent')
    // Not on show, it is told of the to-do.
    await vi.waitFor(() => expect(client.home.rows.value).toHaveLength(4))
    const subscribed = server.requests.filter((r) => r.type === 'subscribe').length
    await user.keyboard('gh')
    expect(bucketRows('Now')).toEqual(['Pay rent'])
    expect(server.requests.filter((r) => r.type === 'subscribe')).toHaveLength(subscribed)
  })

  it('shows the agenda of today and tomorrow', async () => {
    const now = new Date()
    const at = (days: number, hour: number) =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour).toISOString()
    server.addEvent('work', 'Standup', at(1, 9), at(1, 10))
    server.addEvent('work', 'Far off', at(5, 9), at(5, 10))
    await start('/')
    const agenda = await screen.findByRole('list', { name: 'Agenda' })
    expect(agenda.textContent).toBe('Tomorrow 09:00 Standup')
  })
})

describe('search', () => {
  it.each([
    { read: 'latest', fullyRead: 'old', badge: '@1' },
    { read: 'old', fullyRead: 'latest', badge: null },
  ] as const)('shows the mention badge for search rows with markers $read / $fullyRead', async ({ read, fullyRead, badge }) => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const old = server.receive(room.id, { body: 'Already caught up' })
    server.receive(room.id, { body: 'A mention for you', highlight: true })
    const latest = server.receive(room.id, { body: 'Latest message' })
    const markers = { old: server.marker(room.id, old.id), latest: server.marker(room.id, latest.id) }
    room.read_up_to = markers[read]
    room.fully_read = markers[fullyRead]

    await start('/search/Lounge')
    const row = await within(screen.getByRole('listbox', { name: 'Messages' })).findByRole('option', { name: /Lounge/ })
    expect(within(row).queryByTitle('Mentioning you')?.textContent ?? null).toBe(badge)
  })

  it('lists rooms, to-dos and events among the mail, a room found by its messages as one row', async () => {
    server.addMatrixAccount()
    const club = server.addRoom('Lunch club')
    server.receive(club.id, { body: 'Bring a friend' })
    const kitchen = server.addRoom('Kitchen')
    server.receive(kitchen.id, { body: 'Lunch at noon?' })
    server.receive(kitchen.id, { body: 'Lunch is ready' })
    server.addEvent('work', 'Team lunch', '2026-11-20T12:00:00Z', '2026-11-20T13:00:00Z')
    server.deliver('work', 'Lunch plans')
    const user = await start()
    await client.todos.create('Book lunch')
    await user.keyboard('/')
    screen.getByRole<HTMLInputElement>('searchbox').select()
    await user.keyboard('lunch{Enter}')
    const titles = () => rows().map((row) => row.querySelector('[class*=from]')!.textContent)
    await waitFor(() => expect(titles()).toHaveLength(5))
    expect(titles()).toEqual(expect.arrayContaining(['Lunch club', 'Kitchen 2', 'Book lunch', 'Team lunch']))
    expect(subjects()).toContain('Lunch plans')
    // A room found by its messages says how many, and the latest of them;
    // one found by its name, as home's, its latest message.
    const row = (title: string) => rows().find((r) => r.querySelector('[class*=from]')!.textContent === title)!
    expect(row('Kitchen 2').querySelector('[class*=subject]')!.textContent).toBe('Bob: Lunch is ready')
    expect(row('Lunch club').querySelector('[class*=subject]')!.textContent).toBe('Bob: Bring a friend')
    await user.click(row('Kitchen 2'))
    expect(location.pathname).toBe(`/rooms/${kitchen.id}/search/lunch`)
    history.back()
    await waitFor(() => expect(titles()).toHaveLength(5))
    await user.click(row('Lunch club'))
    expect(location.pathname).toBe(`/rooms/${club.id}`)
  })

  it('says how far rooms\' history is fetched, and what of it searches may have missed', async () => {
    server.addMatrixAccount()
    // Midday, that the day is the same in every time zone.
    const since = Date.UTC(2024, 2, 3, 12)
    const lounge = server.addRoom('Lounge')
    lounge.history = { type: 'fetching', since, created: Date.UTC(2020, 0, 1) }
    server.addRoom('Hall').history = { type: 'partial', since: Date.UTC(2025, 0, 9, 12) }
    server.addRoom('Kitchen')
    server.receive(lounge.id, { body: 'Lunch at noon?' })
    const user = await start()

    // The nav, as of mail's first sync (`historyProgress`'s tests count).
    const nav = within(screen.getByRole('navigation'))
    const status = await nav.findByTitle('Fetching the history of 1 room: stored since 2024-03-03')
    expect(status.textContent).toMatch(/^ \(syncing, \d+%\)$/)

    // A search that looked through their messages.
    await user.keyboard('/')
    screen.getByRole<HTMLInputElement>('searchbox').select()
    await user.keyboard('lunch{Enter}')
    const summary = await screen.findByText('Only stored history is searched, and not all of 2 rooms is.')
    await user.click(summary)
    const missed = within(screen.getByRole('list', { name: 'Rooms searched in part' }))
    expect(missed.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Lounge: stored since 2024-03-03; the rest is being fetched',
      'Hall: stored since 2025-01-09; before, only what was scrolled to',
    ])
    // Not of its rows.
    expect(rows()).toHaveLength(1)

    // A room's own search.
    await user.click(rows()[0])
    const search = await screen.findByRole('complementary', { name: 'Search' })
    expect(
      await within(search).findByText(
        'Only stored history is searched: all of it stored since 2024-03-03; the rest is being fetched.',
      ),
    ).toBeTruthy()
  })

  it('selects rooms with mail, to do to them only what applies to both', async () => {
    server.addMatrixAccount()
    const kitchen = server.addRoom('Kitchen')
    server.receive(kitchen.id, { body: 'Lunch at noon?' })
    server.deliver('work', 'Lunch plans')
    const user = await start()
    await client.todos.create('Book lunch')
    await user.keyboard('/')
    screen.getByRole<HTMLInputElement>('searchbox').select()
    await user.keyboard('lunch{Enter}')
    await waitFor(() => expect(rows()).toHaveLength(3))
    // Every row has a box.
    expect(rows().every((r) => r.querySelector('input[type=checkbox]') !== null)).toBe(true)
    const toolbar = screen.getByRole('toolbar', { name: 'Selection' })
    // With a to-do, nothing applies to all three.
    await user.click(within(toolbar).getByRole('checkbox', { name: 'Select all' }))
    expect(within(toolbar).getByText('3 selected')).toBeTruthy()
    expect(within(toolbar).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Select'])
    await user.click(within(rows().find((r) => r.textContent!.includes('Book lunch'))!).getByRole('checkbox'))
    expect(within(toolbar).getByText('2 selected')).toBeTruthy()
    expect(within(toolbar).queryByRole('button', { name: 'Archive' })).toBeNull()
    expect(within(toolbar).queryByRole('button', { name: 'Delete' })).toBeNull()

    await user.click(within(toolbar).getByRole('button', { name: 'Mark as read' }))
    await waitFor(() => expect(server.requests.some((r) => r.type === 'mark_room_read' && r.room === kitchen.id)).toBe(true))
    expect(server.requests.some((r) => r.type === 'act_on_conversations' && r.action.type === 'read')).toBe(true)

    await user.click(within(toolbar).getByRole('button', { name: 'Add star' }))
    await waitFor(() =>
      expect(server.requests.find((r) => r.type === 'modify_room_tags')).toMatchObject({ rooms: [kitchen.id], add: ['m.favourite'] }),
    )
    expect(server.requests.some((r) => r.type === 'act_on_conversations' && r.action.type === 'star')).toBe(true)

    // Of mail alone, every action again.
    await user.click(within(rows().find((r) => r.textContent!.includes('Kitchen'))!).getByRole('checkbox'))
    expect(within(toolbar).getByRole('button', { name: 'Archive' })).toBeTruthy()
  })

  it('deletes mail, to-dos and events selected together, the events once asked', async () => {
    const own = server.addEvent('work', 'Lunch review', '2026-11-20T12:00:00Z', '2026-11-20T13:00:00Z')
    server.addEvent('work', 'Lunch with Bob', '2026-11-21T12:00:00Z', '2026-11-21T13:00:00Z', { response: 'accepted' })
    server.deliver('work', 'Lunch plans')
    const user = await start()
    await client.todos.create('Book lunch')
    await user.keyboard('/')
    screen.getByRole<HTMLInputElement>('searchbox').select()
    await user.keyboard('lunch{Enter}')
    await waitFor(() => expect(rows()).toHaveLength(4))
    const toolbar = screen.getByRole('toolbar', { name: 'Selection' })
    const box = (text: string) => within(rows().find((r) => r.textContent!.includes(text))!).getByRole('checkbox')
    // Another's event is not the user's to delete.
    await user.click(box('Lunch with Bob'))
    expect(within(toolbar).queryByRole('button', { name: 'Delete' })).toBeNull()
    await user.click(box('Lunch with Bob'))

    // A to-do and mail are deleted at once.
    await user.click(box('Book lunch'))
    await user.click(box('Lunch plans'))
    await user.click(box('Lunch review'))
    await user.click(within(toolbar).getByRole('button', { name: 'Delete' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete the event' })
    expect(dialog.textContent).toContain('Lunch review')
    expect(server.requests.some((r) => r.type === 'delete_todo')).toBe(false)
    await user.click(within(dialog).getByRole('button', { name: 'Keep' }))
    expect(server.requests.some((r) => r.type === 'delete_event' || r.type === 'delete_todo')).toBe(false)

    await user.keyboard('#')
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(server.requests.find((r) => r.type === 'delete_event')).toMatchObject({ event: own.id, series: false }))
    expect(server.requests.some((r) => r.type === 'delete_todo')).toBe(true)
    expect(server.requests.some((r) => r.type === 'act_on_conversations' && r.action.type === 'trash')).toBe(true)
  })
})

describe('to-dos', () => {
  const todoTitles = () =>
    within(screen.getByRole('listbox', { name: 'To-do list' }))
      .getAllByRole('option')
      .map((item) => item.querySelector('[class*=title]')!.textContent)
  const navCount = () => screen.getByRole('link', { name: /^To-dos/ }).textContent

  it('searches done to-dos within the to-do scope', async () => {
    await server.request({ type: 'create_todo', title: 'Quixotic errands', notes: '', due: null, message: null, room_event: null })
    await server.request({ type: 'edit_todo', todo: server.todos[0].id, edit: { field: 'done', done: true } })
    expect(server.todos[0].done_at).not.toBeNull()
    await server.request({ type: 'create_todo', title: 'Other errands', notes: '', due: null, message: null, room_event: null })
    server.deliver('work', 'Quixotic mail')
    const user = await start('/todos')
    const scope = '(is:todo OR is:done) '
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe(scope)
    await user.keyboard('/quixotic{Enter}')
    expect(location.pathname).toBe('/search/' + encodeURIComponent(scope + 'quixotic'))
    const hits = within(await screen.findByRole('listbox', { name: 'Messages' }))
    expect(await hits.findAllByRole('option')).toHaveLength(1)
    expect(hits.getByRole('option').textContent).toContain('Quixotic errands')
  })

  it('flags a message with Shift+t, which a to-do then follows up', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('{Shift>}t{/Shift}')
    await waitFor(() => expect(within(rows()[0]).getByTitle(/^Flagged/)).toBeTruthy())
    expect(navCount()).toBe('To-dos1')

    await user.keyboard('gk')
    expect(location.pathname).toBe('/todos')
    await waitFor(() => expect(todoTitles()).toEqual(['First']))
    // The to-do opens the message, by itself; back is back to the to-dos.
    await user.keyboard('{Enter}')
    expect(location.pathname).toMatch(/^\/message\/\d+$/)
    await screen.findByText('Body of First')
    expect(screen.getByRole('heading', { name: /First/ }).querySelector('[title^=Flagged]')).toBeTruthy()
    // Unflagging marks the to-do done.
    await user.keyboard('{Shift>}t{/Shift}')
    await waitFor(() => expect(screen.getByRole('heading', { name: /First/ }).querySelector('[title^=Flagged]')).toBeNull())
    await user.keyboard('u')
    await screen.findByRole('region', { name: 'To-dos' })
    await waitFor(() => expect(server.todos[0].done_at).not.toBeNull())
    expect(navCount()).toBe('To-dos')
  })

  it('adds with a, finishes with e, deletes with #, and renames with Enter', async () => {
    const user = await start('/todos')
    await screen.findByText('Nothing to do.')
    await user.keyboard('a')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'New to-do' }))
    await user.keyboard('Call Bob{Enter}Pay rent{Enter}{Escape}')
    await waitFor(() => expect(todoTitles()).toEqual(['Call Bob', 'Pay rent']))
    expect(screen.getByRole('textbox', { name: 'New to-do' })).toHaveProperty('value', '')

    await user.keyboard('e')
    await waitFor(() => expect(todoTitles()).toEqual(['Pay rent', 'Call Bob']))
    expect(screen.getAllByRole('checkbox', { name: 'Done' }).map((c) => (c as HTMLInputElement).checked)).toEqual([
      false,
      true,
    ])

    await user.keyboard('{Enter}')
    const title = screen.getByRole('textbox', { name: 'Title' })
    expect(document.activeElement).toBe(title)
    await user.keyboard('Pay the rent{Enter}')
    await waitFor(() => expect(todoTitles()).toEqual(['Pay the rent', 'Call Bob']))

    await user.keyboard('j#')
    await waitFor(() => expect(todoTitles()).toEqual(['Pay the rent']))
  })
})

describe('history', () => {
  const items = () => within(screen.getByRole('listbox', { name: 'History' })).getAllByRole('option')

  it('undoes the last action with z anywhere, and the one before with z again', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['Third']))

    await user.keyboard('z')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    await user.keyboard('z')
    await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
  })

  it('lists what was done, newest first, and undoes and redoes with z', async () => {
    const user = await start('/mail/work/INBOX')
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    await user.keyboard('gz')
    await screen.findByRole('listbox', { name: 'History' })
    expect(items().map((i) => i.querySelector('[class*=description]')!.textContent)).toEqual([
      server.lastDescription(),
    ])

    await user.keyboard('z')
    await waitFor(() => expect(items()).toHaveLength(2))
    expect(within(items()[0]).getByRole('button').textContent).toBe('Redo')
    expect(within(items()[1]).queryByRole('button')).toBeNull()
    expect(items()[1].textContent).toContain('undone')
    await user.keyboard('gi')
    await waitFor(() => expect(subjects()).toEqual(['First', 'Second', 'Third']))
  })

  it('lists edits of one text that follow each other as one, which opens', async () => {
    server.addMatrixAccount()
    const room = server.addRoom('Lounge')
    const at = { room: room.id, thread: null }
    const user = await start('/mail/work/INBOX')
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    const archived = server.lastDescription()
    server.editRoomDraftElsewhere(at, { offset: 0, delete: '', insert: 'Hel' })
    server.editRoomDraftElsewhere(at, { offset: 3, delete: '', insert: 'lo' })
    await user.keyboard('gz')
    await screen.findByRole('listbox', { name: 'History' })
    const descriptions = () => items().map((i) => i.querySelector('[class*=description]')!.textContent)
    expect(descriptions()).toEqual(['Edited the draft 2 edits', archived])

    // Opened by its button, or by Enter on its line: each is undone
    // alone.
    await user.keyboard('{Enter}')
    expect(descriptions()).toEqual(['Edited the draft 2 edits', 'Edited the draft', 'Edited the draft', archived])
    await user.click(within(items()[1]).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(server.roomDraft(at).text).toBe('Hel'))
    // The undo is an edit of the text too: of the run.
    expect(descriptions()[0]).toBe('Edited the draft 3 edits')
    await user.click(within(items()[0]).getByRole('button', { name: 'Hide' }))
    expect(descriptions()).toEqual(['Edited the draft 3 edits', archived])
  })

  it('lists what is not yet at the providers above what was done, linked below the accounts', async () => {
    server.addMatrixAccount()
    const user = await start('/mail/work/INBOX')
    await user.keyboard('e')
    await waitFor(() => expect(subjects()).toEqual(['Second', 'Third']))
    const archived = server.lastDescription()
    server.pend('work', null, [
      { op: { id: 7, description: 'Starred 1 message', ts: Date.UTC(2026, 10, 10, 9) }, entries: 1, refused: [] },
    ])
    const nav = screen.getByRole('navigation')
    const last = within(nav).getAllByRole('link').at(-1)!
    expect(last.textContent).toMatch(/^History/)
    expect(last.closest('ul')!.previousElementSibling!.getAttribute('aria-label')).toMatch(/^Rooms of /)
    await user.click(last)

    const [outbox, done] = await screen.findAllByRole('region', { name: /^(Outbox|History)$/ })
    expect(outbox.getAttribute('aria-label')).toBe('Outbox')
    await within(outbox).findByText('Starred 1 message')
    expect(done.getAttribute('aria-label')).toBe('History')
    expect(within(done).getAllByRole('option').map((i) => i.querySelector('[class*=description]')!.textContent)).toEqual([
      archived,
    ])
  })
})

describe('matrix security', () => {
  beforeEach(() => server.addMatrixAccount())

  it('shows the device and its trust, and recovers with the recovery key', async () => {
    const user = await start('/matrix/mx/security')
    const page = await screen.findByRole('region', { name: 'This device' })
    await within(page).findByText(/Not verified/)
    const devices = screen.getByRole('region', { name: 'Devices' })
    within(devices).getByText('Element Android')
    within(within(devices).getByText('uplink (mx)').closest('tr')!).getByText('Not verified')

    const recover = screen.getByRole('region', { name: 'Recover' })
    await user.type(within(recover).getByLabelText('Recovery key or passphrase'), 'wrong')
    await user.click(within(recover).getByRole('button', { name: 'Recover' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('wrong key')

    await user.clear(within(recover).getByLabelText('Recovery key or passphrase'))
    await user.type(within(recover).getByLabelText('Recovery key or passphrase'), RECOVERY_KEY)
    await user.click(within(recover).getByRole('button', { name: 'Recover' }))
    await within(page).findByText(/Verified by the account/)
    expect(screen.queryByRole('region', { name: 'Recover' })).toBeNull()
    within(page).getByText('In use')
  })

  it('imports and exports room keys', async () => {
    const user = await start('/matrix/mx/security')
    const importing = await screen.findByRole('form', { name: 'Import room keys' })
    await user.upload(within(importing).getByLabelText('Exported keys'), new File(['keys'], 'element-keys.txt'))
    await user.type(within(importing).getByLabelText('Import passphrase'), 'export passphrase')
    await user.click(within(importing).getByRole('button', { name: 'Import' }))
    await within(importing).findByText('Imported 3 new keys of 5.')

    const exporting = screen.getByRole('form', { name: 'Export room keys' })
    const button = within(exporting).getByRole('button', { name: 'Export' })
    await user.type(within(exporting).getByLabelText('Export passphrase'), 'secret')
    expect(button).toHaveProperty('disabled', true)
    await user.type(within(exporting).getByLabelText('Export passphrase again'), 'secret')
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await user.click(button)
    await waitFor(() => expect(clicked).toHaveBeenCalled())
    expect((clicked.mock.contexts[0] as HTMLAnchorElement).download).toBe('element-keys-mx.txt')
  })

  it('verifies with another device by comparing emoji', async () => {
    const user = await start('/matrix/mx/security')
    const page = await screen.findByRole('region', { name: 'This device' })
    await user.click(within(page).getByRole('button', { name: 'Verify with another device' }))
    const verification = await screen.findByRole('region', { name: 'Verification' })
    within(verification).getByText(/Waiting for another device of the account to accept/)
    expect(within(page).getByRole('button', { name: 'Verify with another device' })).toHaveProperty('disabled', true)

    const emoji = [
      { symbol: '🐶', description: 'Dog' },
      { symbol: '🔑', description: 'Key' },
    ]
    server.verificationChanged('mx', 'flow1', {
      other_device: 'PHONE',
      phase: { type: 'compare', emoji, decimals: [1234, 5678, 9012] },
    })
    const shown = await within(verification).findByRole('list', { name: 'Emoji to compare' })
    expect(within(shown).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['🐶Dog', '🔑Key'])
    within(verification).getByText(/Check that Element Android shows these/)
    within(verification).getByText('Or these numbers: 1234 5678 9012')
    await user.click(within(verification).getByRole('button', { name: 'They match' }))
    await within(verification).findByText('Waiting for Element Android to confirm…')
    expect(server.requests).toContainEqual({ type: 'answer_verification', account: 'mx', flow_id: 'flow1', answer: 'confirm' })

    const security = server.security.get('mx')!
    server.securityChanged('mx', {
      ...security,
      verified: true,
      verifications: security.verifications.map((v) => ({ ...v, phase: { type: 'done' } })),
    })
    await within(verification).findByText('Verified with Element Android.')
    within(page).getByText(/Verified by the account/)
  })

  it('answers another device asking to verify, which the nav counts', async () => {
    const user = await start('/matrix/mx/security')
    await screen.findByText('Element Android')
    server.verificationAsked('mx', 'theirs', 'PHONE')
    const verification = await screen.findByRole('region', { name: 'Verification' })
    within(verification).getByText('Element Android asks to verify this device.')
    const securityLink = screen.getByText('Security').closest('a')!
    await waitFor(() => expect(securityLink.textContent).toBe('Security1'))

    await user.click(within(verification).getByRole('button', { name: 'Accept' }))
    await within(verification).findByText(/^Starting to compare with Element Android…/)
    await waitFor(() => expect(securityLink.textContent).toBe('Security'))
    await user.click(within(verification).getByRole('button', { name: 'Cancel' }))
    await within(verification).findByText('Cancelled: The user cancelled the verification.')
  })

  it('loads again when the client says it changed', async () => {
    await start('/matrix/mx/security')
    await screen.findByText('Element Android')
    const security = server.security.get('mx')!
    server.securityChanged('mx', {
      ...security,
      devices: [...security.devices, { ...security.devices[1]!, device_id: 'LAPTOP', name: 'Element Desktop' }],
    })
    await screen.findByText('Element Desktop')
  })
})
