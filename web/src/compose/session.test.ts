import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '../stores/client'
import { FakeServer } from '../test/server'
import { EMPTY } from './reply'
import type { ComposeSession } from '../stores/drafts'
import { SAVE_DELAY_MS } from './session'

let server: FakeServer
let client: Client
/** The draft last opened. */
let draft: string

beforeEach(async () => {
  vi.useFakeTimers()
  server = new FakeServer()
  server.addAccount('work')
  client = new Client(server)
  server.attach(client)
  client.reset()
  await vi.waitFor(() => expect(client.drafts.drafts.value).not.toBeNull())
})

afterEach(() => {
  vi.useRealTimers()
})

async function open(body = ''): Promise<ComposeSession> {
  draft = (await client.drafts.create('work', { ...EMPTY, body }, null))!
  await vi.waitFor(() => expect(client.drafts.drafts.value?.has(draft)).toBe(true))
  return client.drafts.session(draft)
}

const serverBody = () => server.drafts.get(draft)!.content.body
const edits = () => server.requests.filter((r) => r.type === 'edit_draft')

describe('ComposeSession', () => {
  it('saves typing once it pauses, as a splice', async () => {
    const session = await open('Hello')
    session.set('body', 'Hello w')
    session.set('body', 'Hello world')
    expect(session.state.value).toBe('unsaved')
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS)
    expect(edits()).toEqual([
      { type: 'edit_draft', draft, revision: 0, field: 'body', splice: { offset: 5, delete: '', insert: ' world' } },
    ])
    expect(serverBody()).toBe('Hello world')
    expect(session.state.value).toBe('saved')
  })

  it('shows edits from elsewhere', async () => {
    const session = await open('Hello')
    const rebased = vi.fn()
    session.onRebase = rebased
    server.editElsewhere(draft, 'body', { offset: 0, delete: '', insert: 'Oh, ' })
    expect(session.content.value.body).toBe('Oh, Hello')
    expect(rebased).toHaveBeenCalledWith('body', 'Hello', 'Oh, Hello')
    expect(session.state.value).toBe('saved')
  })

  it('rebases unsaved typing onto edits from elsewhere', async () => {
    const session = await open('Hello')
    session.set('body', 'Hello world')
    server.editElsewhere(draft, 'body', { offset: 0, delete: '', insert: 'Oh, ' })
    expect(session.content.value.body).toBe('Oh, Hello world')
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS)
    expect(serverBody()).toBe('Oh, Hello world')
    expect(session.state.value).toBe('saved')
  })

  it('resends an edit made stale on its way', async () => {
    const session = await open('Hello')
    session.set('subject', 'Hi')
    server.meanwhile = () =>
      server.editElsewhere(draft, 'body', { offset: 5, delete: '', insert: '!' })
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS)
    await vi.waitFor(() => expect(session.state.value).toBe('saved'))
    expect(edits().map((e) => e.type === 'edit_draft' && e.revision)).toEqual([0, 1])
    expect(server.drafts.get(draft)!.content).toMatchObject({ subject: 'Hi', body: 'Hello!' })
    expect(session.content.value).toMatchObject({ subject: 'Hi', body: 'Hello!' })
  })

  it('keeps typing that happens while an edit is in flight', async () => {
    const session = await open('')
    session.set('body', 'a')
    server.meanwhile = () => session.set('body', 'ab')
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS)
    await vi.waitFor(() => expect(serverBody()).toBe('ab'))
    expect(session.state.value).toBe('saved')
  })

  it('reports a failed flush to every waiter and retries the unsaved text', async () => {
    const session = await open('Hello')
    vi.spyOn(server, 'request').mockRejectedValueOnce(new Error('Could not save'))
    session.set('body', 'Hello again')
    expect(await Promise.all([session.flush(), session.flush()])).toEqual([false, false])
    expect(session.error.value).toBe('Could not save')
    expect(session.state.value).toBe('unsaved')
    expect(session.content.value.body).toBe('Hello again')
    expect(serverBody()).toBe('Hello')

    expect(await session.flush()).toBe(true)
    expect(serverBody()).toBe('Hello again')
    expect(session.state.value).toBe('saved')
  })

  it('keeps the discard notice if the superseded save subsequently fails', async () => {
    const session = await open('Hello')
    let failSave!: (error: Error) => void
    vi.spyOn(server, 'request').mockImplementationOnce(() =>
      new Promise((_resolve, reject) => { failSave = reject }),
    )
    session.set('body', 'Hello with unsaved edits')
    const waiters = [session.flush(), session.flush()]
    server.formatElsewhere(draft, 'plain', 'Remote body')
    expect(await Promise.all(waiters)).toEqual([false, false])
    expect(session.content.value.body).toBe('Remote body')
    expect(session.notice.value).toMatch(/discarded/)
    failSave(new Error('Connection lost'))
    await vi.waitFor(() => expect(session.state.value).toBe('saved'))
    expect(session.notice.value).toMatch(/discarded/)
    expect(session.error.value).toBeNull()
  })

  it('retains the body loss notice when a concurrent subject save fails', async () => {
    const session = await open('<p>Hello</p>')
    let failSubject!: (error: Error) => void
    const request = vi.spyOn(server, 'request').mockImplementationOnce(() =>
      new Promise((_resolve, reject) => { failSubject = reject }),
    )
    session.set('subject', 'Unsaved subject')
    session.set('body', '<p>Unsaved body</p>')
    const flush = session.flush()
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'edit_draft', field: 'subject' }))

    server.formatElsewhere(draft, 'plain', 'Hello\n')
    expect(await flush).toBe(false)
    expect(session.content.value).toMatchObject({ subject: 'Unsaved subject', body: 'Hello\n' })
    expect(session.notice.value).toMatch(/discarded/)

    failSubject(new Error('Connection lost'))
    await vi.waitFor(() => expect(session.error.value).toBe('Connection lost'))
    expect(session.notice.value).toMatch(/discarded/)
    expect(session.content.value).toMatchObject({ subject: 'Unsaved subject', body: 'Hello\n' })
  })

  it.each([false, true])('counts only current-format body edits on a second switch (new edit: %s)', async (newBody) => {
    const session = await open()
    server.formatElsewhere(draft, 'plain', 'Original plain body')
    let failBody!: (error: Error) => void
    const request = vi.spyOn(server, 'request').mockImplementationOnce(() =>
      new Promise((_resolve, reject) => { failBody = reject }),
    )
    session.set('body', 'Discard my body')
    const initial = session.flush()
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'edit_draft', field: 'body' }))
    server.formatElsewhere(draft, 'html', '<p>Remote HTML</p>')
    expect(await initial).toBe(false)
    expect(session.notice.value).toMatch(/discarded/)
    session.notice.value = null

    session.set('subject', 'Keep my subject')
    if (newBody) session.set('body', '<p>Discard this edit too</p>')
    const next = session.flush()
    server.formatElsewhere(draft, 'plain', 'Second remote body')
    expect(session.content.value.body).toBe('Second remote body')
    if (newBody) expect(session.notice.value).toMatch(/discarded/)
    else expect(session.notice.value).toBeNull()

    failBody(new Error('Obsolete body save failed'))
    expect(await next).toBe(!newBody)
    await vi.waitFor(() => expect(server.drafts.get(draft)?.content.subject).toBe('Keep my subject'))
    expect(session.error.value).toBeNull()
    expect(serverBody()).toBe('Second remote body')
  })

  it('flushes before sending', async () => {
    const session = await open('')
    session.set('to', 'bob@example.org')
    await session.flush()
    expect(server.drafts.get(draft)!.content.to).toBe('bob@example.org')
    await client.drafts.send(draft)
    await vi.waitFor(() => expect(session.state.value).toBe('gone'))
    await vi.waitFor(() => expect(client.drafts.outbox.value).toHaveLength(1))
  })
})
