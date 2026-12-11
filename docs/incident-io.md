# Page you through incident.io

The incident.io pack lets an agent page you, and only you. Use it when an
agent watches a risky production change for you: you name a tripwire, such
as an error rate or a lag, and the agent pages you when it fires, so you can
undo the change. Nobody on the on-call rotation is paged, and no incident is
declared.

`hedge page` sends one alert event to your own incident.io HTTP alert
source. The alert route on that source escalates to your user directly.

**The route is the only thing that limits the page to you.** The command
knows no people. When someone changes the route, `hedge page` pages whoever
the route names. Check the route before you rely on it.

The workflow, `page-owner`, starts on with the pack. Turn it on with
`hedge packs --add incident-io`. Its
[setup note](../packs/incident-io/SETUP.md) walks through the incident.io
side. While the workflow is off, `hedge page` refuses to send, and the
saved source stays. Each machine's own copy of your profile decides. To
stop all pages at once, turn the workflow off, then run `hedge update` on
each machine. Otherwise each machine takes the change at its next
`hedge update`.

## Send and withdraw a page

```sh
hedge page --key checkout-rollout-errors \
  --title "Checkout rollout: errors over the tripwire" \
  --description "Undo: switch the rollout flag off. The panel is in the link." \
  --source-url "https://dashboards.example/checkout"

hedge page --key checkout-rollout-errors --resolve
```

- `--key` is the deduplication key, and it is required. incident.io treats
  events with the same key as one alert, so a retry never pages twice. Use
  one key for each tripwire.
- `--resolve` sends status `resolved` for the key. The route's auto-cancel
  withdraws the page.
- A value that starts with a dash goes after an equals sign, such as
  `--description="-5% errors"`. Without it, `hedge page` refuses the value, so
  a flag such as `--dry-run` is never taken as text.
- `--dry-run` checks the input and the saved source, prints the event with
  the token hidden, and sends nothing.

The command prints the HTTP status and incident.io's `status`, `message`,
and `errors`. Any 2xx answer means incident.io accepted the event. The live
API answers `202` with status `accepted`, not the `success` that its docs
show. The exit code is 0 when incident.io accepted the event, 1 when it did
not, when the source is not set up, or when the workflow is off, and 2 on wrong input. How urgently your phone rings comes
from your own notification rules in the incident.io app.

## Where the token lives

`hedge page setup <source URL> < <token file>` saves the URL and the token
in the pack's secret store, `~/.config/hedge/secrets/incident-io/source`,
which only you can read. Hedge refuses a secret file that other users can
read, or that is a link. `hedge page` also
refuses a saved URL that is not
`https://api.incident.io/v2/alert_events/http/<id>`. Plain `http` to a
loopback address is allowed too, for tests against a fake incident.io on the
same machine.

The command sends the token from inside its own process, so it is never on
a command line that `ps` shows. It never prints the token, the URL, or the
source id, also not in an error that incident.io sends back.

## With a hub

`hedge page` runs on the machine where you type it, so a page goes out also
when the hub is down or SSH cannot reach it. Save the source on the hub with
`hedge page setup`. A node, or a Mac on a profile with a hub, that holds no
valid source copies the hub's at its next `hedge apply`:

- Apply runs `hedge hub-secret incident-io/source` on the hub over SSH and
  reads its answer without printing it.
- It saves the answer only when the whole source is valid and points at
  `https://api.incident.io`, so a loopback source on the hub is never
  copied. A node's own loopback source, which tests use, counts as no valid
  source: its next `hedge apply` replaces it with the hub's `https` source,
  and a test page there then reaches incident.io. When the copy fails, it
  keeps what the machine has, and its finding names only why, such as the
  exit code.
- On the hub, `hedge hub-secret` refuses to print to a terminal. Hedge's
  secret guard refuses an agent call of it.

Hedge does not rotate the token on its own. To install a new one, run
`hedge page setup` on each machine, or run it on the hub and delete a
machine's saved source, so that its next `hedge apply` copies the hub's.

## Risks

- **The alert is visible.** Each event shows in your organization's alert
  list in incident.io, where anyone with access sees its title and
  description. Keep customer data and internal numbers out of them.
- **On-call insights.** A page can count in incident.io's on-call insights
  and reports for you.
- **Slack.** A route or a source that posts to a Slack channel announces
  every page. Check that neither does.
- **The token can page you.** Anyone with the token can page you. To revoke
  it, rotate or delete the alert source in incident.io.
- **Every machine of yours holds the token.** With a hub, each machine that
  runs `hedge apply` copies the source into its own secret store. Any
  machine that reaches the hub over SSH can copy it. That is the same trust
  as the hub's other services.

## What the pack does not use

- **The Escalations API** (`POST /v2/escalations` with `user_ids`) could page
  a user without a route. It needs an API key with the right to escalate,
  and that key can page anyone in the organization. An alert source token
  can only send events to its own source, and the route decides the rest.
- **The incident.io MCP server** gives an agent the same wide key, with
  every other tool on top. The pack keeps the agent's reach to one source.

## Sources

- [Create an alert event](https://docs.incident.io/api-reference/alert-events-v2/create)
- [Custom HTTP alert sources](https://docs.incident.io/alerts/custom-http-sources)
- [Escalations from alerts](https://docs.incident.io/alerts/escalations-from-alerts)
- [Who is on call](https://docs.incident.io/on-call/determining-on-call)
- [Notifications](https://docs.incident.io/on-call/notifications) and
  [iOS notifications](https://docs.incident.io/on-call/ios-notifications)
- [Seat types](https://docs.incident.io/admin/seat-types)
