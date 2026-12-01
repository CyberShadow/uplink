Other sites can no longer act as you through your browser's sign-in

A browser sends its basic-auth credentials with other sites' requests too, so a page elsewhere could open uplink's WebSocket and act as you. uplink now refuses requests that do not come from its own pages, and its page has a content security policy that also forbids framing it.

Commits: d2f73b0b1ce933634e438bb04fe0fa40a007ff7d
