# Shared Slack router

One always-on server for a shared Hedge Slack app. It receives Slack's events over HTTP and passes each person's events to their own hub over a WebSocket. `hedge apply` does not install it.

- `POST /slack/events`: Slack's Request URL. The router checks Slack's signature, answers 200 at once, drops an event from another workspace, by a Slack Connect actor from another workspace, or by a bot before anything else, drops a retried `event_id`, and routes `reaction_added` and `app_mention` by the verified `team_id` and `event.user`.
- `/hub`: the hub's WebSocket. A hub proves its credential and signing key within a minute of opening the socket, gets `ready` with `claims: true`, then gets its events, and acks each one. Before a hub starts a thread from an event, it sends `claim` with the event's `id`. The router answers `claimed` with `granted: true` only when the claim comes from the socket that holds the person's route, for an event it routed to that person in the last hour, and it stores the claim as a mark of that pairing's generation for 25 hours. The same generation's claim of the same `id` is granted again, also after a restart; any other claim gets `granted: false`. A hub claims one event at a time: a claim sent while its last one waits gets `granted: false` at once, and one sent while the database still runs its last claim after the 5 seconds fails at once as below. A mark stays once the database stores it, also when the claim's answer is lost or comes too late: the same generation's next claim of the event is granted, and a newer pairing's claim of the replay is refused. When a takeover and a database fault meet in one claim, that event is lost, never started twice. The event stays in the buffer until the hub acks it. When the database fails or does not answer within 5 seconds of the claim, a hub that sent `writes: true` in its `hello` gets `granted: false` with `retryable: true`, and an older hub's socket closes with 1011, so it reconnects and gets the event again. The router takes at most 100 unproven sockets at once, and a socket whose reconnect waits on the database counts as unproven.
- `GET /slack/oauth/callback`: the Slack app's redirect URL for pairing.

Delivery is at least once. The router sends an unacked event again when the hub reconnects, or to a newer pairing of the same person, so a hub acts on each event `id` once. A claim makes the start once across hubs: no other generation is granted a claimed event. Each person's buffer keeps the newest 200 events and at most 2 MiB, so a whole replay fits in the socket's 4 MiB send queue. Bun closes a socket that overfills its queue; its hub reconnects and gets the unacked events again.

The router keeps routes, buffers and the events it delivered in the last hour in memory, and a restart loses them. Its database at `DATABASE_URL` keeps, per person, the newest generation that connected, and each claim's mark for 25 hours: the workspace, person, channel, message timestamp and thread of the marked message, never its text and never a token. A reconnect stores its generation in one statement that only raises it, so a credential older than one that connected gets `superseded`, also after a restart, and a reconnect that the database cannot answer closes with 1011 and no `re-pair` or `superseded`. While a newer generation's reconnect waits on the database, the connected older hub gets no new events, its acks are ignored, and its claims fail as below; events that arrive meanwhile wait in the buffer for the next hub that attaches. A generation the database stores supersedes the older hub's socket even when its own socket closed, or ran out of its 5 seconds, before the database answered. When the database fails a newer generation's reconnect, or does not answer it within 5 seconds, the router closes the older hub's socket with 1011 and, for the next 5 seconds, ends every older generation's reconnect with 1011 too, so each proves itself again once the newer write can no longer commit. Meanwhile its events wait in the buffer. The database ends each of the router's statements after 5 seconds. A reconnect whose answer comes after its proof minute closes with 1008. A pairing stores the generation it issues before it sends the credential, so a later pairing of the person gets a higher one, also after a restart with the clock set back; when the database cannot store it, the hub's socket closes with 1011. A pairing after a restart gets a generation above every stored one. A mark sweep starts only once the last one ended. Once an hour it writes one JSON line of counts to stdout, never the content of an event:

