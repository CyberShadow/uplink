import { render } from '@testing-library/preact'
import { describe, expect, it } from 'vitest'
import { Marked, searchHighlights } from './RoomSearch'

describe('Marked', () => {
  const marks = (text: string, query: string, buckets?: Parameters<typeof searchHighlights>[1]) =>
    [...render(<Marked text={text} pattern={searchHighlights(query, buckets)} />).container.querySelectorAll('mark')].map((m) => m.textContent)

  it('marks the words sought from the start of a word, as the search finds them', () => {
    expect(marks('Brunch, then lunch; Lunches', 'LUNCH')).toEqual(['lunch', 'Lunch'])
    expect(marks('Lunch at noon, lunch at noonish', '"lunch at noon"')).toEqual(['Lunch at noon'])
    expect(marks('Lunch at noon', 'noon -lunch from:bob')).toEqual(['noon'])
    expect(marks('Über café', 'über')).toEqual(['Über'])
  })
  it('does not highlight a quoted operator operand', () => {
    expect(marks('Quarterly bills and rent', 'bucket:"Quarterly bills" rent')).toEqual(['rent'])
  })

  it('only treats ASCII operator names as operators', () => {
    expect(marks('Rent and bills', 'K:"rent" Bucket:"bills"')).toEqual(['Rent'])
  })

  it('expands case-insensitive bucket names alongside other highlight terms', () => {
    expect(marks('Quarterly bills: rent due today', 'bucket:"quarterly bills" today', [
      { name: 'Quarterly Bills', query: '(rent)', badge: null },
    ])).toEqual(['rent', 'today'])
  })
})
