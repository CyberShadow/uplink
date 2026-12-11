import { render } from '@testing-library/preact'
import { describe, expect, it } from 'vitest'
import { Badge, Pill } from './Badge'
import styles from './Badge.module.css'

describe('Badge', () => {
  it('counts whole, past 99, and shows nothing of none', () => {
    const { container, rerender } = render(<Badge count={1234} tone="unread" title="Unread" />)
    expect(container.textContent).toBe((1234).toLocaleString())
    expect(container.textContent).not.toContain('+')
    rerender(<Badge count={0} tone="alert" title="Mentioning you" />)
    expect(container.textContent).toBe('')
  })

  it('counted only so far, shows that many as more than one less', () => {
    const { container, rerender } = render(<Badge count={1000} tone="unread" title="Unread" counted={1000} />)
    expect(container.textContent).toBe(`${(999).toLocaleString()}+`)
    rerender(<Badge count={999} tone="unread" title="Unread" counted={1000} />)
    expect(container.textContent).toBe((999).toLocaleString())
  })
})

it('shows a pill’s children in its tone with a title', () => {
  const { getByTitle } = render(<Pill tone="notice" title="Something to look at">Important</Pill>)
  const pill = getByTitle('Something to look at')
  expect(pill.textContent).toBe('Important')
  expect(pill.classList.contains(styles.notice)).toBe(true)
})
