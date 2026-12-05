# Shared Slack router

One always-on server for a shared Hedge Slack app. It receives Slack's events over HTTP and passes each person's events to their own hub over a WebSocket. `hedge apply` does not install it.

- `POST /slack/events`: Slack's Request URL. The router checks Slack's signature, answers 200 at once, drops a retried `event_id`, and routes `reaction_added` and `app_mention` by the verified `team_id` and `event.user`.
- `/hub`: the hub's WebSocket. A hub proves its credential and signing key within a minute of opening the socket, gets `ready`, then gets its events, and acks each one. The router takes at most 100 unproven sockets at once.

Delivery is at least once. The router sends an unacked event again when the hub reconnects, or to a newer pairing of the same person, so a hub acts on each event `id` once. Each person's buffer keeps the newest 200 events and at most 2 MiB, so a whole replay fits in the socket's 4 MiB send queue. A socket that drops a frame or overfills its queue is closed; its hub reconnects and gets the unacked events again.

The router keeps routes and buffers in memory only. A restart loses them. It writes no log.

Tests drive the real router in process. `test-hub.ts` is a test hub client, and `fake-slack.ts` sends signed events the way Slack does. A hub's own tests can use both.
