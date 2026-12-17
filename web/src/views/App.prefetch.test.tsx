import { signal } from '@preact/signals'
import { act, render } from '@testing-library/preact'
import { afterEach, expect, it, vi } from 'vitest'
import { Client } from '../stores/client'
import { FakeServer } from '../test/server'
import { App } from './App'

const requestCompose = vi.hoisted(() => vi.fn())
vi.mock('./Compose', () => {
  requestCompose()
  throw new Error('Compose failed to load')
})

afterEach(() => vi.useRealTimers())

it('requests Compose after startup and handles a failed prefetch while Home stays open', async () => {
  const server = new FakeServer()
  const client = new Client(server)
  server.attach(client)
  history.replaceState(null, '', '/')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

  render(<App client={client} status={signal('open')} />)
  client.reset()
  await vi.dynamicImportSettled()
  expect(requestCompose).not.toHaveBeenCalled()

  await act(async () => {
    await vi.runOnlyPendingTimersAsync()
  })
  await vi.dynamicImportSettled()

  expect(requestCompose).toHaveBeenCalledOnce()
  expect(location.pathname).toBe('/')
})
