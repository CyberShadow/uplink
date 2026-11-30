import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effect } from '@preact/signals'
import { FakeServer, ME } from '../test/server'
import { Client } from './client'
import { isLocal, TIMELINE_PAGE } from './matrix'
import { sendSummary, text } from '../matrix'

let server: FakeServer
let client: Client

beforeEach(() => {
  server = new FakeServer()
  server.addMatrixAccount()
  client = new Client(server)
  server.attach(client)
})

const bodies = (room: number) => client.matrix.timeline(room).events.value?.map((e) => e.body)

describe('MatrixStore', () => {
  it('keeps attachments in the room and its thread drafts independently', async () => {
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'root' })
    const main = { room: room.id, thread: null }
    const thread = { room: room.id, thread: root.id }
    const drafts = client.matrix.drafts
    const names = (at: typeof main | typeof thread) => drafts.draft(at)?.attachments.map((file) => file.name)
    client.reset()
    await vi.waitFor(() => expect(names(main)).toEqual([]))

    await drafts.attach(thread, [new File(['thread'], 'thread.txt')])
    await vi.waitFor(() => expect([names(main), names(thread)]).toEqual([[], ['thread.txt']]))
    await drafts.attach(main, [new File(['main'], 'main.txt')])
    await vi.waitFor(() => expect([names(main), names(thread)]).toEqual([['main.txt'], ['thread.txt']]))
    client.reset()
    await vi.waitFor(() => expect([names(main), names(thread)]).toEqual([['main.txt'], ['thread.txt']]))

    const attachment = drafts.draft(thread)!.attachments[0].id
    await drafts.detach(thread, attachment)
    expect(server.requests).toContainEqual({ type: 'detach_from_room_draft', at: thread, attachment })
    await vi.waitFor(() => expect(server.roomDraft(thread).attachments).toEqual([]))
    client.reset()
    await vi.waitFor(() => expect([names(main), names(thread)]).toEqual([['main.txt'], []]))
  })

  it('lists rooms with their unread counts, as they change', async () => {
    const room = server.addRoom('Lounge')
    client.reset()
    await vi.waitFor(() => expect(client.matrix.rooms.value?.map((r) => r.name)).toEqual(['Lounge']))
    server.receive(room.id, { body: 'hello' })
    await vi.waitFor(() => expect(client.matrix.rooms.value?.[0].unread).toBe(1))
  })

  it('loads the latest events, then those synced later, then earlier ones', async () => {
    const room = server.addRoom('Lounge')
    for (let i = 0; i < TIMELINE_PAGE + 5; i++) server.receive(room.id, { body: `m${i}` })
    const timeline = client.matrix.timeline(room.id)
    await vi.waitFor(() => expect(bodies(room.id)).toHaveLength(TIMELINE_PAGE))
    expect(bodies(room.id)![0]).toBe('m5')
    expect(timeline.moreBefore.value).toBe(true)

    server.receive(room.id, { body: 'later' })
    await vi.waitFor(() => expect(bodies(room.id)!.at(-1)).toBe('later'))

    await timeline.loadEarlier()
    expect(bodies(room.id)![0]).toBe('m0')
    expect(bodies(room.id)).toHaveLength(TIMELINE_PAGE + 6)
    expect(timeline.moreBefore.value).toBe(false)
  })

  it('joins an earlier page in flight and continues loading to the requested position', async () => {
    const room = server.addRoom('Lounge')
    const oldest = server.receive(room.id, { body: 'oldest' })
    for (let i = 0; i < TIMELINE_PAGE * 2; i++) server.receive(room.id, { body: `m${i}` })
    const timeline = client.matrix.timeline(room.id)
    await vi.waitFor(() => expect(bodies(room.id)).toHaveLength(TIMELINE_PAGE))

    const request = server.request.bind(server)
    const { promise, resolve } = Promise.withResolvers<void>()
    const latestPageStart = timeline.events.value![0].id
    const pages: number[] = []
    server.request = async (body) => {
      if (body.type === 'list_timeline' && body.page.type === 'before') {
        pages.push(body.page.event)
        await promise
      }
      return request(body)
    }

    const earlier = timeline.loadEarlier()
    const joined = timeline.loadEarlier().then(() => bodies(room.id)?.[0])
    const until = timeline.loadUntil(oldest.pos).then(() => bodies(room.id)?.[0])
    resolve()

    const [, afterJoined, afterUntil] = await Promise.all([earlier, joined, until])
    expect({ afterJoined, afterUntil }).toEqual({ afterJoined: 'm0', afterUntil: 'oldest' })
    expect(pages).toEqual([latestPageStart, timeline.events.value![1].id])
  })

  it('loads again the events whose edits, reactions or redaction changed', async () => {
    const room = server.addRoom('Lounge')
    const first = server.receive(room.id, { body: 'first' })
    server.receive(room.id, { body: 'second' })
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['first', 'second']))
    server.change(room.id, first, { redacted: true, body: null })
    await vi.waitFor(() => expect(bodies(room.id)).toEqual([null, 'second']))
    expect(server.requests.at(-1)).toEqual({ type: 'list_room_events', room: room.id, events: [first.id] })
  })

  it('gives a thread the messages that turn out to be of it, and loads it again as it changes', async () => {
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'root' })
    // Listed in the main timeline while its root was not stored.
    const early = server.receive(room.id, { body: 'early' })
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['root', 'early']))
    server.change(room.id, early, { thread_root: root.id })
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['root']))

    const thread = client.matrix.thread(room.id, root.id)
    await vi.waitFor(() => expect(thread.state.value?.replies.map((e) => e.body)).toEqual(['early']))
    server.receiveInThread(room.id, root, { body: 'later' })
    await vi.waitFor(() => expect(thread.state.value?.replies.map((e) => e.body)).toEqual(['early', 'later']))
    await vi.waitFor(() => expect(client.matrix.timeline(room.id).events.value?.[0].thread?.replies).toBe(2))
    expect(bodies(room.id)).toEqual(['root'])
  })

  it('loads every page synced while it was away', async () => {
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'first' })
    const timeline = client.matrix.timeline(room.id)
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['first']))
    // Many at once, as after a reconnection.
    server.meanwhile = () => {
      for (let i = 0; i < TIMELINE_PAGE * 2; i++) server.receive(room.id, { body: `m${i}` })
    }
    timeline.added()
    await vi.waitFor(() => expect(bodies(room.id)).toHaveLength(TIMELINE_PAGE * 2 + 1))
  })

  it('reloads the timelines on show afresh after a reset', async () => {
    const room = server.addRoom('Lounge')
    server.receive(room.id, { body: 'first' })
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['first']))
    client.reset()
    expect(bodies(room.id)).toBeUndefined()
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['first']))
  })

  it('shows a message sent at once, then as the server sends it, cancellably until sent', async () => {
    const room = server.addRoom('Lounge')
    client.reset()
    const timeline = client.matrix.timeline(room.id)
    const sends = () => timeline.sends.value
    await vi.waitFor(() => expect(sends()).toEqual([]))
    // This tab's, then the server's: one, all along.
    const outgoing: [boolean, string][][] = []
    const watching = effect(() => {
      outgoing.push(timeline.outgoing.value.map((i) => [isLocal(i), sendSummary(i.content)]))
    })
    client.matrix.send(room.id, text('hi there'))
    expect(timeline.outgoing.value.map(isLocal)).toEqual([true])
    await vi.waitFor(() => expect(sends()?.map((i) => sendSummary(i.content))).toEqual(['hi there']))
    expect(timeline.local.value).toEqual([])
    watching()
    expect(outgoing).toEqual([[], [[true, 'hi there']], [[false, 'hi there']]])
    await client.matrix.cancelSend(sends()![0].id)
    await vi.waitFor(() => expect(sends()).toEqual([]))

    client.matrix.send(room.id, text('again'))
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    // Shown once as it is synced back: sent or being sent, never both or
    // neither.
    const shown: number[] = []
    const stop = effect(() => {
      shown.push((bodies(room.id)?.length ?? 0) + (sends()?.length ?? 0))
    })
    server.echo(server.matrixSends[0].id)
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['again']))
    stop()
    expect(sends()).toEqual([])
    expect(new Set(shown)).toEqual(new Set([1]))
    expect(client.matrix.timeline(room.id).events.value![0].sender).toBe(ME)
  })

  it('shows a send synced back though events loaded were loaded again meanwhile', async () => {
    const room = server.addRoom('Lounge')
    const root = server.receive(room.id, { body: 'root' })
    const timeline = client.matrix.timeline(room.id)
    const sends = () => timeline.sends.value
    await vi.waitFor(() => expect(sends()).toEqual([]))
    client.matrix.send(room.id, text('reply', { thread: root.event_id }))
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    // A reply synced back changes its thread's root, loaded again before
    // the load the send's reconciling asked for is answered, which
    // finds the events replaced.
    server.meanwhile = () => {
      timeline.events.value = timeline.events.value!.map((e) => ({ ...e }))
    }
    server.echo(server.matrixSends[0].id)
    await vi.waitFor(() => expect(bodies(room.id)).toEqual(['root', 'reply']))
    await vi.waitFor(() => expect(timeline.outgoing.value).toEqual([]))
  })
})
