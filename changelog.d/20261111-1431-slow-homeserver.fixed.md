A slow homeserver no longer stalls the app

Requests waiting on the homeserver, such as link previews, no longer hold up everything after them. Link previews are of the links a message shows, so bridged Slack messages get theirs.

Commits: d8156542d87be92aeac3739542fe523bac3ef482 e6b488977b1f412a8add397f01e61cb002a01840
