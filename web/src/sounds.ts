// Play uplink's own sound since the system often has none (for example,
// Firefox on Linux with dunst), as Element, Cinny and Element X do.
// Let each sound finish before playing it again so a burst cannot stack
// it (Element #31996). The browser may require interaction before it
// allows playback. If a custom sound cannot play, use uplink's instead.

import DEFAULT_SOUND from './assets/notification.wav'

const players = new Map<string, HTMLAudioElement>()

export function chime(url: string | null) {
  const sound = url ?? DEFAULT_SOUND
  let player = players.get(sound)
  if (player === undefined) players.set(sound, (player = new Audio(sound)))
  if (!player.paused) return
  player.play().catch((error: DOMException) => {
    // The browser can block playback until the user interacts.
    if (error.name === 'NotAllowedError') return
    if (url === null || error.name !== 'NotSupportedError') throw error
    players.delete(sound)
    chime(null)
  })
}
