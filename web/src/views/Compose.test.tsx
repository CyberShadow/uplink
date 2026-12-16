import { signal } from '@preact/signals'
import { act, render, screen, waitFor, within } from '@testing-library/preact'
import userEvent from '@testing-library/user-event'
import type { Editor } from '@tiptap/core'
import { expect, it } from 'vitest'
import { Client } from '../stores/client'
import { FakeServer } from '../test/server'
import { App } from './App'

it('keeps formatting shortcuts after Escape when the draft has only Forward history', async () => {
  const server = new FakeServer()
  const client = new Client(server)
  server.attach(client)
  server.addAccount('work', [])
  const id = 'standalone'
  await server.request({
    type: 'create_draft',
    id,
    account: 'work',
    in_reply_to: null,
    content: {
      format: 'html', body: '<p>Draft text</p>', from: '', to: 'recipient@example.org', cc: '', bcc: '', subject: 'Direct draft',
    },
  })
  const path = `/compose/${id}`
  expect(history.length).toBe(1)
  history.replaceState(null, '', path)
  render(<App client={client} status={signal('open')} />)
  client.reset()
  await screen.findByRole('form', { name: 'Compose' })

  const user = userEvent.setup()
  await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: 'To-dos' }))
  await screen.findByRole('region', { name: 'To-dos' })
  const returned = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  history.back()
  await returned
  await screen.findByRole('form', { name: 'Compose' })
  expect(location.pathname).toBe(path)
  expect(history.length).toBe(2)

  const body = screen.getByLabelText('Body').querySelector<HTMLElement>('.ProseMirror')!
  body.focus()
  await user.keyboard('{Escape}')
  body.focus()
  const { editor } = body as HTMLElement & { editor: Editor }
  act(() => { editor.commands.setTextSelection({ from: 1, to: 1 + 'Draft'.length }) })
  await user.keyboard('{Control>}b{/Control}')

  expect(body.innerHTML).toBe('<p><strong>Draft</strong> text</p>')
  await waitFor(() => expect(server.drafts.get(id)?.content.body).toBe('<p><strong>Draft</strong> text</p>'))
})
