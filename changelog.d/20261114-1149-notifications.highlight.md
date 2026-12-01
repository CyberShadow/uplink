Get notified of mail and chats as they arrive

uplink notifies of whatever comes into the Home buckets that notify, mail and chat alike: an `alert` bucket's interrupt with a sound and stay until dismissed, a `count` bucket's go by quietly. A notification is taken back once its item is read, here or elsewhere, or goes away.

Nothing notifies of what you are already looking at: a place is seen while it is shown in a focused tab and you have used it within `notifications.idle_minutes` (default 5). Notifications carry uplink's icon and play uplink's own sound, or a Matrix room's notification sound as set in Element. A chat notification opens the room at its message, in its thread if it is in one.

Commits: 64fd6798858e0ce1fe69d6c9602b8022de600d26 e84dfbabce8cbd86aba552817bbeb44fd70967d6 862dfbf8ba474c2d22e480b344a7d6249eab9e65 0a874fde0b3d9b51565a563573051a73be829054 5bfdced45a7b0e443690170af86a3dc158974ce9 3e91d3b79aa1e8ea2aad6ee7e6b6585a562761b8 ff02890f81e42d4e12d973ae5270b2d14292b762 a3c134f70322029a22cfce46ec53552bebe19eb6 741162b09fd0a5abb07b68c0bb4b101f8feb85c3
