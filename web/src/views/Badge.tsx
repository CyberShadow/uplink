import type { ComponentChildren } from 'preact'
import styles from './Badge.module.css'

/** How a count or bucket name shows (SPEC §12.14): `alert`, in red, of what needs the
 * user's attention (mentions, the alert buckets' items); `notice`, in the
 * accent colour, of what notifies quietly (the count buckets' items);
 * `unread`, in grey, of what is unread. A size, how many there are, is no
 * badge but a plain number. */
export type BadgeTone = 'alert' | 'notice' | 'unread'

export const TONE_TITLES = { alert: 'Needs your attention', notice: 'Something to look at' } as const

export function Pill(props: { tone: BadgeTone; title: string; children: ComponentChildren; class?: string }) {
  return <span class={`${styles.badge} ${styles[props.tone]}${props.class ? ` ${props.class}` : ''}`} title={props.title}>{props.children}</span>
}

/** A count in a pill, at the end of a row or a nav place, whole (only
 * the favicon's, of a few pixels, stops at `99+`); none of 0. Of a
 * count `counted` only so far, that many is more than one less. */
export function Badge(props: { count: number; tone: BadgeTone; title: string; prefix?: string; counted?: number }) {
  if (props.count === 0) return null
  return (
    <Pill tone={props.tone} title={props.title}>
      {props.prefix}
      {props.count === props.counted ? `${(props.count - 1).toLocaleString()}+` : props.count.toLocaleString()}
    </Pill>
  )
}
