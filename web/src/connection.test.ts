import { Server, type Client } from 'mock-socket'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKOFF_MS, Connection, ConnectionLost, HEARTBEAT_MS } from './connection'
import { LiveWindow } from './stores/window'
import {
  PROTOCOL_VERSION,
  type Item,
  type Listed,
  type ListScope,
  type LogEntry,
  type Unseen,
  type WindowChange,
  type WsClientMsg,
  type WsServerMsg,
} from './generated/protocol'

const URL = 'ws://uplink.test/ws'

/** The server side of one connection. */
class Peer {
  readonly received: WsClientMsg[] = []
  private waiters: (() => void)[] = []

  constructor(readonly socket: Client) {
    socket.on('message', (data) => {
      this.received.push(JSON.parse(data as string))
      this.waiters.splice(0).forEach((wake) => wake())
    })
  }

  send(msg: WsServerMsg) {
    this.socket.send(JSON.stringify(msg))
  }

  /** The next message from the client that `matches`. */
  async next<T extends WsClientMsg['type']>(type: T): Promise<Extract<WsClientMsg, { type: T }>> {
    for (let seen = 0; ; ) {
      const found = this.received.slice(seen).find((m) => m.type === type)
      if (found) {
        this.received.splice(this.received.indexOf(found), 1)
        return found as Extract<WsClientMsg, { type: T }>
      }
      seen = this.received.length
      await new Promise<void>((wake) => this.waiters.push(wake))
    }
  }
}

function entry(id: number): LogEntry {
  return {
    id,
    ts: 0,
    source: { type: 'user' },
    shown: false,
    description: `entry ${id}`,
    op_type: 'test',
    undoes: null,
    events: [],
  }
}

function todo(id: number): Listed<Item> {
  const item = {
    kind: 'todo' as const,
    todo: { id, title: `to-do ${id}`, notes: '', due: null, done_at: null, message: null, room_event: null, created_at: 0, updated_at: id },
  }
  return { key: `todo:${id}`, position: { at: id, kind: 'todo', id }, item }
}

function change(upserted: Listed<Item>[], more: boolean): WindowChange<Item> {
  return { upserted, removed: [], more, partial_rooms: [] }
}

function window(as_of: number, upserted: Listed<Item>[], more: boolean, scope: ListScope) {
  return { type: 'window' as const, as_of, change: change(upserted, more), scope }
}

let server: Server
let peers: Peer[]
let nextPeer: (peer: Peer) => void
let connected: Promise<Peer>
let connection: Connection | undefined
/** What the server answers over HTTP, as the client asks before
 * connecting again: a status, or none, not reached. Of each check, its
 * URL and method. */
let answers: number | 'unreachable'
let checks: [string, string | undefined][]

function expectConnection() {
  connected = new Promise((resolve) => (nextPeer = resolve))
}

beforeEach(() => {
  peers = []
  answers = 204
  checks = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    checks.push([url.href, init.method])
    if (answers === 'unreachable') throw new TypeError('NetworkError when attempting to fetch resource.')
    return new Response(null, { status: answers })
  })
  expectConnection()
  server = new Server(URL, { selectProtocol: (protocols) => protocols[0] })
  server.on('connection', (socket) => {
    const peer = new Peer(socket)
    peers.push(peer)
    nextPeer(peer)
  })
})

