Show images from your intranet in mail

The server fetches mail's remote images from public addresses only. Name hosts under `remote_images.private_hosts` in `uplink.yaml` to have them fetched though they resolve to private addresses, and under `remote_images.direct_hosts` to have your browser load their images itself, signed in. A host left out now says why it was not fetched from.

Commits: b122c7f 7563641 3183df0
