import { render } from 'preact'
import { httpBlobs } from './blobs'
import { Connection } from './connection'
import { Client } from './stores/client'
import { App } from './views/App'
import './styles.css'

const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`
const client = new Client({
  request: (body) => connection.request(body),
  subscribe: (query, unknown, limit, listener) => connection.subscribe(query, unknown, limit, listener),
  subscribeUnseen: (query, limit, listener) => connection.subscribeUnseen(query, limit, listener),
  attend: (place) => connection.attend(place),
  dispose: () => connection.dispose(),
  ...httpBlobs,
})
const connection = new Connection(url, {
  reset: () => client.reset(),
  outdated: () => location.reload(),
  // To come back here once signed in.
  signedOut: () => location.assign('/login?next=' + encodeURIComponent(location.pathname + location.search)),
  entry: (entry) => client.apply(entry),
  notice: (notice) => client.notice(notice),
  badges: (badges) => {
    client.home.badges.value = badges
  },
})

render(<App client={client} status={connection.status} />, document.getElementById('app')!)
