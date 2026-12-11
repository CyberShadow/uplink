// The home view (SPEC §12.13): the configured buckets' items, and the
// agenda, of now through tomorrow. The buckets are windows of what the
// server keeps listed, subscribed to from the first connection, so home
// shows at once, as it is; the agenda is queried then, as home shows,
// and as the calendar changes.

import { batch, computed, signal } from '@preact/signals'
import { BADGED_WINDOW } from '../generated/protocol'
import type {
  Badge,
  Badges,
  CalendarEvent,
  HomeBucket,
  Item,
  Listed,
  LogEntry,
  Notifications,
  Notifying,
  Unseen,
  Urgency,
} from '../generated/protocol'
import type { Requester, Subscriber } from '../connection'
import { rowOf, type Row } from '../items'
import { Loader, query } from './query'
import { conversationKey, operand } from './mail'
import { LiveWindow, UnseenWindow } from './window'

export function bucketQuery(name: string): string {
  return `bucket:${operand(name)}`
}

/** The tone of a bucket's name on rows of mail elsewhere (SPEC §12.14),
 * of a bucket badged `alert` or `count`, whose window is of
 * `BADGED_WINDOW` so that they find it. */
function toneOf(badge: Badge | null): 'alert' | 'notice' | null {
  switch (badge) {
    case 'alert': return 'alert'
    case 'count': return 'notice'
    case 'dot':
    case null: return null
  }
}

/** Told, of an urgency, what of its buckets was unseen (`null` before it
 * was first listed) and what is now (SPEC §12.16). */
export type UnseenListener = (
  urgency: Urgency,
  before: ReadonlyMap<string, Listed<Unseen>> | null,
  now: ReadonlyMap<string, Listed<Unseen>>,
) => void

/** As home is configured: its buckets, how many of each it shows, and
 * what notifies. */
interface Configured {
  buckets: HomeBucket[]
  limit: number
  notifications: Notifications
  notifying: Notifying[]
}

export interface Bucket {
  bucket: HomeBucket
  /** Its items, as listed, the most recently active first. */
  rows: Row[]
  /** Whether it lists more than these. */
  more: boolean
}

export class HomeStore {
  private readonly listings = signal<{ bucket: HomeBucket; items: Item[]; more: boolean }[] | null>(null)
  /** The buckets, once each is listed, of each its first `limit`
   * (the window of a badged one lists more). */
  readonly buckets = computed<Bucket[] | null>(() => {
    const listings = this.listings.value
    if (listings === null) return null
    const { limit } = this.configured.value!
    return listings.map(({ bucket, items, more }) => ({
      bucket,
      rows: items.slice(0, limit).map((item) => rowOf(item, bucketQuery(bucket.name))),
      more: more || items.length > limit,
    }))
  })
  /** Of each conversation an `alert` or `count` bucket lists, that bucket,
   * as rows of mail other than home's name it (SPEC §12.14). This covers
   * the first `BADGED_WINDOW` of each. Buckets are exclusive. */
  readonly heldBy = computed(() => {
    const held = new Map<string, { bucket: string; tone: 'alert' | 'notice' }>()
    for (const { bucket, items } of this.listings.value ?? []) {
      const tone = toneOf(bucket.badge)
      if (tone === null) continue
      for (const item of items) {
        if (item.kind === 'mail') held.set(conversationKey(item.conversation), { bucket: bucket.name, tone })
      }
    }
    return held
  })
  /** Of now through tomorrow, by start; `null` until loaded. */
  readonly agenda = signal<CalendarEvent[] | null>(null)
  /** The rows shown, of every bucket, in order. */
  readonly rows = computed(() => (this.buckets.value ?? []).flatMap((b) => b.rows))
  /** The key of the row the keys act on. It stays while home is not on
   * show; a row that leaves gives it to the next one still shown. */
  readonly focus = signal<string | null>(null)
  readonly error = signal<string | null>(null)
  /** What the badged buckets hold, as the server last said (SPEC
   * §12.14); `null` until it first has. */
  readonly badges = signal<Badges | null>(null)
  /** How notifications are configured; `null` until listed. */
  readonly notifications = signal<Notifications | null>(null)
  /** The buckets' windows, in order, as last configured. */
  private windows: { bucket: HomeBucket; window: LiveWindow }[] = []
  /** Of each urgency that notifies, the unseen of its buckets. */
  private unseen: { urgency: Urgency; window: UnseenWindow }[] = []
  /** As last configured. */
  private readonly configured = signal<Configured | null>(null)
  /** Those told what is unseen. */
  private listeners = new Set<UnseenListener>()

