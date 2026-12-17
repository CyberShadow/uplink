import { signal } from '@preact/signals'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DEFAULT_SOUND from '../assets/notification.wav'
import { Client } from '../stores/client'
import { FakeServer } from '../test/server'
import { App } from './App'
import { today } from './Calendar'

let server: FakeServer
let client: Client

// The tests run in New York (vite.config.ts), where November is UTC−5.
beforeEach(() => {
  server = new FakeServer()
  server.addM365Account('work', [])
  server.addEvent('work', 'Standup', '2026-11-10T15:00:00Z', '2026-11-10T15:15:00Z', { recurring: true })
  server.addEvent('work', 'Review', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', { location: 'Room 4' })
  server.addEvent('work', 'Lunch', '2026-11-10T17:00:00Z', '2026-11-10T18:00:00Z')
  server.addEvent('work', 'Offsite', '2026-11-12T00:00:00Z', '2026-11-13T00:00:00Z', { all_day: true })
  server.addEvent('work', 'Late call', '2026-11-16T03:00:00Z', '2026-11-16T04:00:00Z')
  client = new Client(server)
  server.attach(client)
})

afterEach(() => {
  vi.useRealTimers()
})

async function start(path: string) {
  history.replaceState(null, '', path)
  render(<App client={client} status={signal('open')} />)
  client.reset()
  await screen.findByRole('region', { name: 'Calendar' })
  return userEvent.setup()
}

const day = (name: string) => screen.getByRole('region', { name })
const timed = (name: string) => within(within(day(name)).getByRole('list', { name: 'Timed' })).queryAllByRole('listitem')
const allDay = (name: string) =>
  within(within(day(name)).getByRole('list', { name: 'All day' }))
    .queryAllByRole('listitem')
    .map((e) => e.textContent)

describe('calendar', () => {
  it('shows the week from Monday, at local times', async () => {
    await start('/calendar/week/2026-11-11')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Week of 2026-11-09')
    await waitFor(() => expect(timed('Tuesday 2026-11-10')).toHaveLength(3))
    const [review, standup, lunch] = timed('Tuesday 2026-11-10')
    expect(standup.textContent).toBe('10:00 Standup ↻')
    expect(review.textContent).toBe('10:00 Review · Room 4')
    expect(lunch.textContent).toBe('12:00 Lunch')
    // Standup and Review overlap, so are side by side; Lunch has the day
    // to itself.
    expect([standup.style.left, standup.style.width]).toEqual(['50%', '50%'])
    expect([review.style.left, review.style.width]).toEqual(['0%', '50%'])
    expect(lunch.style.width).toBe('100%')
    expect(lunch.style.top).toBe(`${12 * 48}px`)
    // An all-day event is on its date, though that starts earlier in UTC.
    expect(allDay('Thursday 2026-11-12')).toEqual(['Offsite'])
    expect(allDay('Wednesday 2026-11-11')).toEqual([])
    expect(allDay('Friday 2026-11-13')).toEqual([])
    // 03:00 UTC on Monday is Sunday evening here.
    expect(timed('Sunday 2026-11-15').map((e) => e.textContent)).toEqual(['22:00 Late call'])
  })

  it('puts a quarter hour beside the event as it ends, being drawn taller than it is', async () => {
    server.addEvent('work', 'Catch-up', '2026-11-17T13:45:00Z', '2026-11-17T14:00:00Z')
    server.addEvent('work', 'Call', '2026-11-17T14:00:00Z', '2026-11-17T15:00:00Z')
    server.addEvent('work', 'Wrap-up', '2026-11-17T15:00:00Z', '2026-11-17T15:30:00Z')
    await start('/calendar/week/2026-11-17')
    await waitFor(() => expect(timed('Tuesday 2026-11-17')).toHaveLength(3))
    expect(timed('Tuesday 2026-11-17').map((e) => [e.textContent, e.style.left, e.style.width])).toEqual([
      ['08:45 Catch-up', '0%', '50%'],
      ['09:00 Call', '50%', '50%'],
      // An hour long, Call ends as Wrap-up starts: one above the other.
      ['10:00 Wrap-up', '0%', '100%'],
    ])
  })

  it('moves by week with j and k, to today with t, and between views with a and w', async () => {
    const user = await start('/calendar/week/2026-11-11')
    await user.keyboard('j')
    expect(location.pathname).toBe('/calendar/week/2026-11-16')
    await screen.findByRole('heading', { name: 'Week of 2026-11-16' })
    expect(timed('Monday 2026-11-16')).toEqual([])
    await user.keyboard('kk')
    expect(location.pathname).toBe('/calendar/week/2026-11-02')
    await user.keyboard('a')
    expect(location.pathname).toBe('/calendar/agenda/2026-11-02')
    await screen.findByRole('heading', { name: 'From 2026-11-02' })
    await waitFor(() => expect(screen.getByRole('region', { name: 'Tuesday 2026-11-10' })).toBeTruthy())
    await user.keyboard('j')
    expect(location.pathname).toBe('/calendar/agenda/2026-11-16')
    await user.keyboard('w')
    expect(location.pathname).toBe('/calendar/week/2026-11-16')
    await user.keyboard('t')
    expect(location.pathname).toBe(`/calendar/week/${today()}`)
  })

  it('lists the days with events in the agenda', async () => {
    await start('/calendar/agenda/2026-11-10')
    const tuesday = await screen.findByRole('region', { name: 'Tuesday 2026-11-10' })
    expect(within(tuesday).getAllByRole('listitem').map((e) => e.textContent)).toEqual([
      '10:00–10:15Standup ↻',
      '10:00–11:00Review · Room 4',
      '12:00–13:00Lunch',
    ])
    expect(
      within(day('Thursday 2026-11-12'))
        .getAllByRole('listitem')
        .map((e) => e.textContent),
    ).toEqual(['All dayOffsite'])
    expect(screen.queryByRole('region', { name: 'Wednesday 2026-11-11' })).toBeNull()
  })

  it('shows what changed when a sync says the calendar did', async () => {
    await start('/calendar/week/2026-11-11')
    await waitFor(() => expect(timed('Wednesday 2026-11-11')).toEqual([]))
    server.addEvent('work', 'Planning', '2026-11-11T19:00:00Z', '2026-11-11T20:00:00Z', { exception: true })
    server.calendarSynced('work')
    await waitFor(() => expect(timed('Wednesday 2026-11-11').map((e) => e.textContent)).toEqual(['14:00 Planning ↻*']))
  })

  it('is a link in the nav, and g c away', async () => {
    const user = await start('/calendar')
    expect(location.pathname).toBe('/calendar')
    await screen.findByRole('heading', { name: /^Week of / })
    await user.click(screen.getByRole('link', { name: 'To-dos' }))
    await screen.findByRole('region', { name: 'To-dos' })
    await user.keyboard('gc')
    expect(location.pathname).toBe(`/calendar/week/${today()}`)
    expect(screen.getByRole('link', { name: 'Calendar' }).getAttribute('aria-current')).toBe('page')
  })

  it('heads the days alike, ticks the hours, and marks the time today', async () => {
    // Tuesday 11:30 here.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T16:30:00Z'))
    await start('/calendar/week/2026-11-11')
    const week = await screen.findByRole('region', { name: 'Calendar' })
    const heads = await within(week).findAllByRole('heading', { level: 2 })
    expect(heads.map((h) => h.textContent)).toEqual(['Mon 9', 'Tue 10', 'Wed 11', 'Thu 12', 'Fri 13', 'Sat 14', 'Sun 15'])
    expect(heads[1].getAttribute('aria-current')).toBe('date')
    expect(heads[1].title).toBe('Tuesday 2026-11-10')
    expect(screen.getByText('08:00')).toBeTruthy()
    const now = within(day('Tuesday 2026-11-10')).getByTitle('Now, 11:30')
    expect(now.style.top).toBe(`${11.5 * 48}px`)
    expect(within(day('Monday 2026-11-09')).queryByTitle(/^Now/)).toBeNull()
  })

  it('shows what an event is, opened, and closes it with Esc', async () => {
    const planning = server.addEvent(
      'work',
      'Planning',
      '2026-11-11T19:00:00Z',
      '2026-11-11T20:00:00Z',
      { response: 'notResponded', show_as: 'tentative', location: 'Room 4', join_url: 'https://meet.example.org/123' },
      {
        organizer: { name: 'Bob', address: 'bob@example.com' },
        attendees: [
          { person: { name: 'Alice', address: 'alice@example.com' }, kind: 'required', response: 'none' },
          { person: { name: 'Room 4', address: 'room4@example.com' }, kind: 'resource', response: 'accepted' },
        ],
        body_text: 'Notes: https://example.org/notes',
        web_link: 'https://outlook.example.org/item',
      },
    )
    const user = await start('/calendar/week/2026-11-11')
    await waitFor(() => expect(timed('Wednesday 2026-11-11')).toHaveLength(1))
    await user.click(screen.getByRole('link', { name: /Planning/ }))
    expect(location.pathname).toBe(`/calendar/week/2026-11-11/${planning.id}`)
    const pane = await screen.findByRole('complementary', { name: 'Event' })
    await within(pane).findByRole('heading', { name: 'Planning' })
    expect(within(pane).getByText('Wednesday 2026-11-11, 14:00–15:00')).toBeTruthy()
    expect(within(pane).getByRole('link', { name: 'Join online meeting' }).getAttribute('href')).toBe(
      'https://meet.example.org/123',
    )
    expect(within(pane).getByRole('link', { name: 'https://example.org/notes' })).toBeTruthy()
    expect(within(pane).getByRole('link', { name: 'Open in Outlook' })).toBeTruthy()
    const facts = [...pane.querySelectorAll('dt, dd')].map((e) => e.textContent)
    expect(facts).toEqual(['Where', 'Room 4', 'Organizer', 'Bob', 'Shown as', 'Tentative'])
    expect(within(pane).getByRole('group', { name: 'Your answer' })).toBeTruthy()
    expect(
      within(within(pane).getByRole('region', { name: 'Attendees' }))
        .getAllByRole('listitem')
        .map((e) => e.textContent),
    ).toEqual(['Alice', 'Room 4 (resource) · accepted'])
    expect(within(pane).getByText(/"subject": "Planning"/)).toBeTruthy()
    // As the week does, it shows as it changes.
    server.calendar[server.calendar.length - 1].subject = 'Planning, moved'
    server.calendarSynced('work')
    await within(pane).findByRole('heading', { name: 'Planning, moved' })
    await user.keyboard('{Escape}')
    expect(location.pathname).toBe('/calendar/week/2026-11-11')
    expect(screen.queryByRole('complementary', { name: 'Event' })).toBeNull()
  })

  it('shows an event cancelled as such, none declined, and one gone as gone', async () => {
    server.addEvent('work', 'Canceled: Retro', '2026-11-11T19:00:00Z', '2026-11-11T20:00:00Z', {
      cancelled: true,
      response: 'accepted',
    })
    server.addEvent('work', 'Offsite prep', '2026-11-11T21:00:00Z', '2026-11-11T22:00:00Z', { response: 'declined' })
    await start('/calendar/week/2026-11-11')
    const retro = await waitFor(() => within(day('Wednesday 2026-11-11')).getByRole('link'))
    expect(retro.title).toBe('Canceled: Retro\nCancelled · Accepted · shown as Busy')

    history.replaceState(null, '', '/calendar/agenda/2026-11-11/99')
    dispatchEvent(new PopStateEvent('popstate'))
    await screen.findByText('This event is no longer on the calendar.')
  })

  it('opens an event found from home or search in the agenda', async () => {
    await start('/calendar/agenda/2026-11-10/2')
    const pane = await screen.findByRole('complementary', { name: 'Event' })
    await within(pane).findByRole('heading', { name: 'Review' })
    expect(within(pane).getByText('Tuesday 2026-11-10, 10:00–11:00')).toBeTruthy()
    const review = within(day('Tuesday 2026-11-10')).getByRole('link', { name: /Review/ })
    expect(review.getAttribute('href')).toBe('/calendar/agenda/2026-11-10/2')
  })

  it('ticks the hours in the time zones configured too, left of the browser\'s', async () => {
    await start('/calendar/week/2026-11-11')
    const week = await screen.findByRole('region', { name: 'Calendar' })
    await waitFor(() => expect(within(week).getByText('08:00')).toBeTruthy())
    server.configureTimeZones([
      { label: 'Office', zone: 'Europe/Berlin' },
      { label: 'India', zone: 'Asia/Kolkata' },
    ])
    // Monday 08:00 here (UTC−5) is 14:00 in Berlin and 18:30 in India.
    await waitFor(() => expect(within(week).getByText('Office')).toBeTruthy())
    const columns = [...week.querySelectorAll('[aria-hidden] ol')].map((ol) => [...ol.children].map((li) => li.textContent))
    expect(columns.map((ticks) => ticks[7])).toEqual(['14', '18:30', '08'])
    expect([...week.querySelectorAll('[class*=corner] span')].map((e) => e.textContent)).toEqual(['Office', 'India', 'GMT-5'])
  })

  it('shows a day, moving by day, and switches to it with d', async () => {
    const user = await start('/calendar/week/2026-11-11')
    await user.keyboard('d')
    expect(location.pathname).toBe('/calendar/day/2026-11-11')
    await screen.findByRole('heading', { name: 'Wednesday 2026-11-11', level: 1 })
    await user.keyboard('k')
    expect(location.pathname).toBe('/calendar/day/2026-11-10')
    await waitFor(() => expect(timed('Tuesday 2026-11-10')).toHaveLength(3))
    expect(screen.queryByRole('region', { name: 'Monday 2026-11-09' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Day' }).getAttribute('aria-current')).toBe('page')
  })

  it('opens the next and previous events with n and p, and joins a meeting with J', async () => {
    // Tuesday 10:05 here: Standup and Review are on, Lunch is to come.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T15:05:00Z'))
    server.calendar[1].join_url = 'https://meet.example.org/review'
    const opened = vi.spyOn(window, 'open').mockReturnValue(null)
    const user = await start('/calendar/week/2026-11-11')
    await waitFor(() => expect(timed('Tuesday 2026-11-10')).toHaveLength(3))
    // None open: the meeting on.
    await user.keyboard('{Shift>}j{/Shift}')
    expect(opened).toHaveBeenLastCalledWith('https://meet.example.org/review', '_blank', 'noopener,noreferrer')
    await user.keyboard('n')
    expect(location.pathname).toBe('/calendar/week/2026-11-11/1')
    await user.keyboard('nn')
    expect(location.pathname).toBe('/calendar/week/2026-11-11/3')
    await screen.findByRole('heading', { name: 'Lunch' })
    await user.keyboard('p')
    expect(location.pathname).toBe('/calendar/week/2026-11-11/2')
    await user.keyboard('{Escape}p')
    // None open: the last begun.
    expect(location.pathname).toBe('/calendar/week/2026-11-11/2')
    opened.mockRestore()
  })

  it('reminds of events as their reminders fall due, each once', async () => {
    const shown: Array<{ title: string; options: NotificationOptions; onclick: (() => void) | null }> = []
    class FakeNotification {
      static permission = 'granted'
      onclick: (() => void) | null = null
      constructor(
        readonly title: string,
        readonly options: NotificationOptions,
      ) {
        shown.push(this)
      }
      close() {}
    }
    const played: string[] = []
    const defaultPath = new URL(DEFAULT_SOUND, document.baseURI).pathname
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
      played.push(new URL(this.src).pathname)
    })
    vi.stubGlobal('Notification', FakeNotification)
    // Tuesday 09:52 here: Standup's reminder (15 min) is due, Lunch's
    // (5 min) is not, Review has none.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T14:52:00Z'))
    try {
      server.calendar[0].reminder = 15
      server.calendar[2].reminder = 5
      server.addEvent('work', 'Declined', '2026-11-10T15:00:00Z', '2026-11-10T15:30:00Z', { reminder: 15, response: 'declined' })
      server.addEvent('work', 'Cancelled', '2026-11-10T15:00:00Z', '2026-11-10T15:30:00Z', { reminder: 15, cancelled: true })
      server.addEvent('work', 'Begun', '2026-11-10T14:30:00Z', '2026-11-10T15:30:00Z', { reminder: 15 })
      // Wherever the calendar is.
      await start('/calendar/agenda/2026-12-01')
      await waitFor(() => expect(shown).toHaveLength(1))
      expect(shown[0].title).toBe('Standup')
      expect(shown[0].options).toEqual({
        body: '10:00–10:15 · in 8 min',
        tag: 'event-1',
        icon: '/logo-192.png',
        requireInteraction: true,
        silent: true,
      })
      expect(played).toEqual([defaultPath])
      // Not again, as the calendar changes.
      server.calendarSynced('work')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(shown).toHaveLength(1)
      expect(played).toEqual([defaultPath])
      shown[0].onclick!()
      expect(location.pathname).toBe('/calendar/week/2026-11-10/1')
    } finally {
      play.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('shows a timed event of a day or more in the all-day row, and one overnight on both days', async () => {
    server.addEvent('work', 'Conference', '2026-11-11T14:00:00Z', '2026-11-13T22:00:00Z')
    server.addEvent('work', 'Night shift', '2026-11-14T03:00:00Z', '2026-11-14T07:00:00Z')
    await start('/calendar/week/2026-11-11')
    await waitFor(() => expect(allDay('Wednesday 2026-11-11')).toEqual(['09:00 → Conference']))
    expect(allDay('Thursday 2026-11-12')).toEqual(['→ Conference', 'Offsite'])
    expect(allDay('Friday 2026-11-13')).toEqual(['→ 17:00 Conference'])
    expect(timed('Wednesday 2026-11-11')).toEqual([])
    // 22:00 to 02:00 here.
    expect(timed('Friday 2026-11-13').map((e) => e.textContent)).toEqual(['22:00 Night shift'])
    expect(timed('Saturday 2026-11-14').map((e) => e.textContent)).toEqual(['until 02:00 Night shift'])
  })

  it('tells calendars apart when there are several', async () => {
    const user = await start('/calendar/week/2026-11-11')
    await waitFor(() => expect(timed('Tuesday 2026-11-10')).toHaveLength(3))
    // One: nothing to tell apart.
    expect(screen.queryByRole('list', { name: 'Calendars' })).toBeNull()
    expect(within(day('Tuesday 2026-11-10')).getByRole('link', { name: /Lunch/ }).style.getPropertyValue('--calendar')).toBe('')
    cleanup()
    server.addM365Account('board', [])
    server.addEvent('board', 'Board meeting', '2026-11-11T19:00:00Z', '2026-11-11T20:00:00Z')
    await start('/calendar/week/2026-11-11')
    const legend = await screen.findByRole('list', { name: 'Calendars' })
    expect(within(legend).getAllByRole('listitem').map((e) => e.textContent)).toEqual([
      'work@example.com',
      'board@example.com',
    ])
    const board = await within(day('Wednesday 2026-11-11')).findByRole('link', { name: /Board meeting/ })
    expect(board.style.getPropertyValue('--calendar')).toBe('#e8710a')
    expect(board.title).toBe('Board meeting\nYou organize it · shown as Busy\nboard@example.com')
    await user.click(board)
    const pane = await screen.findByRole('complementary', { name: 'Event' })
    await within(pane).findByText('board@example.com')
  })

  it('answers a meeting request, at once and undoably, through the outbox', async () => {
    const planning = server.addEvent('work', 'Planning', '2026-11-11T15:00:00Z', '2026-11-11T16:00:00Z', {
      response: 'notResponded',
    })
    const user = await start(`/calendar/week/2026-11-11/${planning.id}`)
    const pane = await screen.findByRole('complementary', { name: 'Event' })
    const answer = await within(pane).findByRole('group', { name: 'Your answer' })
    const pressed = () =>
      within(answer)
        .getAllByRole('button')
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.textContent)
    expect(pressed()).toEqual([])
    // Not one's own, to change.
    expect(within(pane).queryByRole('group', { name: 'Change' })).toBeNull()
    await user.click(within(answer).getByRole('button', { name: 'Tentative' }))
    await waitFor(() => expect(pressed()).toEqual(['Tentative']))
    expect(within(screen.getByRole('status')).getByText("Tentatively accepted 'Planning'")).toBeTruthy()
    expect(server.responses.map((r) => r.response)).toEqual(['tentativelyAccepted'])
    await user.click(within(answer).getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(pressed()).toEqual(['Accept']))
    expect(server.responses.map((r) => r.response)).toEqual(['accepted'])

    // In the outbox until given, with its Undo.
    await user.click(screen.getByRole('link', { name: /History/ }))
    const outbox = await screen.findByRole('list', { name: 'Outbox of work: calendar' })
    expect(within(outbox).getByText("Accepted 'Planning'")).toBeTruthy()
    await user.click(within(outbox).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(within(outbox).getByText("Tentatively accepted 'Planning'")).toBeTruthy())
    expect(planning.response).toBe('tentativelyAccepted')
  })

  it('offers no answer to a meeting of ones own', async () => {
    const mine = server.addEvent('work', 'Mine', '2026-11-11T15:00:00Z', '2026-11-11T16:00:00Z')
    await start(`/calendar/week/2026-11-11/${mine.id}`)
    const pane = await screen.findByRole('complementary', { name: 'Event' })
    await within(pane).findByText('You organize it')
    expect(within(pane).queryByRole('group', { name: 'Your answer' })).toBeNull()
  })

  it('creates an event with c, with attendees and a recurrence, undoably through the outbox', async () => {
    const user = await start('/calendar/week/2026-11-11')
    await user.keyboard('c')
    expect(location.pathname).toBe('/calendar/week/2026-11-11/new')
    const form = await screen.findByRole('form', { name: 'New event' })
    // Writing starts at the subject.
    await waitFor(() => expect(document.activeElement).toBe(within(form).getByRole('textbox', { name: 'Subject' })))
    await user.keyboard('Planning')
    await user.type(within(form).getByRole('textbox', { name: 'Required' }), 'Ann <ann@example.com>')
    // The end moves with the start, as long after it as it was.
    fireEvent.input(within(form).getByLabelText('From'), { target: { value: '2026-11-11T14:00' } })
    expect((within(form).getByLabelText('To') as HTMLInputElement).value).toBe('2026-11-11T14:30')
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Repeat' }), 'weekly')
    // On the day it starts, and on Fridays too.
    expect((within(form).getByRole('checkbox', { name: 'we' }) as HTMLInputElement).checked).toBe(true)
    await user.click(within(form).getByRole('checkbox', { name: 'fr' }))
    await user.click(within(form).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(location.pathname).toBe('/calendar/week/2026-11-11'))
    expect(server.eventRequests).toEqual([
      {
        type: 'create_event',
        account: 'work',
        time_zone: 'America/New_York',
        fields: expect.objectContaining({
          subject: 'Planning',
          required: 'Ann <ann@example.com>',
          start: Date.parse('2026-11-11T19:00:00Z'),
          end: Date.parse('2026-11-11T19:30:00Z'),
          all_day: false,
          reminder: 15,
          recurrence: { pattern: { type: 'weekly', days: ['wednesday', 'friday'] }, interval: 1, until: { type: 'never' } },
        }),
      },
    ])
    await waitFor(() => expect(timed('Wednesday 2026-11-11').map((e) => e.textContent)).toEqual(['14:00 Planning ↻']))

    // In the outbox until given, with its Undo.
    await user.click(screen.getByRole('link', { name: /History/ }))
    const outbox = await screen.findByRole('list', { name: 'Outbox of work: calendar' })
    expect(within(outbox).getByText("Created 'Planning'")).toBeTruthy()
    await user.click(within(outbox).getByRole('button', { name: 'Undo' }))
    await screen.findByText('The outbox is empty: everything you did is at the providers.')
    expect(server.calendar.map((e) => e.subject)).not.toContain('Planning')
  })

  it('edits the event open with e, sending only what was edited, and saves with Ctrl+Enter', async () => {
    const lunch = server.calendar.find((e) => e.subject === 'Lunch')!
    const user = await start(`/calendar/week/2026-11-11/${lunch.id}`)
    await screen.findByRole('group', { name: 'Change' })
    await user.keyboard('e')
    expect(location.pathname).toBe(`/calendar/week/2026-11-11/${lunch.id}/edit`)
    const form = await screen.findByRole('form', { name: 'Edit event' })
    const subject = within(form).getByRole('textbox', { name: 'Subject' }) as HTMLInputElement
    expect(subject.value).toBe('Lunch')
    // No recurrence to give an event that is not a series.
    expect(within(form).queryByRole('combobox', { name: 'Repeat' })).toBeNull()
    await user.clear(subject)
    await user.type(subject, 'Long lunch')
    await user.keyboard('{Control>}{Enter}{/Control}')
    // Back, to the event, on its day.
    await waitFor(() => expect(location.pathname).toBe(`/calendar/week/2026-11-10/${lunch.id}`))
    expect(server.eventRequests).toEqual([
      expect.objectContaining({ type: 'update_event', event: lunch.id, series: false, edited: ['subject'] }),
    ])
    const pane = await screen.findByRole('complementary', { name: 'Event' })
    await within(pane).findByRole('heading', { name: 'Long lunch' })
  })

  it('keeps the original description when editing only the subject of an event with legacy HTML', async () => {
    const startTime = '2026-11-10T17:00:00Z'
    const endTime = '2026-11-10T18:00:00Z'
    const legacy = '<h1>Agenda</h1><hr><ul><li><p><code>status</code></p></li></ul>'
    const event = server.addEvent('work', 'Planning', startTime, endTime, {}, {
      editable: {
        subject: 'Planning', body: legacy, location: '', start: Date.parse(startTime), end: Date.parse(endTime),
        all_day: false, required: '', optional: '', online_meeting: false, reminder: null, show_as: 'busy', recurrence: null,
      },
    })
    const user = await start(`/calendar/week/2026-11-11/${event.id}`)
    await screen.findByRole('group', { name: 'Change' })
    await user.keyboard('e')
    const form = within(await screen.findByRole('form', { name: 'Edit event' }))
    const description = form.getByLabelText('Description')
    expect(description.textContent).toBe('Agendastatus')
    expect(description.querySelector('h1, hr, code')).toBeNull()
    const body = description.querySelector<HTMLElement>('.ProseMirror')!
    expect(body.lastElementChild?.tagName).toBe('UL')
    act(() => body.focus())
    expect(body.lastElementChild?.tagName).toBe('P')

    const subject = form.getByRole('textbox', { name: 'Subject' })
    await user.clear(subject)
    await user.type(subject, 'Weekly planning')
    await user.click(form.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(server.eventRequests).toEqual([
      expect.objectContaining({
        type: 'update_event', event: event.id, edited: ['subject'],
        fields: expect.objectContaining({ subject: 'Weekly planning', body: legacy }),
      }),
    ]))
  })

  it('deletes the event open with #, undoably, and cancels a meeting of a series as a whole, once asked', async () => {
    const lunch = server.calendar.find((e) => e.subject === 'Lunch')!
    const user = await start(`/calendar/week/2026-11-11/${lunch.id}`)
    await screen.findByRole('group', { name: 'Change' })
    await user.keyboard('#')
    await waitFor(() => expect(location.pathname).toBe('/calendar/week/2026-11-11'))
    await waitFor(() => expect(timed('Tuesday 2026-11-10').map((e) => e.textContent)).not.toContain('12:00 Lunch'))
    await user.keyboard('z')
    await waitFor(() => expect(timed('Tuesday 2026-11-10').map((e) => e.textContent)).toContain('12:00 Lunch'))

    const weekly = server.addEvent(
      'work',
      'Weekly',
      '2026-11-12T15:00:00Z',
      '2026-11-12T16:00:00Z',
      { recurring: true },
      {
        attendees: [{ person: { name: 'Ann', address: 'ann@example.com' }, kind: 'required', response: 'accepted' }],
        series: { ...server.calendar[0], body: '', required: 'ann@example.com', optional: '', online_meeting: false, recurrence: null } as never,
      },
    )
    server.calendarSynced('work')
    await user.click(await screen.findByRole('link', { name: /Weekly/ }))
    const change = await screen.findByRole('group', { name: 'Change' })
    expect(within(change).getAllByRole('link').map((l) => l.textContent)).toEqual(['Edit occurrence', 'Edit series'])
    expect(within(change).getByRole('link', { name: 'Edit series' }).getAttribute('href')).toBe(
      `/calendar/week/2026-11-11/${weekly.id}/edit/series`,
    )
    // Asked first, as its attendees, once told, are not untold.
    await user.click(within(change).getByRole('button', { name: 'Cancel series' }))
    const ask = screen.getByRole('alertdialog', { name: 'Cancel series' })
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Cancel series' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(server.eventRequests.at(-1)).toEqual({ type: 'delete_event', event: lunch.id, series: false })
    await user.click(within(change).getByRole('button', { name: 'Cancel series' }))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(server.eventRequests.at(-1)).toEqual({ type: 'delete_event', event: weekly.id, series: true }))
  })
})
