# Shared Slack router

One always-on server for a shared Hedge Slack app. It receives Slack's events over HTTP and passes each person's events to their own hub over a WebSocket. `hedge apply` does not install it.

- `POST /slack/events`: Slack's Request URL. The router checks Slack's signature, answers 200 at once, drops a retried `event_id`, and routes `reaction_added` and `app_mention` by the verified `team_id` and `event.user`.
- `/hub`: the hub's WebSocket. A hub proves its credential and signing key within a minute of opening the socket, gets `ready`, then gets its events, and acks each one. The router takes at most 100 unproven sockets at once.
- `GET /slack/oauth/callback`: the Slack app's redirect URL for pairing.

Delivery is at least once. The router sends an unacked event again when the hub reconnects, or to a newer pairing of the same person, so a hub acts on each event `id` once. Each person's buffer keeps the newest 200 events and at most 2 MiB, so a whole replay fits in the socket's 4 MiB send queue. Bun closes a socket that overfills its queue; its hub reconnects and gets the unacked events again.

The router keeps routes and buffers in memory only. A restart loses them. Once an hour it writes one JSON line of counts to stdout, never the content of an event:

- `received`: events per type, each `event_id` once;
- `retried`: event deliveries that Slack marks as a retry with an attempt number, and `duplicates`: deliveries of an `event_id` the router already has;
- `routed`: events put in a person's buffer, `replayed`: buffered events sent again, and `dropped`: events with no route, or pushed out of a full buffer after they were routed;
- `expired`: buffered events dropped because they were still unacked when the router checked their age, at 10 minutes or later;
- `slackRateLimited`: Slack's `app_rate_limited` notices and 429s from the sign-in exchange;
- `sourceLimited`: requests refused by the limit per source.

When the router stops, it writes the hours it has not written yet. The last one is marked `partial`, so an hour with a restart can have more than one line: add them up.

## Pairing

Setup pairs a hub with one person:

1. The hub opens `/hub`, sends `hello` with `register` (its signing key, its encryption key, and a host label), and proves the signing key.
2. The router answers `registered` with a Slack sign-in link. The link and its registration belong to that socket and last 10 minutes.
3. The person signs in to Slack. The router exchanges the code once, checks that Slack's verified workspace and person are on the allowlist and that Slack granted exactly the configured user scopes, and seals the user token to the hub's encryption key at once. It keeps no plaintext token.
4. The sign-in page shows the host label and six words. The person types the words into setup, and the hub sends them as `code`.
5. The right code gets `paired` with the sealed token and a credential, and the router closes the socket. The hub reconnects with that credential. A newer pairing of the same person supersedes the older one on its first proved reconnect.

A code typed before the sign-in does not count. Five wrong codes, 10 minutes, a failed sign-in, or eviction end the registration, and the hub gets `code-refused` with `triesLeft: 0` before the router closes the socket. A link opened after its 10 minutes ends its registration at once. When the hub's socket closes, the registration ends without a frame. The exchange with Slack gets 8 seconds, under Bun's 10-second idle timeout for the browser's request; a registration that ends during the exchange cancels it. The router keeps at most 100 registrations. When another one starts, it ends the oldest one with no sign-in under way or finished; when there is none, it refuses the new one.

The router checks the allowlist again on every reconnect: a hub whose person is no longer on it gets `re-pair`.

## Run it

`bun slack-router/main.ts` starts the router. `slack-router/Dockerfile` builds an image from the repo root: `docker build -f slack-router/Dockerfile .`. The router listens on `PORT` (8080) and `HOST` (0.0.0.0) and stops on SIGTERM. Every setting comes from the environment. The start command trims each value and each list entry, and stops with the names of the settings it refuses: a missing or blank one, an empty list entry, a credential key under 32 characters, a redirect URL that is not https, or a `PORT` that is not a port number. It never prints a value.

| Name | Holds | Secret |
| --- | --- | --- |
| `SLACK_SIGNING_SECRET` | The Slack app's signing secret | yes |
| `SLACK_CLIENT_ID` | The Slack app's client id | no |
| `SLACK_CLIENT_SECRET` | The Slack app's client secret | yes |
| `SLACK_REDIRECT_URI` | The public https URL of `/slack/oauth/callback`, as the Slack app lists it | no |
| `SLACK_USER_SCOPES` | The user scopes a person grants, comma-separated | no |
| `HEDGE_ROUTER_CREDENTIAL_KEY` | The key that signs hub credentials, 32 characters or more; a new key makes every hub run setup again | yes |
| `HEDGE_ROUTER_ALLOWED_TEAM` | The Slack workspace id whose people may sign in | no |
| `HEDGE_ROUTER_ALLOWED_USERS` | The Slack user ids that may sign in, comma-separated | no |
| `HEDGE_ROUTER_CLIENT_ADDRESS_HEADER` | Optional. The header in which the host's proxy appends the caller's address, such as `X-Forwarded-For`. The router takes its last entry, and refuses to start on a value that is not a header name. Without it, the router uses the connection's address. | no |

Run one replica: routes, buffers and registrations live in its memory. The image runs as user `bun` (uid 1000). The host must keep query strings out of its logs, since the Slack callback carries the sign-in code.

The router limits requests per source: 60 a minute to `/hub` and 20 a minute to `/slack/oauth/callback`, then 429 with `Retry-After: 60`. Behind a proxy, set `HEDGE_ROUTER_CLIENT_ADDRESS_HEADER` to the header that proxy appends the caller's address to, and let only that proxy reach the router's port: set `HOST=127.0.0.1` when the proxy runs on the same machine, and publish a container's port to the proxy only. Many hubs behind one NAT address share its limit, so after a restart some of them reconnect a minute later. The router counts 10,000 sources a minute; past that, every new source in that minute shares one limit per path. The minutes run on the time the router has seen pass, so a clock correction neither ends one early nor stretches it.

The router sends a WebSocket ping on every hub socket every 30 seconds, so a proxy that cuts idle connections after a minute or more keeps them open. Bun closes a socket that answers nothing for 120 seconds. A restart or a deploy drops every socket and every buffered event; a hub reconnects with jittered backoff.

A host that builds on each push should track a release branch that only a reviewed pull request moves, never `main`. The image builds from the repository root with `slack-router/Dockerfile`.

Tests drive the real router in process. `test-hub.ts` is a test hub client, and `fake-slack.ts` sends signed events the way Slack does. A hub's own tests can use both. `startFakeSlackApi` in `fake-slack.ts` answers Slack's OAuth code exchange. `test-router-process.ts` runs a router in its own process against a fake Slack API, so a test can read everything that process writes to stdout and stderr.