  /** The definitions, available before the windows have listed. */
  configuredBuckets(): readonly HomeBucket[] {
    return this.configured.value?.buckets ?? []
  }

  /** The buckets as configured, subscribed to anew if they changed. */
  private configuration = new Loader(async () => {
    let configured: Configured
    try {
      const { buckets, limit, notifications, notifying } = await query(this.server, { type: 'list_home' }, 'home')
      configured = { buckets, limit, notifications, notifying }
    } catch (error) {
      this.error.value = (error as Error).message
      return
    }
    // As they were, their windows are current: the connection keeps them.
    if (JSON.stringify(configured) === JSON.stringify(this.configured.peek())) return
    this.configured.value = configured
    this.notifications.value = configured.notifications
    this.unseen.forEach(({ window }) => window.close())
    this.unseen = configured.notifying.map(({ urgency, query }) => {
      const window = new UnseenWindow(this.server, query, configured.notifications.limit, (error) => {
        this.error.value = error.message
      })
      window.listener = (before, now) => this.listeners.forEach((listener) => listener(urgency, before, now))
      return { urgency, window }
    })
    this.windows.forEach(({ window }) => window.close())
    this.windows = configured.buckets.map((bucket) => {
      // As Items::pins in crates/uplink-server/src/items.rs keeps them
      // listed, so that home shows at once.
      const limit = toneOf(bucket.badge) === null ? configured.limit : BADGED_WINDOW
      const window = new LiveWindow(this.server, bucket.query, 'false', limit, (error) => {
        this.error.value = error.message
      })
      window.listener = () => this.showBuckets()
      return { bucket, window }
    })
    this.showBuckets()
    // Of the configuration, not the log: a change to it may come while
    // it is read.
  }, false)

  private agendaLoader = new Loader(async () => {
    const now = new Date()
    // The day after tomorrow's midnight, local.
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2).getTime()
    try {
      this.agenda.value = (await query(this.server, { type: 'list_events', from: now.getTime(), to: end }, 'events')).events
    } catch (error) {
      this.error.value = (error as Error).message
    }
  })

  constructor(private readonly server: Requester & Subscriber) {}

  /** As home shows: the agenda, of now. */
  show() {
    this.agendaLoader.invalidate()
  }

  /** Everything is void, as at first: the buckets may be configured
   * otherwise. */
  reset() {
    this.configuration.invalidate()
    this.agendaLoader.invalidate()
  }

  apply(entry: LogEntry) {
    if (entry.events.some((event) => event.type === 'calendar_changed')) this.agendaLoader.invalidate()
  }

  /** The buckets were configured anew. */
  changed() {
    this.configuration.invalidate()
  }

  /** Tells `listener` what is unseen as it changes, until the returned
   * function is called. */
  onUnseen(listener: UnseenListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Moves the focus `by` rows. */
  moveFocus(by: number) {
    const rows = this.rows.value
    if (rows.length === 0) return
    const index = rows.findIndex((r) => r.key === this.focus.value)
    this.focus.value = rows[Math.min(Math.max(index + by, 0), rows.length - 1)].key
  }

  /** Shows the buckets once each is listed. */
  private showBuckets() {
    if (this.windows.some(({ window }) => window.shown === null)) return
    const before = this.rows.value
    batch(() => {
      this.listings.value = this.windows.map(({ bucket, window }) => ({
        bucket,
        items: window.listed().map(({ item }) => item),
        more: window.shown!.more,
      }))
      this.keepFocus(before, this.rows.value)
    })
  }

  private keepFocus(before: Row[], after: Row[]) {
    const keys = new Set(after.map((r) => r.key))
    const focus = this.focus.value
    if (focus === null) {
      this.focus.value = after[0]?.key ?? null
    } else if (!keys.has(focus)) {
      // The first row after the old focus that is still shown.
      const index = before.findIndex((r) => r.key === focus)
      const next = before.slice(index + 1).find((r) => keys.has(r.key))
      this.focus.value = (next ?? after.at(-1))?.key ?? null
    }
  }
}
