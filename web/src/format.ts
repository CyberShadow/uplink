// Dates and times, one way throughout (SPEC §12.10): YYYY-MM-DD and 24-hour
// HH:MM, in the browser's time zone, whatever its locale's conventions;
// lists abbreviate this year's dates.

const pad = (n: number) => String(n).padStart(2, '0')

/** `YYYY-MM-DD` of the local day `day` is in. */
export function date(day: Date): string {
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
}

/** `HH:MM`, of `ms` since the epoch. */
export function time(ms: number): string {
  const t = new Date(ms)
  return `${pad(t.getHours())}:${pad(t.getMinutes())}`
}

/** `YYYY-MM-DD HH:MM`, of `ms` since the epoch. */
export function dateTime(ms: number): string {
  return `${date(new Date(ms))} ${time(ms)}`
}

/** `YYYY-MM-DD HH:MM:SS.mmm`, of `ms` since the epoch, in local time with no
 * offset; for tooltips and details, where the exact time matters. */
export function fullDateTime(ms: number): string {
  const t = new Date(ms)
  return `${dateTime(ms)}:${pad(t.getSeconds())}.${String(t.getMilliseconds()).padStart(3, '0')}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** For a list, as Gmail's: the time if `ms` is today, the day and month
 * (`9 Nov`) if this year, else the date. */
export function brief(ms: number, now = new Date()): string {
  const day = new Date(ms)
  if (date(day) === date(now)) return time(ms)
  if (day.getFullYear() === now.getFullYear()) return `${day.getDate()} ${MONTHS[day.getMonth()]}`
  return date(day)
}

/** A rough length of time, `ms` long: `2 h 15 min`, `5 min`. */
export function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`
}

/** The browsers and systems told by a `User-Agent`, each by the first of
 * these it matches: browsers name those they descend from too, and
 * Android's and iOS's name Linux and Mac OS. */
const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\//, 'Opera'],
  [/(Firefox|FxiOS)\//, 'Firefox'],
  [/(Chrome|CriOS)\//, 'Chrome'],
  [/Version\/.* Safari\//, 'Safari'],
]
const SYSTEMS: [RegExp, string][] = [
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
]

/** A browser, briefly, by its `User-Agent`, as `Firefox on Linux`; one not
 * told apart, by it whole. */
export function describeAgent(userAgent: string): string {
  const named = (names: [RegExp, string][]) => names.find(([pattern]) => pattern.test(userAgent))?.[1]
  const browser = named(BROWSERS)
  const system = named(SYSTEMS)
  if (browser && system) return `${browser} on ${system}`
  // A script may send none.
  return userAgent || 'Unknown browser'
}
