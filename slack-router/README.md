# Shared Slack router

One always-on server for a shared Hedge Slack app. It receives Slack's events over HTTP and passes each person's events to their own hub over a WebSocket. `hedge apply` does not install it.

- `POST /slack/events`: Slack's Request URL. The router checks Slack's signature, answers 200 at once, drops a retried `event_id`, and routes `reaction_added` and `app_mention` by the verified `team_id` and `event.user`.
- `/hub`: the hub's WebSocket. A hub proves its credential and signing key within a minute of opening the socket, gets `ready`, then gets its events, and acks each one. The router takes at most 100 unproven sockets at once.
- `GET /slack/oauth/callback`: the Slack app's redirect URL for pairing.

Delivery is at least once. The router sends an unacked event again when the hub reconnects, or to a newer pairing of the same person, so a hub acts on each event `id` once. Each person's buffer keeps the newest 200 events and at most 2 MiB, so a whole replay fits in the socket's 4 MiB send queue. Bun closes a socket that overfills its queue; its hub reconnects and gets the unacked events again.

The router keeps routes and buffers in memory only. A restart loses them. It writes no log.

## Pairing

Setup pairs a hub with one person:

1. The hub opens `/hub`, sends `hello` with `register` (its signing key, its encryption key, and a host label), and proves the signing key.
2. The router answers `registered` with a Slack sign-in link. The link and its registration belong to that socket and last 10 minutes.
3. The person signs in to Slack. The router exchanges the code once, checks that Slack's verified workspace and person are on the allowlist, and seals the user token to the hub's encryption key at once. It keeps no plaintext token.
4. The sign-in page shows the host label and six words. The person types the words into setup, and the hub sends them as `code`.
5. The right code gets `paired` with the sealed token and a credential, and the router closes the socket. The hub reconnects with that credential. A newer pairing of the same person supersedes the older one on its first proved reconnect.

A code typed before the sign-in does not count. Five wrong codes, 10 minutes, a failed sign-in, or eviction end the registration, and the hub gets `code-refused` with `triesLeft: 0` before the router closes the socket. When the hub's socket closes, the registration ends without a frame. The router keeps at most 100 registrations. When another one starts, it ends the oldest one that has no finished sign-in; when every one has a finished sign-in, it refuses the new one.

The router checks the allowlist again on every reconnect: a hub whose person is no longer on it gets `re-pair`.

The router needs these settings: Slack's signing secret, the app's client id, client secret, and redirect URL, the user scopes, a credential key of at least 32 characters, and the allowlist (one workspace and its people). The deploy PR adds the start command, which reads them and refuses blank ones; `startRouter` itself does not check them.

Tests drive the real router in process. `test-hub.ts` is a test hub client, and `fake-slack.ts` sends signed events the way Slack does. A hub's own tests can use both. `startFakeSlackApi` in `fake-slack.ts` answers Slack's OAuth code exchange.
