Connect any mail server by IMAP, POP3 or JMAP

Add an account of `kind: imap`, `pop3` or `jmap` to `uplink.yaml`, set its password with `uplink password --account ID`, or give it an `oauth` block and run `uplink oauth init`. IMAP and POP3 accounts send by SMTP; JMAP accounts send through the server. The README's sections on connecting accounts walk through each.

IMAP folders, and JMAP mailboxes, are labels. New mail shows as it arrives: by IDLE on the Inbox, by NOTIFY on every folder where the server has it, or on the folders named in `watch`; JMAP accounts are told of every change. POP3 mail is downloaded and kept by uplink, left on the server unless `delete_after_download: true`.

The `$Important` keyword is uplink's Important, as Gmail's is.

Commits: 1275a901394534c426fe6d63c6fb41ed6a315d79 f660cfa0956db8a84c2aa916febc79c0a9554330 2c2c16516aeba657544be6ae62ef7e403386680b b91b77fc8843aab92e0c8052556b903aa6f3b352 296ed3356a6ed780dba3df408b18fc29277f55d5 1714db81ffb8130d852036916f9d55f9d9ff3080 efc0a915ed6266a541b693d442e58b5d687d7d5f
