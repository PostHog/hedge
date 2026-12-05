# Shared Slack router

One always-on server for a shared Hedge Slack app. It receives Slack's events over HTTP and passes each person's events to their own hub over a WebSocket. `hedge apply` does not install it.

- `POST /slack/events`: Slack's Request URL. The router checks Slack's signature, answers 200 at once, drops a retried `event_id`, and routes `reaction_added` and `app_mention` by the verified `team_id` and `event.user`.
- `/hub`: the hub's WebSocket. A hub proves its credential and signing key, gets `ready`, then gets its events, and acks each one.

The router keeps routes and buffers in memory only. A restart loses them. It logs counts once an hour, never the content of an event.

Tests drive the real router in process. `test-hub.ts` is a test hub client, and `fake-slack.ts` sends signed events the way Slack does. A hub's own tests can use both.
