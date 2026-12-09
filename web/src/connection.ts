// The WebSocket connection to the server (SPEC §5, §12.3): one per tab,
// reconnecting with backoff, resuming the log from the last entry seen.

import { signal } from '@preact/signals'
import type {
  Badges,
  ClientRequest,
  ListScope,
  LogEntry,
  Notice,
  Place,
  ServerError,
  ServerResponse,
  Item,
  TxLogId,
  UnknownNames,
  Unseen,
  WindowChange,
  WsClientMsg,
  WsServerMsg,
} from './generated/protocol'
import { PROTOCOL_VERSION } from './generated/protocol'

export const PROTOCOL = 'uplink.v1'

/** The server closes with it a connection whose hello says another
 * protocol version than its own. */
const CLOSE_PROTOCOL_VERSION = 4002
export const HEARTBEAT_MS = 30_000
export const BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000]

export type Status = 'connecting' | 'open'

/** What the server answers a tab whose connection is lost. */
type Answered = 'up' | 'down' | 'signed-out'

/** The server refused a request. */
export class RequestError extends Error {
  constructor(readonly error: ServerError) {
    super(error.message)
  }
}

/** The connection dropped while an op was in flight: it may or may not
 * have taken effect, which the log will tell. */
export class ConnectionLost extends Error {
  constructor() {
    super('connection lost')
  }
}

export interface Handlers {
  /** The client's state is void (the first connection, or the server
   * could not resume from the cursor): reload it. */
  reset(): void
  /** The server speaks another version of the protocol: the page is of
   * another build than the server's, and should load anew. The
   * connection is not tried again. */
  outdated(): void
  /** The server answers that the tab is no longer signed in: it should
   * go to the login page. The connection is not tried again. */
  signedOut(): void
  /** A log entry, replayed or live, in log order. */
  entry(entry: LogEntry): void
  /** A notice of the moment, live only (SPEC §5.5). */
  notice(notice: Notice): void
  /** What the badged buckets hold, on connecting and as it changes
   * (SPEC §12.14). */
  badges(badges: Badges): void
}

export interface Requester {
  request(body: ClientRequest): Promise<ServerResponse>
}

/** Told of a subscription's window (SPEC §5.7), as it changes. */
export interface WindowListener {
  /** The window, from nothing: at first, and again on a new connection,
   * as what it had is void then. */
  reset(change: WindowChange<Item>, scope: ListScope): void
  /** What changed of it since. */
  change(change: WindowChange<Item>, scope: ListScope): void
  /** The server refused it: it is told of nothing more. */
  failed(error: Error): void
}

/** Told of a window of the unseen (SPEC §5.7), as it changes. */
export interface UnseenListener {
  /** The window, from nothing: at first, and again on a new connection. */
  reset(change: WindowChange<Unseen>): void
  change(change: WindowChange<Unseen>): void
  failed(error: Error): void
}

/** A subscription's handle. Its listener is told of nothing once it is
 * closed. */
export interface Subscription {
  /** Widens the window by `limit` items, which the listener is told of. */
  extend(limit: number): void
  close(): void
}

export interface Subscriber {
  /** Keeps `listener` told of the first `limit` items of what `query`
   * matches, and more as it widens, until closed (SPEC §5.7). */
  subscribe(query: string, unknown: UnknownNames, limit: number, listener: WindowListener): Subscription
  /** Keeps `listener` told of the first `limit` unseen messages `query`
   * matches, a name no kind has false in it, until closed. */
  subscribeUnseen(query: string, limit: number, listener: UnseenListener): Subscription
  /** Says what the tab attends, or none (SPEC §12.15), from now on: of
   * every connection, as each ends the attention of its own. */
  attend(place: Place | null): void
}

interface Pending {
  body: ClientRequest
  resolve(response: ServerResponse): void
  reject(error: Error): void
}

/** Queries can be sent again on a new connection, and so can ops that
 * refuse to apply twice: creating a draft (its id exists) and editing one,
 * or what is written to a room (its revision moved on); and sending a
 * Matrix message, answered, asked
 * again, by the entry that queued it (of its key). Other ops can't, since
 * one may have been applied before the connection dropped. */
