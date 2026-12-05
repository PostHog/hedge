# Shared Slack router

One always-on server for a shared Hedge Slack app. It receives Slack's events over HTTP and passes each person's events to their own hub over a WebSocket. `hedge apply` does not install it.

- `POST /slack/events`: Slack's Request URL. The router checks Slack's signature, answers 200 at once, drops a retried `event_id`, and routes `reaction_added` and `app_mention` by the verified `team_id` and `event.user`.
- `/hub`: the hub's WebSocket. A hub proves its credential and signing key within a minute of opening the socket, gets `ready`, then gets its events, and acks each one. The router takes at most 100 unproven sockets at once.

Delivery is at least once. The router sends an unacked event again when the hub reconnects, or to a newer pairing of the same person, so a hub acts on each event `id` once. The router sends a hub's events as fast as its socket drains, and closes a socket that drops a frame; its hub reconnects and gets the event again. Intake never writes the log; the minute sweep does, and a failing log never stops it.

The router keeps routes and buffers in memory only. A restart loses them. It logs counts once an hour, never the content of an event: events received per type, Slack's retries, routed, replayed, dropped at intake or past the 200-event buffer, expired after 10 minutes unacked, and Slack's rate-limit notices.

Tests drive the real router in process. `test-hub.ts` is a test hub client, and `fake-slack.ts` sends signed events the way Slack does. A hub's own tests can use both.
