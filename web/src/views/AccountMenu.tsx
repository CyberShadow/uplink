// The app header's account menu (SPEC §16.1): the browsers signed in, and
// logging out, here or everywhere.

import { useState } from 'preact/hooks'
import { logOut, logOutEverywhere } from '../auth'
import { useServices } from '../context'
import { Confirm } from './Confirm'
import { MenuButton } from './Menu'
import { Sessions } from './Sessions'

export function AccountMenu() {
  const { ops, disconnect } = useServices()
  const [loggingOutEverywhere, setLoggingOutEverywhere] = useState(false)
  const [listing, setListing] = useState(false)
  const run = (end: typeof logOut) => () => {
    end(disconnect).catch((error: Error) => ops.fail(`Could not log out: ${error.message}`))
  }
  return (
    <>
      <MenuButton
        label="Account"
        icon="circle-user"
        groups={[
          [{ label: 'Browser sessions…', action: () => setListing(true) }],
          [
            { label: 'Log out', action: run(logOut) },
            { label: 'Log out everywhere…', action: () => setLoggingOutEverywhere(true) },
          ],
        ]}
      />
      {listing && <Sessions close={() => setListing(false)} />}
      {loggingOutEverywhere && (
        <Confirm
          title="Log out everywhere"
          text="Every browser signed in to uplink, this one included, is signed out."
          action="Log out everywhere"
          confirm={run(logOutEverywhere)}
          close={() => setLoggingOutEverywhere(false)}
        />
      )}
    </>
  )
}
