Show images from your intranet in mail

The server fetches mail's remote images from public addresses only. Name hosts under `remote_images.private_hosts` in `uplink.yaml` to have them fetched though they resolve to private addresses, and under `remote_images.direct_hosts` to have your browser load their images itself, signed in. A host left out now says why it was not fetched from.

Commits: b122c7fddf7e303ccacebe0502a2d0017a10732c 7563641fed23ea4cb22df04cfbad30360ebb3dba 3183df0aaeabaf84bd8076b4fda5276e82ff8e5f
