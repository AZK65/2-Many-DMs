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
downloads. History has its own resumable cursor and bounded worker. Recent
windows take priority, and neither sends nor live socket events wait for an
older-history request. Opening a chat does not reset its deep-history cursor.
Messages using an unsupported encryption format keep exact repair identities in
the private checkpoint. They hold only the affected chat's history for a paced
retry; unrelated inbox messages continue. The connector does not fabricate their
contents or claim that affected history is complete.

For a plain text reply to a one-to-one request, the connector first asks X
to accept the request for the signed-in account. Preparation contains no
message text. An accepted chat with encryption available uses the live
connection for the reply and subsequent messages. Rebuild the bridge with
`npm run x:build` and restart sync to enable this on an existing installation.

Older builds, group requests, and requests requiring X's own editor use the
saved browser. When a send starts the browser, it opens the requested chat
first and loads the inboxes after the send attempt. Attachments, mentions,
quoted replies and explicit edit/delete operations also use the browser.
Only one connector runs at a time. An unconfirmed send is never replayed:
the CRM retains its existing “delivery unknown” review flow. Browser fallback
can still require its own Chat PIN if that saved browser is locked.

This beta does not yet provide complete feature parity: incoming reactions,
remote edits/deletions, multi-attachment messages beyond the first attachment,
and legacy non-encrypted media need follow-up before a general release.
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