function isResendable(body: ClientRequest): boolean {
  switch (body.type) {
    case 'list_accounts':
    case 'list_entries':
    case 'count_conversations':
    case 'list_items':
    case 'list_home':
    case 'load_message':
    case 'list_drafts':
    case 'list_outbox':
    case 'list_room_drafts':
    case 'list_rooms':
    case 'list_timeline':
    case 'list_room_events':
    case 'list_edits':
    case 'edit_text':
    case 'list_image_packs':
    case 'list_thread':
    case 'list_pinned':
    case 'preview_url':
    case 'search_room':
    case 'list_receipts':
    case 'list_members':
    case 'join_matrix_room':
    case 'resolve_room_alias':
    case 'fill_gap':
    case 'set_typing':
    case 'get_matrix_security':
    case 'list_message_entries':
    case 'list_conversation':
    case 'list_todos':
    case 'list_events':
    case 'get_event':
    case 'list_history':
    case 'create_draft':
    case 'edit_draft':
    case 'edit_room_draft':
    case 'send_matrix_message':
      return true
    // Of the connection they were sent on: a new one subscribes anew.
    case 'subscribe':
    case 'extend':
    case 'unsubscribe':
    case 'set_draft_format':
    case 'undo':
    case 'modify_labels':
    case 'act_on_conversations':
    case 'always_show_images':
    case 'delete_draft':
    case 'attach_to_draft':
    case 'detach_from_draft':
    case 'send_draft':
    case 'cancel_send':
    case 'keep_sent':
    case 'keep_observed':
    case 'set_room_draft_reply':
    case 'attach_to_room_draft':
    case 'detach_from_room_draft':
    case 'cancel_matrix_send':
    case 'keep_matrix_sent':
    case 'mark_room_read':
    case 'mark_room_fully_read':
    case 'catch_up_room':
    case 'mark_thread_read':
    case 'attend':
    case 'recover_matrix':
    case 'verify_matrix_device':
    case 'answer_verification':
    case 'import_room_keys':
    case 'change_membership':
    case 'order_spaces':
    case 'modify_room_tags':
    case 'set_pinned':
    case 'set_followed':
    case 'create_matrix_room':
    case 'start_direct_chat':
    case 'create_todo':
    case 'edit_todo':
    case 'delete_todo':
    case 'respond_to_event':
    case 'create_event':
    case 'update_event':
    case 'delete_event':
      return false
  }
}

/** A subscription, as the connection keeps it across sockets: of
 * items, or of the unseen. */
type Window = {
  query: string
  /** Of its first page, which a new socket subscribes to. */
  limit: number
} & (
  | { of: 'items'; unknown: UnknownNames; listener: WindowListener }
  | { of: 'unseen'; unknown: 'false'; listener: UnseenListener }
)

export class Connection implements Requester, Subscriber {
  readonly status = signal<Status>('connecting')

  private ws!: WebSocket
  /** Welcomed on the current socket: requests can go out. */
  private welcomed = false
  /** The last entry received, to resume from. */
  private cursor: TxLogId | null = null
  private nextRequestId = 1
  /** Requests not yet sent. */
  private queued = new Map<number, Pending>()
  /** Requests sent on the current socket, awaiting their response. */
  private sent = new Map<number, Pending>()
  private attempt = 0
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private awaitingPong = false
  private pingSeq = 0
  private reconnect: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  /** The subscriptions open, by their ids, each subscribed to on the
   * current socket once welcomed. */
  private windows = new Map<number, Window>()
  private nextSubscription = 1
  /** Counts sockets closed, so that answers of a socket gone, which
   * its subscriptions are gone with, are dropped. */
  private socket = 0
  /** What the tab attends, said again on each new socket. */
  private attending: Place | null = null

  constructor(
    private readonly url: string,
    private readonly handlers: Handlers,
  ) {
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    this.connect()
  }

  request(body: ClientRequest): Promise<ServerResponse> {
    return new Promise((resolve, reject) => {
      const id = this.nextRequestId++
      const pending = { body, resolve, reject }
      if (this.welcomed) {
        this.send(id, pending)
      } else {
        this.queued.set(id, pending)
      }
    })
  }

