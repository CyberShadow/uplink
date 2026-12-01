// The browsers signed in, and logging out (SPEC §13.1).

import type { BrowserSession } from './generated/protocol'

/** The browsers signed in, this one first. */
export async function browserSessions(): Promise<BrowserSession[]> {
  const response = await fetch('/api/sessions')
  if (!response.ok) throw refused(response)
  return (await response.json()) as BrowserSession[]
}

/** Signs out the browser of session `id`. */
export async function revokeSession(id: number) {
  const response = await fetch(`/api/sessions/${id}`, { method: 'DELETE' })
  // Not found, it is over already.
  if (!response.ok && response.status !== 404) throw refused(response)
}

// Logging out ends this browser's session, or every one, and goes to the
// login page. The tab's connection ends first, as it would find itself
// signed out, and go to the login page to come back here.

export function logOut(disconnect: () => void): Promise<void> {
  return end('/api/logout', disconnect)
}

export function logOutEverywhere(disconnect: () => void): Promise<void> {
  return end('/api/logout-everywhere', disconnect)
}

async function end(path: string, disconnect: () => void) {
  const response = await fetch(path, { method: 'POST' })
  if (!response.ok) throw refused(response)
  disconnect()
  location.assign('/login')
}

function refused(response: Response) {
  return new Error(`the server answered ${response.status}`)
}
