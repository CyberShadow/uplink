import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import DEFAULT_SOUND from './assets/notification.wav'
import { chime } from './sounds'

const playing = new Set<HTMLMediaElement>()
const played: string[] = []
const defaultPath = new URL(DEFAULT_SOUND, document.baseURI).pathname

function play(this: HTMLMediaElement) {
  played.push(new URL(this.src).pathname)
  playing.add(this)
  return Promise.resolve()
}

beforeEach(() => {
  playing.clear()
  played.length = 0
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play)
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return !playing.has(this)
  })
})

afterEach(() => vi.restoreAllMocks())

it('plays the bundled sound by default', () => {
  chime(null)
  expect(played).toEqual([defaultPath])
})

it('plays the same sound again only after it ends', () => {
  const sound = '/sound/repeat.wav'
  chime(sound)
  chime(sound)
  expect(played).toEqual([sound])
  playing.clear()
  chime(sound)
  expect(played).toEqual([sound, sound])
})

it('plays a different sound while the default is playing', () => {
  const sound = '/sound/other.wav'
  chime(null)
  chime(sound)
  expect(played).toEqual([defaultPath, sound])
})

it('ignores autoplay rejection without playing a fallback', async () => {
  const sound = '/sound/autoplay.wav'
  const playSpy = vi.mocked(HTMLMediaElement.prototype.play)
  playSpy.mockImplementationOnce(function (this: HTMLMediaElement) {
    played.push(new URL(this.src).pathname)
    return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'))
  })
  chime(sound)
  // Let the rejection handler run. Vitest also reports unhandled rejections.
  await Promise.resolve()
  expect(played).toEqual([sound])
})

it('falls back for an unsupported custom sound and retries it on the next chime', async () => {
  const sound = '/sound/unavailable.wav'
  const playSpy = vi.mocked(HTMLMediaElement.prototype.play)
  playSpy.mockImplementationOnce(function (this: HTMLMediaElement) {
    played.push(new URL(this.src).pathname)
    return Promise.reject(new DOMException('Unsupported source', 'NotSupportedError'))
  })
  chime(sound)
  await Promise.resolve()
  expect(played).toEqual([sound, defaultPath])

  chime(sound)
  expect(played).toEqual([sound, defaultPath, sound])
  expect(playSpy.mock.contexts[2]).not.toBe(playSpy.mock.contexts[0])
})

it('falls back after a decode error and retries with a new player', () => {
  const sound = '/sound/corrupt.ogg'
  const playSpy = vi.mocked(HTMLMediaElement.prototype.play)

  chime(sound)
  const player = playSpy.mock.contexts[0] as HTMLAudioElement
  player.dispatchEvent(new Event('error'))
  expect(played).toEqual([sound, defaultPath])

  chime(sound)
  expect(played).toEqual([sound, defaultPath, sound])
  expect(playSpy.mock.contexts[2]).not.toBe(player)
})

it.each(['event first', 'rejection first'])('falls back once for both failure signals (%s)', async (order) => {
  const sound = `/sound/${order.replace(' ', '-')}.wav`
  const playSpy = vi.mocked(HTMLMediaElement.prototype.play)
  playSpy.mockImplementationOnce(function (this: HTMLMediaElement) {
    played.push(new URL(this.src).pathname)
    return Promise.reject(new DOMException('Unsupported source', 'NotSupportedError'))
  })

  chime(sound)
  const player = playSpy.mock.contexts[0] as HTMLAudioElement
  const signalError = () => player.dispatchEvent(new Event('error'))
  if (order === 'event first') {
    signalError()
    expect(played).toEqual([sound, defaultPath])
    playing.clear()
  }
  await Promise.resolve()
  expect(played).toEqual([sound, defaultPath])

  if (order === 'rejection first') {
    // Let the default finish so coalescing cannot mask a second fallback.
    playing.clear()
    signalError()
    expect(played).toEqual([sound, defaultPath])
  }
})
