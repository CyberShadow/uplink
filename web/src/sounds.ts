// Play uplink's own sound since the system often has none (for example,
// Firefox on Linux with dunst), as Element, Cinny and Element X do.
// Let each sound finish before playing it again so a burst cannot stack
// it (Element #31996). The browser may require interaction before it
// allows playback. If a custom sound cannot play, use uplink's instead.

import DEFAULT_SOUND from './assets/notification.wav'

const players = new Map<string, HTMLAudioElement>()

function failed(sound: string, player: HTMLAudioElement, error: DOMException | MediaError) {
  // A rejection and an error event can both report the same failure.
  if (players.get(sound) !== player) return
  players.delete(sound)
  if (sound === DEFAULT_SOUND) throw error
  chime(null)
}

export function chime(url: string | null) {
  const sound = url ?? DEFAULT_SOUND
  let player = players.get(sound)
  if (player === undefined) {
    const audio = new Audio(sound)
    audio.addEventListener('error', () => failed(sound, audio, audio.error!), { once: true })
    players.set(sound, (player = audio))
  }
  if (!player.paused) return
  const audio = player
  audio.play().catch((error: DOMException) => {
    // The browser can block playback until the user interacts.
    if (error.name === 'NotAllowedError') return
    failed(sound, audio, error)
  })
}
