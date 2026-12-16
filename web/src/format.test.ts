import { describe, expect, it } from 'vitest'
import { brief, date, dateTime, describeAgent, duration, fullDateTime, time } from './format'

// The tests run in New York (vite.config.ts), here UTC−5.
describe('format', () => {
  const ms = Date.parse('2026-11-10T03:05:00Z')

  it('writes local dates and 24-hour times, whatever the locale', () => {
    expect(time(ms)).toBe('22:05')
    expect(date(new Date(ms))).toBe('2026-11-09')
    expect(dateTime(ms)).toBe('2026-11-09 22:05')
    expect(time(Date.parse('2026-11-10T17:30:00Z'))).toBe('12:30')
  })

  it('writes the full local time to the millisecond, without an offset', () => {
    expect(fullDateTime(ms + 7_042)).toBe('2026-11-09 22:05:07.042')
  })

  it('briefly gives the time today, the day this year, and else the date', () => {
    expect(brief(ms, new Date('2026-11-09T23:59:00-05:00'))).toBe('22:05')
    expect(brief(ms, new Date('2026-11-10T00:00:00-05:00'))).toBe('9 Nov')
    expect(brief(ms, new Date('2027-01-01T00:00:00-05:00'))).toBe('2026-11-09')
  })

  it('roughly writes a length of time', () => {
    expect(duration(10_000)).toBe('1 min')
    expect(duration(5 * 60_000)).toBe('5 min')
    expect(duration(120 * 60_000)).toBe('2 h')
    expect(duration(135 * 60_000)).toBe('2 h 15 min')
  })

  it.each([
    ['Firefox on Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'],
    ['Chrome on Android', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'],
    ['Safari on iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'],
    ['Safari on macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'],
    ['Chrome on iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1'],
    ['Edge on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0'],
    ['curl/8.16.0', 'curl/8.16.0'],
    ['Unknown browser', ''],
  ])('describes %s by its User-Agent', (description, userAgent) => {
    expect(describeAgent(userAgent)).toBe(description)
  })
})
