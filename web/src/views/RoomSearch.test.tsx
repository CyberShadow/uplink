import { render } from '@testing-library/preact'
import { describe, expect, it } from 'vitest'
import { Marked } from './RoomSearch'

describe('Marked', () => {
  const marks = (text: string, query: string) =>
    [...render(<Marked text={text} query={query} />).container.querySelectorAll('mark')].map((m) => m.textContent)

  it('marks the words sought from the start of a word, as the search finds them', () => {
    expect(marks('Brunch, then lunch; Lunches', 'LUNCH')).toEqual(['lunch', 'Lunch'])
    expect(marks('Lunch at noon, lunch at noonish', '"lunch at noon"')).toEqual(['Lunch at noon'])
    expect(marks('Lunch at noon', 'noon -lunch from:bob')).toEqual(['noon'])
    expect(marks('Über café', 'über')).toEqual(['Über'])
  })
})
