// Logging out (SPEC §13.1): this browser's session ended, or every one,
// and on to the login page. The tab's connection ends first, as it would
// find itself signed out, and go to the login page to come back here.

export function logOut(disconnect: () => void): Promise<void> {
  return end('/api/logout', disconnect)
}

export function logOutEverywhere(disconnect: () => void): Promise<void> {
  return end('/api/logout-everywhere', disconnect)
}

async function end(path: string, disconnect: () => void) {
  const response = await fetch(path, { method: 'POST' })
  if (!response.ok) throw new Error(`the server answered ${response.status}`)
  disconnect()
  location.assign('/login')
}
