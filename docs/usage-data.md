# Usage data

Hedge sends a small set of usage events to one PostHog project that the
Hedge team owns. The team uses them to see how many people find Hedge, set
it up, and keep using it. This page lists every event and every field.
When Hedge starts to send a new event or field, this page changes in the
same pull request.

## The Hedge site

The [Hedge site](https://posthog.github.io/hedge/) loads posthog-js,
PostHog's JavaScript library, from `us-assets.i.posthog.com`, and sends its
events to `us.i.posthog.com`. Only pages under `posthog.github.io/hedge/`
send: a copy that you build and open yourself, a team build on another
host, or a preview outside the `/hedge/` path sends nothing.

- Each page load gets a new random ID, the page-load ID. The site keeps it
  in memory only. It sets no cookie, and posthog-js writes nothing to local
  or session storage, so the ID ends when the page closes or you go to
  another page. The project can still see that events come from the same
  IP address, user agent, and referrer, so do not count on the ID alone to
  keep two page loads apart.
- It makes no person profile and records no session.
- It captures no clicks, form fields, or text on its own. It sends only the
  events below.

The site itself keeps two values in your browser, and no event sends
either of them. The Packs page keeps the packs you select in session
storage under `hedge-packs`, so a reload keeps them. The theme button keeps
your light or dark choice in local storage under `hedge-theme`. When you
click Open in T3 Code, the prompt goes to `app.t3.codes` in the link, as
the page shows it.

The site loads no PostHog code and sends nothing, not even a click that
happens before the page finishes loading, when any of these is true:

- Your browser sends Global Privacy Control.
- Your browser sends Do Not Track, in any of the places browsers put it.
- You opted out of PostHog on this site before, so local storage or a
  cookie holds PostHog's opt-out entry for the Hedge project.

### Events

| Event | When | Fields |
| --- | --- | --- |
| `$pageview` | A page of the site loads, `/slack/` too. | Only the fields every event carries. |
| `get_started_clicked` | You click a Get started link. | `place`: where the link is. `header` is the top bar, `hero` is the first screen of the home page, `closing` is the last band of the home page, `packs` is the top of the Packs page, `packs-tray` is the empty prompt tray of the Packs page, `learn` is the last band of the lessons page, `lesson-rail` and `lesson-end` are the side and the end of a lesson, `faq` is the last band of the FAQ page, and `footer` is the bottom of a page. |
| `slack_pair_opened` | On `/slack/`, you click Open in T3 Code for the pair prompt. | `place`: `slack`. |
| `slack_pack_clicked` | On `/slack/`, you click the link to set up the Slack pack. | `place`: `slack`. |
| `install_clicked` | On `/slack/`, you click Install Hedge. | `place`: `slack`. |
| `prompt_copied` | The page copies a prompt or line to your clipboard. | `prompt`: which text you copied. `start` is the start prompt on Get started, `by-hand` is the Linux VM line on Get started, `install` is the prompt on the Packs page, `pair` is the pair prompt on `/slack/`, and `source`, `share`, `readme`, and `author` are the prompts and lines on the Extend page. |

### Fields every event carries

When posthog-js sends an event, it adds these fields:

- The page address, its host, path, and title, and the address and domain
  of the page you came from, when there is one. Before an event leaves the
  browser, the site removes the fragment and every query field but the five
  campaign tags below from each address, so a field such as `repo` or `ref`
  on `/extend/` is never sent. When you came from a search engine, the
  event names the engine but not the words you searched for.
- The campaign tags of the address, when it has them, each as its own
  field: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`,
  `utm_term`, and ad click IDs such as `gclid`. The Hedge Slack app links
  to `/slack/` with tags such as `utm_source=slack` and
  `utm_content=intro`, `home`, or `reply`.
- Your browser's user agent: your browser and its version, your operating
  system, and your device type.
- The size of your screen and of the browser window.
- The language of your browser, your time zone, and its offset from UTC.
- The page-load ID, and random IDs for the session, the browser window, and
  the event. posthog-js keeps them in memory only, so they end with the
  page.
- The name, version, and settings of posthog-js, and how long it took to
  start.
- The time of the event.

### A click before posthog-js loads

posthog-js loads after the page. When you click a tracked link or copy a
prompt before it has loaded, the site does not wait for it, because the
page you go to would drop the event. It sends the event itself, once, to
`us.i.posthog.com/e/` with `navigator.sendBeacon`. When the browser refuses
the beacon, it sends the same event with `fetch` and `keepalive`, which
lets the browser try to finish the request after the page closes. Both are
best effort: when you are offline, or the browser is over its limit for
such requests, the event can still be lost. posthog-js does not send that
event again. Such an event carries only these fields:

- `place` or `prompt`, as the table shows.
- `distinct_id`: the page-load ID.
- `$current_url`: the page address with only its campaign tags, and no
  other query field or fragment.
- `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, and
  `utm_term`: each campaign tag that the address has, as its own field.
- `$host` and `$pathname`: the host and path of the page.
- `$referrer`: the address of the page you came from, only when there is
  one, cleaned the same way.
- `$lib`: `hedge-site`.
- `$process_person_profile`: `false`, so PostHog makes no person profile.
- `timestamp`: the time of the click.

When you leave a page before posthog-js loads, that page sends no
`$pageview`.

### What every request carries

Each request also carries what any web request carries: your IP address,
and your browser's user agent and language in the request headers. PostHog
keeps the IP address with the event, and uses it to add your country,
region, city, postal code, time zone, and an approximate location to the
event.

## The shared Slack router

The shared Slack router, which the Hedge team runs for the Hedge Slack app,
sends one event an hour to `us.i.posthog.com/batch/`. It counts how many
people pair the app and use it. It sends totals only: no event names a
workspace, a person, a channel, or a message. A router that you host
yourself sends nothing unless you set `HEDGE_ROUTER_POSTHOG_KEY`.

| Event | When | Fields |
| --- | --- | --- |
| `slack router hour` | Once an hour while the router runs. | `observed_at`, `pairedPeople`, `firstMarkedPeople`, `markedPeople1d`, `markedPeople7d`, `connectedHubs`. |

- `distinct_id`: `hedge-slack-router`, the same for every event.
- `$lib`: `hedge-router`.
- `$process_person_profile`: `false`, so PostHog makes no person profile.
- `observed_at`: when the router counted.
- `pairedPeople`: people whose hub the router confirmed at least once. A
  person whose pairing is revoked still counts. A person revoked before
  their hub ever connected counts too, since a revocation raises their
  generation the same way.
- `firstMarkedPeople`: of them, people whose hub marked a Slack message at
  least once.
- `markedPeople1d` and `markedPeople7d`: of them, people whose hub marked a
  message in the last 24 hours or 7 days.
- `connectedHubs`: hubs connected to the router when it counted.

To count these, the router keeps two times for each paired person in its
own database: when their hub first marked a message, and when it last did,
at most once an hour. It sends neither time.

## Coming next

Hedge sends none of these yet. Each one is a tracked follow-up, and this
page lists its fields when it ships.

**Install events.** These are opt-in: the Hedge CLI sends none of them until
you agree to share usage.

- Setup started, and setup finished.
- The first build.
- A pack added or removed.
- A machine added.
- `hedge doctor` failed.
- A daily heartbeat from each machine.

Each event carries an anonymous install ID: a random ID that Hedge makes on
the machine. It is not your GitHub login, your email, or the name of the
machine. To turn the events off, run `hedge set base.shareUsage=off`, or set
`DO_NOT_TRACK=1` in your environment.

**`hedge feedback`.** This command sends a message that you write to the
Hedge team. It shows you each message first and sends it only after you
confirm it.
