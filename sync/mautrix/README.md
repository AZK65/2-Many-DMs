# X Chat connector (beta)

This optional connector uses the `twittermeow` and `juiceboxgo` libraries from
mautrix-twitter at commit `80fdd981636536b9023b3919c859f90585f86df1`.
It does not require a Matrix homeserver. The existing browser connector remains
the default until the connector is explicitly enabled.

The Go bridge and modifications to it are licensed under AGPL-3.0-or-later,
consistent with the upstream dependency. See `LICENSE` and the upstream project:
https://github.com/mautrix/twitter. The rest of the app retains its existing license;
this optional Go bridge is distributed with its source and separate license.

The child process communicates through private stdin/stdout pipes, not a network
port. Cookies and a user-entered PIN are passed through those pipes. Decryption
keys remain memory-only. Users can opt into Remember PIN on this Mac in the X
connection dialog; the worker then stores only a verified PIN in the local macOS
login Keychain, scoped to this workspace, account and signed-in session. It is
not written to the database, browser storage, logs or app files, and does not sync
through iCloud. Other platforms have no plaintext storage fallback.

The Keychain helper reads/writes through private pipes. It disarms automatic
unlock before releasing a PIN and rearms it only after X verifies the PIN and opens
the live socket. Inbox-history failures do not invalidate that verified PIN; rejected,
uncertain or interrupted attempts stay paused across worker restarts. Forget PIN
removes the Keychain item without closing the currently unlocked connection.
The helper builds once with the installed macOS Swift compiler into ignored
`.local/bin/`. Missing compiler or inaccessible Keychain leaves manual unlock
available. No automatic PIN guessing or repeated failed attempts are performed.

## Enable the connector

Install Go 1.26 or newer (the pinned module uses the Go 1.27.4 toolchain), then run `node scripts/build-x-mautrix.mjs` from the repository
root (`GO_BINARY` can point to a particular Go installation). The module and
checksums pin the upstream version. The generated binary stays in ignored
`.local/bin/`; no user data or executable is included in a source release.

For all saved X browser accounts, set `X_CONNECTOR=mautrix` in your local `.env`.
API accounts are unaffected. Use `X_CONNECTOR=browser` to force the existing
browser connector. Restart the sync worker after changing this environment setting.

Alternatively, enable only a chosen existing X account by creating the ignored file
`.local/x-mautrix-pilot.json` with `{"accounts":["existing-account-id"]}`.
Reload the sync worker and enter the PIN in Connections → X. This uses the
same account and cookies; it does not create another connected account.
Remove that account from the file and reload to return to the browser.

The connector supports encrypted text receiving/sending and encrypted attachment
downloads. An unencrypted DM photo in Requests can include both a media hash
and a legacy X photo link. The connector downloads it from X's DM media path
without accepting the request or opening a browser. It refuses redirects and
keeps attachments with key metadata on the encrypted download path.

History has its own resumable cursor and bounded worker. Recent
windows take priority, and neither sends nor live socket events wait for an
older-history request. Opening a chat does not reset its deep-history cursor.
Messages using an unsupported encryption format keep exact repair identities in
the private checkpoint. They hold only the affected chat's history for a paced
retry; unrelated inbox messages continue. The connector does not fabricate their
contents or claim that affected history is complete.

Rebuild with `npm run x:build` and restart sync to enable native attachments,
quoted replies, request replies, mentions, edits and deletions. On an unlocked account, use Reply on a
verified message in the same chat. You can include one photo, GIF or video
(up to 25 MB or the workspace limit) with an optional caption. The bridge
uploads it through XChat before sending. An upload failure stops the send.

For direct and group requests, the connector verifies the account or group
membership before accepting. Preparation contains no text, file or quote.
Rebuild the bridge to enable version 3 routing. For a saved direct chat,
the worker checks whether Mautrix has a usable conversation key before
handing over a plain text reply. For a pending request this check is local
and does not accept it. For a cold general chat the bridge first requests
the current key information from X. Keyed chats use the native sender.
If no key is available, the saved X browser session handles the full
operation in the exact conversation. Only an explicit reply can accept
a request. A failed check or ambiguous send never triggers a replay.
Group requests, mentions, attachments and quotes stay on their existing
paths. A reply can still fail after acceptance.

Manual attachment retries join an existing download or check one XChat
history window for the exact message without moving the history cursor.
If the sequence is unknown and the message is outside the latest window,
the file may have to wait for background restoration.

Type an @handle or select a group member in the composer. The connector
marks native mentions in messages, captions and edits using Unicode offsets.
To change a sent message, open its menu and choose Edit message or Delete
for everyone. The connector verifies the original author, conversation,
native ID and text in XChat history before dispatch. Deletion always targets
a single message for everyone. If verification fails, refresh the thread
or check it in X. The CRM never substitutes a local-only deletion.

Incoming edits and deletions update matching messages and quoted previews.
A change arriving before its original can wait in a bounded in-memory queue.
Unknown message identities stay unresolved. Native sequence IDs are indexed
per connected account and chat so future updates can match after restarts.

Edits and deletions never start the browser. The saved browser also backs
up the primary connector if it cannot start or goes down. The worker returns to Mautrix when
recovery is possible with automatic unlock enabled.
Only one connector runs at a time. A quote cannot be sent as plain text
during a switch. The CRM leaves unconfirmed sends for delivery review and
does not replay them. A locked browser may require its own Chat PIN.

This beta does not yet provide complete feature parity: incoming reactions,
multi-attachment messages beyond the first attachment,
and legacy non-encrypted media beyond DM photos need follow-up before a general release.
Text sending/receiving during restoration and browser fallback have been tested.
Keep the browser default when you need the features listed above. Older history
is paced more slowly than recent messages. Rate limits increase the cooldown
and persist across restarts; retry times are estimates, not reset times promised
by X. Unofficial connectors remain subject to X's service changes and limits.

Checks: `node --import tsx --test sync/x-mautrix.test.ts`,
`go test -race ./...` in this directory, and the repository TypeScript check.

Message requests use XChat's separate `GetMessageRequestsPageQuery` feed. The
connector loads its newest page on unlock and immediately fetches it when X sends
`MessageRequestInfoInstruction` over the live socket. Reconnects also trigger a
fresh check. A one-minute poll is only a backup for missed signals.
Older request pages resume independently at a bounded pace; normal chat history
cannot hold this feed behind its queue. Request senders are resolved by native
user IDs, and request messages keep their native IDs and Requests category.
The bridge requires durable message acknowledgements before advancing a page.
The newest request fetch has its own lane, so an older request page cannot delay
it. Signal bursts coalesce, with at most one new signal-driven fetch per second;
a signal during a fetch or cooldown is retained. Request cooldowns and older-page
progress survive restarts. Reading requests does not accept them or mark them
read on X. Delivery still depends on X sending the signal and answering the content fetch;
platform cooldowns are respected. The upstream instruction is translated through
an allowlisted internal log message; no raw upstream log fields are forwarded.
A regression test feeds the actual Thrift instruction through the pinned library
to verify that this wake-up stays connected across library upgrades.
