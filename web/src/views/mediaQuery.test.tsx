import { renderHook } from '@testing-library/preact'
import { expect, it, vi } from 'vitest'
import { useMediaQuery } from './mediaQuery'

it('reads the new preference if it changes between render and subscription', () => {
  const matchMedia = vi.spyOn(window, 'matchMedia')
  const afterChange = Object.assign(new EventTarget(), { matches: true })
  matchMedia.mockReturnValueOnce({ matches: false } as MediaQueryList)
  matchMedia.mockReturnValue(afterChange as unknown as MediaQueryList)
  try {
    const { result } = renderHook(() => useMediaQuery('(prefers-reduced-motion: reduce)'))
    expect(matchMedia).toHaveBeenCalledTimes(2)
    expect(result.current).toBe(true)
  } finally {
    matchMedia.mockRestore()
  }
})