- `received`: events per type, each `event_id` once;
- `retried`: event deliveries from this workspace that Slack marks as a retry with an attempt number, and `duplicates`: deliveries of an `event_id` the router already has;
- `routed`: events put in a person's buffer, `replayed`: buffered events sent again, and `dropped`: events with no route, or pushed out of a full buffer after they were routed;
- `expired`: buffered events dropped because they were still unacked when the router checked their age, at 10 minutes or later;
- `slackRateLimited`: Slack's `app_rate_limited` notices and 429s from the sign-in exchange;
- `sourceLimited`: requests refused by the limit per source;
- `storeFailed`: database calls that failed or did not answer within 5 seconds, and hourly mark sweeps that failed;
- `signIns`: sign-ins by how they ended: `signedIn` (the page showed the six words), `paired` (the router took the hub's six words and sent its credential, which a hub that just disconnected may not get), `declined` (Slack sent no code), `slackBusy`, `slackSlow`, `slackUnconfirmed` (the exchange gave no confirmed grant: Slack refused the code, or the router could not reach Slack or read its answer), `notAllowed`, `otherScopes`, and `unsealable`. One sign-in can count `signedIn` in one hour and `paired` in the next. Hours with failures and neither `signedIn` nor `paired` can mean that no one can pair, but people who decline give the same counts: sign in once yourself before you call it an outage.

When the router stops, it writes the hours it has not written yet. The last one is marked `partial`, so an hour with a restart can have more than one line: add them up.

## Pairing

Setup pairs a hub with one person:

1. The hub opens `/hub`, sends `hello` with `register` (its signing key, its encryption key, and a host label), and proves the signing key.
2. The router answers `registered` with a Slack sign-in link. The link and its registration belong to that socket and last 10 minutes.
3. The person signs in to Slack. The router exchanges the code once, checks that Slack's verified workspace and person are on the allowlist and that Slack granted exactly the user scopes in `scopes.ts`, which is `reactions:read` alone, and seals the user token to the hub's encryption key at once. It keeps no plaintext token.
4. The sign-in page shows the host label and six words. The person pastes the words into the card their agent opened, or types them at the `hedge slack-trigger pair` prompt, and the hub sends them as `code`.
5. The right code gets `paired` with the sealed token and a credential, and the router closes the socket. The hub reconnects with that credential. A newer pairing of the same person supersedes the older one on its first proved reconnect.

A code typed before the sign-in does not count: the hub gets `code-refused` with `pending: true` and the same `triesLeft`. Five wrong codes, 10 minutes, a failed sign-in, or eviction end the registration, and the hub gets `code-refused` with `triesLeft: 0` before the router closes the socket. After a failed sign-in, that frame also names the cause in `ended`: `declined`, `slackBusy`, `slackSlow`, `slackUnconfirmed`, `notAllowed`, `otherScopes`, or `unsealable`, the same names as the `signIns` counts. The sign-in page shows the person the same cause and the one next step. A link opened after its 10 minutes ends its registration at once. When the hub's socket closes, the registration ends without a frame. The exchange with Slack gets 8 seconds, under Bun's 10-second idle timeout for the browser's request; a registration that ends during the exchange cancels it. The router keeps at most 100 registrations. When another one starts, it ends the oldest one with no sign-in under way or finished; when there is none, it refuses the new one.

The router checks the allowlist again on every reconnect: a hub whose person is no longer on it gets `re-pair`.

## Run it

`bun slack-router/main.ts` starts the router. The folder is its own package with its own lockfile: it imports nothing from the rest of the repository, so a copy of the folder alone installs, typechecks and tests with `bun install`, `bun run typecheck` and `bun run test`, and `docker build slack-router` builds its image from the folder alone. CI checks both on every pull request that touches it. The router listens on `PORT` (8080) and `HOST` (0.0.0.0) and stops on SIGTERM. Every setting comes from the environment. The start command trims each value and each list entry, and stops with the names of the settings it refuses: a missing or blank one, an empty list entry, a credential key under 32 characters, a redirect URL that is not https, a `DATABASE_URL` of another kind, or a `PORT` that is not a port number. It never prints a value.

| Name | Holds | Secret |
| --- | --- | --- |
| `SLACK_SIGNING_SECRET` | The Slack app's signing secret | yes |
| `SLACK_CLIENT_ID` | The Slack app's client id | no |
| `SLACK_CLIENT_SECRET` | The Slack app's client secret | yes |
| `SLACK_REDIRECT_URI` | The public https URL of `/slack/oauth/callback`, as the Slack app lists it | no |
| `HEDGE_ROUTER_CREDENTIAL_KEY` | The key that signs hub credentials, 32 characters or more; a new key makes every hub run setup again | yes |
| `HEDGE_ROUTER_ALLOWED_TEAM` | The Slack workspace id whose people may sign in | no |
| `HEDGE_ROUTER_ALLOWED_USERS` | The Slack user ids that may sign in, comma-separated | no |
| `DATABASE_URL` | The router's database: `postgres://` or `postgresql://` for a Postgres server, `sqlite://<absolute path>` for a file, or `:memory:` for a throwaway run that keeps nothing across a restart. The router refuses to start without it, and when the database does not answer at start | yes |
| `HEDGE_ROUTER_CLIENT_ADDRESS_HEADER` | Optional. The header in which the host's proxy appends the caller's address, such as `X-Forwarded-For`. The router takes its last entry, and refuses to start on a value that is not a header name. Without it, the router uses the connection's address. | no |

Run one replica: routes, buffers, delivered events and registrations live in its memory. On a deploy, stop the old router before the new one starts: a router knows only the routes and events in its own memory, so Slack's events that reach the other one go to no hub. The image runs as uid 1000, the `bun` user of its base image, and names it by number, so a host that runs only non-root images, such as HostHog, can check it. The host must keep query strings out of its logs, since the Slack callback carries the sign-in code.

The router limits requests per source: 60 a minute to `/hub` and 20 a minute to `/slack/oauth/callback`, then 429 with `Retry-After: 60`. Behind a proxy, set `HEDGE_ROUTER_CLIENT_ADDRESS_HEADER` to the header that proxy appends the caller's address to, and let only that proxy reach the router's port: for a router that runs as a plain process on the proxy's machine, set `HOST=127.0.0.1`; in a container, keep `HOST` at 0.0.0.0 and publish the port on `127.0.0.1` only, as below. Many hubs behind one NAT address share its limit, so after a restart some of them reconnect a minute later. The router counts 10,000 sources a minute; past that, every new source in that minute shares one limit per path. The minutes run on a monotonic clock, so a correction of the wall clock neither ends one early nor stretches it.

The router sends a WebSocket ping on every hub socket every 30 seconds, so a proxy that cuts idle connections after a minute or more keeps them open. Bun closes a socket that answers nothing for 120 seconds. A restart or a deploy drops every socket and every buffered event; a hub reconnects with jittered backoff.

A host that builds on each push should track a release branch that only a reviewed pull request moves, never `main`. The image builds from the `slack-router` folder with its `Dockerfile`.

## Host it yourself

1. Make the Slack app. Run `bun slack-router/manifest.ts https://<router host>`, with the public https origin of your router. It prints the app's manifest: Slack's events go to `/slack/events`, the sign-in returns to `/slack/oauth/callback`, a mention comes as a bot event and a reaction as a user event. On [Slack's app page](https://api.slack.com/apps), choose **Create New App**, then **From a manifest**, and paste it. Install the app to the workspace once, so its bot hears mentions. Each person grants `reactions:read` when they pair their hub, and nothing else: a router that could post or react as a person could fake their marks, so the hub refuses a sign-in link or a pairing that asks for more.
2. Set the environment from the table above. Take `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` from the app's **Basic Information** page. `SLACK_REDIRECT_URI` is `https://<router host>/slack/oauth/callback`. Make the credential key once, such as with `openssl rand -base64 48`, and keep it: a new key makes every hub pair again. Set `HEDGE_ROUTER_CLIENT_ADDRESS_HEADER` to the header your proxy appends the caller's address to, such as `X-Forwarded-For`. Set `DATABASE_URL=sqlite:///data/router.db` for the volume in the run command below, or to your Postgres server. Keep the settings in a file only you can read, outside any Git checkout, so no commit can take the secrets with it: such as `/etc/hedge-slack-router/router.env` with mode 600.
3. Run the image. Each release tag `slack-router-v<major>.<minor>.<patch>` on a commit on `main` publishes `ghcr.io/posthog/hedge-slack-router:<version>` for amd64 and arm64, and the same image as `sha-<commit>`, once the pushed image passed its checks on both. Until a package admin makes the package public, pulling it needs a GitHub login with access to it; build the image yourself instead, as below. Use Docker Engine 28 or later: older releases let other hosts on the local network reach a port published on `127.0.0.1`, and a caller that skips the proxy can claim any address in the forwarded header. Give the router a network of its own, so no other container reaches its port and claims an address in the forwarded header:

   ```sh
   docker network create hedge-slack-router
   sudo install -d -o 1000 -g 1000 -m 700 /var/lib/hedge-slack-router
   docker run --detach --name hedge-slack-router --restart unless-stopped \
     --network hedge-slack-router --env-file /etc/hedge-slack-router/router.env --publish 127.0.0.1:8080:8080 \
     --volume /var/lib/hedge-slack-router:/data \
     ghcr.io/posthog/hedge-slack-router:<version>
   ```

   When the proxy runs in a container too, attach it alone to that network. The container reads its settings file when it starts: after a change, stop it with `docker stop hedge-slack-router`, so it writes its last counts line, save `docker logs hedge-slack-router` when you keep the counts, then `docker rm hedge-slack-router`, and run it again. To build the image yourself instead, check out the release tag and run `docker build --tag ghcr.io/posthog/hedge-slack-router:<version> slack-router`: the run command above then starts that local image.
4. Put a TLS proxy in front, on the router host's origin, and pass three paths to port 8080:
   - `POST /slack/events` for Slack's events;
   - `GET /slack/oauth/callback` for the sign-in;
   - `/hub` for each hub's WebSocket: the proxy must pass the upgrade, and keep a socket open through the router's ping every 30 seconds.

   The proxy must append the caller's address to the header that `HEDGE_ROUTER_CLIENT_ADDRESS_HEADER` names, and keep query strings out of its logs.
5. Verify Slack's Request URL. On the app's **Event Subscriptions** page in Slack, verify `https://<router host>/slack/events`: Slack sends a signed challenge, and the router answers it. Slack sends no event until the URL is verified.
6. Invite the bot to each channel where people mention it, such as with `/invite @Hedge`: Slack sends a mention only from a channel the bot is in. Reactions need no invite.
7. Point each hub at the router: `hedge set slack.router=https://<router host>`, then `hedge slack-trigger pair` pairs it. Add each person's Slack user id to `HEDGE_ROUTER_ALLOWED_USERS` first. Pairing needs a Hedge engine with the `pair` command: an engine on the `track` channel gets it with `hedge update`, and one on the release channel waits for the first release that holds it. `hedge slack-trigger setup` makes a person's own app and never pairs with the router.

Tests drive the real router in process. `test-hub.ts` is a test hub client, and `fake-slack.ts` sends signed events the way Slack does. A hub's own tests can use both. `startFakeSlackApi` in `fake-slack.ts` answers Slack's OAuth code exchange. `test-router-process.ts` runs a router in its own process against a fake Slack API, so a test can read everything that process writes to stdout and stderr.