  subscribe(query: string, unknown: UnknownNames, limit: number, listener: WindowListener): Subscription {
    return this.subscription({ of: 'items', query, unknown, limit, listener })
  }

  subscribeUnseen(query: string, limit: number, listener: UnseenListener): Subscription {
    return this.subscription({ of: 'unseen', query, unknown: 'false', limit, listener })
  }

  attend(place: Place | null) {
    if (JSON.stringify(place) === JSON.stringify(this.attending)) return
    this.attending = place
    if (this.welcomed) this.forSocket({ type: 'attend', place }, () => {})
  }

  private subscription(window: Window): Subscription {
    const id = this.nextSubscription++
    this.windows.set(id, window)
    if (this.welcomed) this.open(id, window)
    return {
      extend: (limit) => {
        // Not yet subscribed to, it is reset, at its first page, soon.
        if (this.welcomed) this.widen(id, limit)
      },
      close: () => {
        // One the server refused is gone already.
        if (this.windows.delete(id) && this.welcomed) this.forSocket({ type: 'unsubscribe', subscription: id }, () => {})
      },
    }
  }

  private open(id: number, window: Window) {
    const { query, unknown, limit, of } = window
    this.forSocket(
      { type: 'subscribe', subscription: id, query, unknown, limit, of },
      (response) => this.take(window, response, 'subscribe', true),
      (error) => {
        this.windows.delete(id)
        window.listener.failed(error)
      },
      id,
    )
  }

  private widen(id: number, limit: number) {
    this.forSocket(
      { type: 'extend', subscription: id, limit },
      (response) => this.take(this.windows.get(id)!, response, 'extend', false),
      (error) => this.windows.get(id)!.listener.failed(error),
      id,
    )
  }

  /** Tells the window's listener of `response`, to `request`: what it
   * lists from nothing, if `reset`, else what changed. */
  private take(window: Window, response: ServerResponse, request: string, reset: boolean) {
    switch (window.of) {
      case 'items':
        if (response.type !== 'window') throw new Error(`expected window in response to ${request}, got ${response.type}`)
        if (reset) window.listener.reset(response.change, response.scope)
        else window.listener.change(response.change, response.scope)
        return
      case 'unseen':
        if (response.type !== 'unseen_window')
          throw new Error(`expected unseen_window in response to ${request}, got ${response.type}`)
        if (reset) window.listener.reset(response.change)
        else window.listener.change(response.change)
        return
    }
  }

  /** Sends a request of subscriptions on the socket welcomed, and takes
   * its answer only while that socket is current, and `id` still open: a
   * new socket subscribes anew. */
  private forSocket(
    body: ClientRequest,
    then: (response: ServerResponse) => void,
    failed: (error: Error) => void = (error) => {
      throw error
    },
    id?: number,
  ) {
    const socket = this.socket
    const current = () => socket === this.socket && (id === undefined || this.windows.has(id))
    this.request(body).then(
      (response) => {
        if (current()) then(response)
      },
      (error: Error) => {
        if (current()) failed(error)
      },
    )
  }

  dispose() {
    this.disposed = true
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    clearTimeout(this.reconnect)
    clearInterval(this.heartbeat)
    this.ws.close()
  }

  private connect() {
    this.ws = new WebSocket(this.url, PROTOCOL)
    this.ws.onopen = () => this.post({ type: 'hello', version: PROTOCOL_VERSION, since: this.cursor })
    this.ws.onmessage = (event) => this.receive(JSON.parse(event.data as string) as WsServerMsg)
    this.ws.onclose = (event) => (event.code === CLOSE_PROTOCOL_VERSION ? this.handlers.outdated() : this.onClose())
  }

