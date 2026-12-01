Get notified of mail and chats as they arrive

uplink notifies of whatever comes into the Home buckets that notify, mail and chat alike: an `alert` bucket's interrupt with a sound and stay until dismissed, a `count` bucket's go by quietly. A notification is taken back once its item is read, here or elsewhere, or goes away.

Nothing notifies of what you are already looking at: a place is seen while it is shown in a focused tab and you have used it within `notifications.idle_minutes` (default 5). Notifications carry uplink's icon and play uplink's own sound, or a Matrix room's notification sound as set in Element. A chat notification opens the room at its message, in its thread if it is in one.

Commits: 64fd679 e84dfba 862dfbf 0a874fd 5bfdced 3e91d3b ff02890 a3c134f 741162b
