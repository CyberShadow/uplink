Connect any mail server by IMAP, POP3 or JMAP

Add an account of `kind: imap`, `pop3` or `jmap` to `uplink.yaml`, set its password with `uplink password --account ID`, or give it an `oauth` block and run `uplink oauth init`. IMAP and POP3 accounts send by SMTP; JMAP accounts send through the server. The README's sections on connecting accounts walk through each.

IMAP folders, and JMAP mailboxes, are labels. New mail shows as it arrives: by IDLE on the Inbox, by NOTIFY on every folder where the server has it, or on the folders named in `watch`; JMAP accounts are told of every change. POP3 mail is downloaded and kept by uplink, left on the server unless `delete_after_download: true`.

The `$Important` keyword is uplink's Important, as Gmail's is.

Commits: 1275a90 f660cfa 2c2c165 b91b77f 296ed33 1714db8 efc0a91