afterEach(() => {
  connection?.dispose()
  connection = undefined
  server.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function connect() {
  const handlers = { reset: vi.fn(), outdated: vi.fn(), signedOut: vi.fn(), entry: vi.fn(), notice: vi.fn(), badges: vi.fn() }
  connection = new Connection(URL, handlers)
  return { connection, handlers }
}

/** Accepts a connection: answers its hello, as a fresh start or a resume. */
async function accept(welcome: { cursor: number; resumed: boolean }) {
  const peer = await connected
  expectConnection()
  const hello = await peer.next('hello')
  peer.send({ type: 'welcome', ...welcome })
  return { peer, hello }
}

describe('Connection', () => {
  it('says hello, resets on a fresh start, and answers requests', async () => {
    const { connection, handlers } = connect()
    const { peer, hello } = await accept({ cursor: 5, resumed: false })
    expect(hello.since).toBeNull()
    expect(hello.version).toBe(PROTOCOL_VERSION)

    const response = connection.request({ type: 'list_accounts' })
    const request = await peer.next('request')
    expect(request.body).toEqual({ type: 'list_accounts' })
    peer.send({
      type: 'response',
      request_id: request.request_id,
      body: { type: 'accounts', as_of: 5, accounts: [] },
    })
    await expect(response).resolves.toEqual({ type: 'accounts', as_of: 5, accounts: [] })
    expect(handlers.reset).toHaveBeenCalledOnce()
    expect(connection.status.value).toBe('open')
  })

  it('loads anew, not connecting again, when the server speaks another version', async () => {
    const { connection, handlers } = connect()
    const peer = await connected
    expectConnection()
    await peer.next('hello')
    peer.socket.close({ code: 4002, reason: 'protocol version', wasClean: true })
    await vi.waitFor(() => expect(handlers.outdated).toHaveBeenCalledOnce())
    expect(handlers.reset).not.toHaveBeenCalled()
    expect(connection.status.value).toBe('connecting')
    await new Promise((later) => setTimeout(later, BACKOFF_MS[0] + 50))
    expect(peers).toHaveLength(1)
  })

  it('queues requests until welcomed', async () => {
    const { connection } = connect()
    const response = connection.request({ type: 'list_accounts' })
    const { peer } = await accept({ cursor: 0, resumed: false })
    const request = await peer.next('request')
    peer.send({
      type: 'request_failed',
      request_id: request.request_id,
      error: { code: 'internal', message: 'no' },
    })
    await expect(response).rejects.toThrow('no')
  })

  it('resumes from the last entry it received after a drop', async () => {
    const { connection, handlers } = connect()
    const first = await accept({ cursor: 5, resumed: false })
    first.peer.send({ type: 'entry', entry: entry(6) })
    first.peer.send({ type: 'entry', entry: entry(7) })
    await vi.waitFor(() => expect(handlers.entry).toHaveBeenCalledTimes(2))

    first.peer.socket.close()
    await vi.waitFor(() => expect(connection.status.value).toBe('connecting'))
    const second = await accept({ cursor: 7, resumed: true })
    expect(second.hello.since).toBe(7)
    await vi.waitFor(() => expect(connection.status.value).toBe('open'))
    expect(handlers.reset).toHaveBeenCalledOnce()
    expect(handlers.entry.mock.calls.map(([e]) => e.id)).toEqual([6, 7])
  })

  it('connects again only once the server answers over HTTP, but at first at once', async () => {
    vi.useFakeTimers()
    connect()
    const accepting = accept({ cursor: 0, resumed: false })
    await vi.advanceTimersByTimeAsync(10)
    const { peer } = await accepting
    expect(checks).toEqual([])

    // Down: no WebSocket is tried, which Firefox would hold the next back
    // for; the server is asked again, with the backoff.
    answers = 'unreachable'
    peer.socket.close()
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[0] + BACKOFF_MS[1] + 10)
    expect(checks).toEqual([
      ['http://uplink.test/api/session', 'GET'],
      ['http://uplink.test/api/session', 'GET'],
    ])
    expect(peers).toHaveLength(1)

    answers = 204
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[2] + 10)
    expect(checks).toHaveLength(3)
    expect(peers).toHaveLength(2)
  })

  it('keeps trying while a proxy answers for the server', async () => {
    vi.useFakeTimers()
    connect()
    const accepting = accept({ cursor: 0, resumed: false })
    await vi.advanceTimersByTimeAsync(10)
    const { peer } = await accepting

    answers = 502
    peer.socket.close()
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[0] + BACKOFF_MS[1] + 10)
    expect(checks).toHaveLength(2)
    expect(peers).toHaveLength(1)

    answers = 204
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[2] + 10)
    expect(peers).toHaveLength(2)
  })

  it('says it is signed out, and connects no more, when the server answers so', async () => {
    vi.useFakeTimers()
    const { handlers } = connect()
    const accepting = accept({ cursor: 0, resumed: false })
    await vi.advanceTimersByTimeAsync(10)
    const { peer } = await accepting

    answers = 401
    peer.socket.close({ code: 4003, reason: 'signed out', wasClean: true })
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[0] + 10)
    expect(handlers.signedOut).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(BACKOFF_MS.reduce((a, b) => a + b))
    expect(checks).toHaveLength(1)
    expect(handlers.signedOut).toHaveBeenCalledOnce()
    expect(peers).toHaveLength(1)
  })

  it('sends a Matrix message in flight again on a new connection, of its key', async () => {
    const { connection } = connect()
    const first = await accept({ cursor: 1, resumed: false })
    const body = { type: 'send_matrix_message', room: 1, key: 'k', content: { type: 'reaction', event: '$e', key: '👍', shortcode: null } } as const
    const sent = connection.request(body)
    await first.peer.next('request')

    first.peer.socket.close()
    const second = await accept({ cursor: 1, resumed: true })
    const resent = await second.peer.next('request')
    expect(resent.body).toEqual(body)
    second.peer.send({ type: 'response', request_id: resent.request_id, body: { type: 'dispatched', tx_log_id: 1 } })
    await expect(sent).resolves.toEqual({ type: 'dispatched', tx_log_id: 1 })
  })

  it('sends queries again on a new connection, but fails ops in flight', async () => {
    const { connection } = connect()
    const first = await accept({ cursor: 1, resumed: false })
    const query = connection.request({ type: 'list_accounts' })
    const op = connection.request({ type: 'undo', tx_log_id: 1 })
    await first.peer.next('request')
    await first.peer.next('request')

    first.peer.socket.close()
    await expect(op).rejects.toBeInstanceOf(ConnectionLost)
    const second = await accept({ cursor: 1, resumed: true })
    const resent = await second.peer.next('request')
    expect(resent.body).toEqual({ type: 'list_accounts' })
    second.peer.send({
      type: 'response',
      request_id: resent.request_id,
      body: { type: 'accounts', as_of: 1, accounts: [] },
    })
    await expect(query).resolves.toMatchObject({ type: 'accounts' })
  })

  it('keeps subscriptions across connections, from their first page anew', async () => {
    const { connection } = connect()
    const listener = { reset: vi.fn(), change: vi.fn(), failed: vi.fn() }
    // Subscribed to before the connection is welcomed: once it is.
    const subscription = connection.subscribe('is:starred', 'invalid', 100, listener)
    const first = await accept({ cursor: 1, resumed: false })
    const subscribe = await first.peer.next('request')
    expect(subscribe.body).toEqual({ type: 'subscribe', subscription: 1, query: 'is:starred', unknown: 'invalid', limit: 100, of: 'items' })
    const scope: ListScope = { type: 'except', labels: [] }
    first.peer.send({ type: 'response', request_id: subscribe.request_id, body: window(1, [todo(1)], true, scope) })
    await vi.waitFor(() => expect(listener.reset).toHaveBeenCalledWith(change([todo(1)], true), scope))

    // What changes of it, and its widening, it is told of.
    first.peer.send({ type: 'window_changed', subscription: 1, change: change([todo(2)], true), scope })
    await vi.waitFor(() => expect(listener.change).toHaveBeenCalledWith(change([todo(2)], true), scope))
    subscription.extend(100)
    const extend = await first.peer.next('request')
    expect(extend.body).toEqual({ type: 'extend', subscription: 1, limit: 100 })

    // The widening on its way is of the socket gone: a new one subscribes
    // anew, from the first page.
    first.peer.socket.close()
    const second = await accept({ cursor: 3, resumed: true })
    const again = await second.peer.next('request')
    expect(again.body).toEqual({ type: 'subscribe', subscription: 1, query: 'is:starred', unknown: 'invalid', limit: 100, of: 'items' })
    second.peer.send({ type: 'response', request_id: again.request_id, body: window(3, [todo(3)], false, scope) })
    await vi.waitFor(() => expect(listener.reset).toHaveBeenLastCalledWith(change([todo(3)], false), scope))
    expect(listener.change).toHaveBeenCalledOnce()
    expect(listener.failed).not.toHaveBeenCalled()

    // Closed, it is unsubscribed from, and told of nothing more.
    subscription.close()
    const unsubscribe = await second.peer.next('request')
    expect(unsubscribe.body).toEqual({ type: 'unsubscribe', subscription: 1 })
    second.peer.send({ type: 'window_changed', subscription: 1, change: change([todo(4)], false), scope })
    second.peer.send({ type: 'response', request_id: unsubscribe.request_id, body: { type: 'done' } })
    const query = connection.request({ type: 'list_accounts' })
    const request = await second.peer.next('request')
    second.peer.send({ type: 'response', request_id: request.request_id, body: { type: 'accounts', as_of: 3, accounts: [] } })
    await query
    expect(listener.change).toHaveBeenCalledOnce()
  })

  it('applies bucket scope updates to the live window even without row changes', async () => {
    const { connection } = connect()
    const live = new LiveWindow(connection, 'bucket:Review', 'invalid', 100, vi.fn())
    const { peer } = await accept({ cursor: 1, resumed: false })
    const subscribe = await peer.next('request')
    const inbox: ListScope = { type: 'except', labels: [2] }
    const spam: ListScope = { type: 'within', labels: [2] }
    peer.send({ type: 'response', request_id: subscribe.request_id, body: window(1, [todo(1)], false, inbox) })
    await vi.waitFor(() => expect(live.shown?.scope).toEqual(inbox))

    peer.send({
      type: 'window_changed',
      subscription: 1,
      change: { ...change([todo(2)], false), removed: [todo(1).key] },
      scope: spam,
    })
    await vi.waitFor(() => {
      expect(live.shown?.scope).toEqual(spam)
      expect(live.listed()).toEqual([todo(2)])
    })

    peer.send({ type: 'window_changed', subscription: 1, change: change([], false), scope: inbox })
    await vi.waitFor(() => {
      expect(live.shown?.scope).toEqual(inbox)
      expect(live.listed()).toEqual([todo(2)])
    })
    live.close()
  })

  it('keeps windows of the unseen, and what is attended, across connections', async () => {
    const { connection } = connect()
    const listener = { reset: vi.fn(), change: vi.fn(), failed: vi.fn() }
    connection.subscribeUnseen('in:inbox', 100, listener)
    // Said once welcomed; as it was, not again.
    connection.attend({ kind: 'home' })
    connection.attend({ kind: 'home' })
    const first = await accept({ cursor: 1, resumed: false })
    const subscribe = await first.peer.next('request')
    expect(subscribe.body).toEqual({ type: 'subscribe', subscription: 1, query: 'in:inbox', unknown: 'false', limit: 100, of: 'unseen' })
    const attend = await first.peer.next('request')
    expect(attend.body).toEqual({ type: 'attend', place: { kind: 'home' } })
    const none: WindowChange<Unseen> = { upserted: [], removed: [], more: false, partial_rooms: [] }
    first.peer.send({ type: 'response', request_id: subscribe.request_id, body: { type: 'unseen_window', as_of: 1, change: none } })
    await vi.waitFor(() => expect(listener.reset).toHaveBeenCalledWith(none))
    const gone = { ...none, removed: ['mail:1'] }
    first.peer.send({ type: 'unseen_changed', subscription: 1, change: gone })
    await vi.waitFor(() => expect(listener.change).toHaveBeenCalledWith(gone))

    // A new socket subscribes anew, and is said what is attended.
    first.peer.socket.close()
    const second = await accept({ cursor: 1, resumed: true })
    expect((await second.peer.next('request')).body).toMatchObject({ type: 'subscribe', of: 'unseen' })
    expect((await second.peer.next('request')).body).toEqual({ type: 'attend', place: { kind: 'home' } })
    connection.attend(null)
    expect((await second.peer.next('request')).body).toEqual({ type: 'attend', place: null })
  })

  it('tells a subscription the server refused why, and no longer subscribes to it', async () => {
    const { connection } = connect()
    const listener = { reset: vi.fn(), change: vi.fn(), failed: vi.fn() }
    const first = await accept({ cursor: 1, resumed: false })
    const subscription = connection.subscribe('label:nope', 'invalid', 100, listener)
    const subscribe = await first.peer.next('request')
    first.peer.send({
      type: 'request_failed',
      request_id: subscribe.request_id,
      error: { code: 'invalid', message: 'no label nope' },
    })
    await vi.waitFor(() => expect(listener.failed).toHaveBeenCalledOnce())
    expect(listener.failed.mock.calls[0][0].message).toBe('no label nope')

    // Neither subscribed to anew, nor unsubscribed from.
    first.peer.socket.close()
    const second = await accept({ cursor: 1, resumed: true })
    subscription.close()
    void connection.request({ type: 'list_accounts' })
    expect((await second.peer.next('request')).body).toEqual({ type: 'list_accounts' })
  })

  it('pings, and reconnects when a ping goes unanswered', async () => {
    vi.useFakeTimers()
    connect()
    const accepting = accept({ cursor: 0, resumed: false })
    await vi.advanceTimersByTimeAsync(10)
    const { peer } = await accepting
    // mock-socket delivers frames on timers too.
    await vi.advanceTimersByTimeAsync(10)

    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS)
    const ping = await peer.next('ping')
    peer.send({ type: 'pong', seq: ping.seq })
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS)
    await peer.next('ping')
    expect(peers).toHaveLength(1)

    // No pong this time: the next beat gives up on the socket.
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS + BACKOFF_MS[0] + 10)
    expect(peers).toHaveLength(2)
  })
})
