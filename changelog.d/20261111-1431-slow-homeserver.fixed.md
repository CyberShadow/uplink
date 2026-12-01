A slow homeserver no longer stalls the app

Requests waiting on the homeserver, such as link previews, no longer hold up everything after them. Link previews are of the links a message shows, so bridged Slack messages get theirs.

Commits: d815654 e6b4889
