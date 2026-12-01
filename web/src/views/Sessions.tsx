// The browsers signed in (SPEC §13.1), and signing them out.

import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { browserSessions, logOut, revokeSession } from '../auth'
import { useServices } from '../context'
import { dateTime, describeAgent } from '../format'
import type { BrowserSession } from '../generated/protocol'
import { useModalKeys, useTakeFocus } from '../keymap'
import { Backdrop } from './Backdrop'
import overlay from './Overlay.module.css'
import styles from './Sessions.module.css'

export function Sessions({ close }: { close: () => void }) {
  const { disconnect } = useServices()
  // `null` until listed.
  const [sessions, setSessions] = useState<BrowserSession[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  useTakeFocus(dialog)
  useModalKeys(close)

  const list = useCallback(
    () =>
      browserSessions().then(setSessions, (e: Error) => setError(`Could not list the sessions: ${e.message}`)),
    [],
  )
  useEffect(() => void list(), [list])

  const revoke = async (session: BrowserSession) => {
    setError(null)
    // Its button goes with the row: the focus stays in the dialog.
    dialog.current!.focus()
    try {
      // This browser's, it is logging out.
      if (session.current) return await logOut(disconnect)
      await revokeSession(session.id)
    } catch (e) {
      setError(`Could not revoke the session: ${(e as Error).message}`)
      return
    }
    await list()
  }

  return (
    <Backdrop class={overlay.backdrop} close={close}>
      <div ref={dialog} class={overlay.dialog} role="dialog" aria-label="Browser sessions" tabIndex={-1}>
        <h2>Browser sessions</h2>
        {error && (
          <p class={styles.error} role="alert">
            {error}
          </p>
        )}
        {sessions === null ? (
          !error && <p class={overlay.empty}>Loading…</p>
        ) : (
          <ul class={styles.sessions}>
            {sessions.map((session) => (
              <li key={session.id}>
                <div class={styles.session}>
                  <div>
                    <strong>{describeAgent(session.user_agent)}</strong>
                    {session.current && <span class={styles.current}>This browser</span>}
                  </div>
                  <div class={styles.about}>{session.address}</div>
                  <div class={styles.about}>Signed in {dateTime(session.created_at)}</div>
                  <div class={styles.about}>Active {dateTime(session.last_seen_at)}</div>
                </div>
                <button type="button" onClick={() => void revoke(session)}>
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Backdrop>
  )
}