  private receive(msg: WsServerMsg) {
    switch (msg.type) {
      case 'welcome': {
        this.welcomed = true
        this.attempt = 0
        this.status.value = 'open'
        this.awaitingPong = false
        this.startHeartbeat()
        if (!msg.resumed) {
          this.cursor = msg.cursor
          this.handlers.reset()
        }
        const queued = [...this.queued]
        this.queued.clear()
        for (const [id, pending] of queued) this.send(id, pending)
        for (const [id, window] of this.windows) this.open(id, window)
        if (this.attending !== null) this.forSocket({ type: 'attend', place: this.attending }, () => {})
        break
      }
      // One unsubscribed from may still be on its way.
      case 'window_changed': {
        const window = this.windows.get(msg.subscription)
        if (window === undefined) break
        if (window.of !== 'items') throw new Error(`window_changed of unseen subscription ${msg.subscription}`)
        window.listener.change(msg.change, msg.scope)
        break
      }
      case 'unseen_changed': {
        const window = this.windows.get(msg.subscription)
        if (window === undefined) break
        if (window.of !== 'unseen') throw new Error(`unseen_changed of items subscription ${msg.subscription}`)
        window.listener.change(msg.change)
        break
      }
      case 'entry':
        this.cursor = msg.entry.id
        this.handlers.entry(msg.entry)
        break
      case 'notice':
        this.handlers.notice(msg.notice)
        break
      case 'badges':
        this.handlers.badges(msg.badges)
        break
      case 'response':
        this.settle(msg.request_id).resolve(msg.body)
        break
      case 'request_failed':
        this.settle(msg.request_id).reject(new RequestError(msg.error))
        break
      case 'pong':
        this.awaitingPong = false
        break
    }
  }

  private settle(requestId: number): Pending {
    const pending = this.sent.get(requestId)
    if (pending === undefined) throw new Error(`response to unknown request ${requestId}`)
    this.sent.delete(requestId)
    return pending
  }

  private send(id: number, pending: Pending) {
    this.sent.set(id, pending)
    this.post({ type: 'request', request_id: id, body: pending.body })
  }

  private post(msg: WsClientMsg) {
    this.ws.send(JSON.stringify(msg))
  }

  private onClose() {
    this.welcomed = false
    // Before the requests on it fail: its subscriptions are gone with it.
    this.socket++
    clearInterval(this.heartbeat)
    for (const [id, pending] of this.sent) {
      if (isResendable(pending.body)) {
        this.queued.set(id, pending)
      } else {
        pending.reject(new ConnectionLost())
      }
    }
    this.sent.clear()
    if (this.disposed) return
    this.status.value = 'connecting'
    this.retry()
  }

  /** Connects again, after the backoff, once the server answers over
   * HTTP, unless it answers that we are signed out. A WebSocket that fails
   * to connect makes Firefox delay the next to the same host and path,
   * longer each time (up to a minute, RFC 6455 §7.2.3), unseen: tried
   * while the server is down, they would hold the connection back long
   * after it is up again. The first connection goes ahead, as the page was
   * just loaded from the server. */
  private retry() {
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]
    this.attempt++
    this.reconnect = setTimeout(() => {
      void this.answers().then((answered) => {
        if (this.disposed) return
        switch (answered) {
          case 'up':
            this.connect()
            break
          case 'down':
            this.retry()
            break
          case 'signed-out':
            this.handlers.signedOut()
            break
        }
      })
    }, delay)
  }

  /** Whether the server answers, and whether we are still signed in. A
   * proxy in front of it tells of its being down with an error. */
  private async answers(): Promise<Answered> {
    const session = new URL('/api/session', this.url.replace(/^ws/, 'http'))
    let status: number
    try {
      status = (await fetch(session, { method: 'GET', cache: 'no-store' })).status
    } catch {
      // Not reached.
      return 'down'
    }
    return status === 204 ? 'up' : status === 401 ? 'signed-out' : 'down'
  }

  private startHeartbeat() {
    clearInterval(this.heartbeat)
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS)
  }

  /** Pings, or gives up on the socket if the last ping went unanswered. */
  private beat() {
    if (this.awaitingPong) {
      this.ws.close()
      return
    }
    this.awaitingPong = true
    this.post({ type: 'ping', seq: this.pingSeq++ })
  }

  // Timers are throttled in hidden tabs, so check on the connection as
  // soon as the tab is back.
  private onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && this.welcomed) {
      this.beat()
      this.startHeartbeat()
    }
  }
}
