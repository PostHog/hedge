# Usage data

Hedge sends a small set of usage events to one PostHog project that the
Hedge team owns: the Hedge site sends some, and the `hedge` command sends
some when you agree. The team uses them to see how many people find Hedge, set
it up, and keep using it. This page lists every event and every field.
When Hedge starts to send a new event or field, this page changes in the
same pull request.

## The Hedge site

The [Hedge site](https://posthog.github.io/hedge/) loads posthog-js,
PostHog's JavaScript library, from `us-assets.i.posthog.com`, and sends its
events to `us.i.posthog.com`. Only pages under `posthog.github.io/hedge/`
send: a copy that you build and open yourself, a team build on another
host, or a preview outside the `/hedge/` path sends nothing.

- Each page load gets a new random ID, the page-load ID, such as
  `hv-3f9a2c7d1b8e`. Until you allow the visit code below, the site keeps
  it in memory only. It sets no cookie, and posthog-js writes nothing to
  local or session storage, so the ID ends when the page closes or you go
  to another page. The project can still see that events come from the same
  IP address, user agent, and referrer, so do not count on the ID alone to
  keep two page loads apart.
- It makes no person profile and records no session.
- It captures no clicks, form fields, or text on its own. It sends only the
  events below.

The site itself keeps two values in your browser, and no event sends
either of them. The Packs page keeps the packs you select in session
storage under `hedge-packs`, so a reload keeps them. The theme button keeps
your light or dark choice in local storage under `hedge-theme`. The visit
banner keeps your answer in local storage under `hedge-visit`, as the next
section says. When you
click Open in T3 Code, the prompt goes to `app.t3.codes` in the link, as
the page shows it.

### The visit code

On your first visit, a banner asks: "May we keep a random visit code in
this browser, so we can see which page led to your install?"

- **Allow** keeps the page-load ID in local storage under `hedge-visit`,
  as the visit code. Each later page load uses it as its ID, so the Hedge
  team sees your visits as one. The start prompt on Get started gains the
  line `- Visit code: hv-…`. When you share usage, `hedge setup` links the
  code to its install ID, as [A visit code from the Hedge
  site](#a-visit-code-from-the-hedge-site) says. Delete the prompt line to
  keep the install unlinked.
- **No thanks** keeps `no` under `hedge-visit`, so the banner does not ask
  again. Each page load gets a new ID, as before, and the prompt has no
  code.
- Until you answer, nothing is kept, and the prompt has no code.
- No other prompt carries the code. With Do Not Track or Global Privacy
  Control, or on any host but `posthog.github.io/hedge/`, the banner does
  not show, and a stored code never reaches a prompt.
- Clear the site's local storage in your browser to take the answer back.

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
- The page-load ID, or the visit code once you allow it, and random IDs for
  the session, the browser window, and the event. posthog-js keeps them in
  memory only, so they end with the page. Only the site keeps the visit
  code, under `hedge-visit`.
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

## The Hedge CLI

The `hedge` command sends events only when you agree to share usage with
the Hedge team. Until you answer, and after you say no, it sends nothing.

### Your answer

- `hedge setup` asks once, in its first step: "Share anonymous usage with
  the Hedge team?" No answer is chosen for you. Press ↵ to decide later:
  Hedge shares nothing and asks again at the next `hedge setup`. When an
  agent sets Hedge up in a chat, it asks you with its question tool and
  passes your answer as `--share-usage on` or `--share-usage off`. When
  you skip it there, the next agent session asks you once more.
- On a machine that ran Hedge before this question existed, the first new
  agent session asks you once, with the agent's question tool. When you
  skip it, Hedge does not ask again on its own.
- Change your answer at any time with `hedge share-usage on` or
  `hedge share-usage off`. `hedge share-usage` prints the answer. `off`
  also deletes the events that wait to be sent.
- When `DO_NOT_TRACK` is set to `1` or `true` in the environment of
  `hedge setup` or `hedge share-usage`, Hedge saves the answer as off. The
  scheduled jobs do not see your shell's environment, so the saved answer
  is what keeps them quiet. A Mac does not pass `DO_NOT_TRACK` to a setup
  that runs on the hub over SSH: answer no to the question there.
- Hedge asks and reports only on the hub, or on a machine without a hub. A
  node beside the hub never asks and never sends.
- This is apart from the Usage events workflow, which sends command counts
  to an analytics project that you name. Sharing usage sends to the Hedge
  team's project.

### The install ID

When you first say yes, Hedge makes a random ID, the install ID, and keeps
it next to your answer in `~/.local/state/hedge/install.json` on the
machine. It is not your GitHub login, your email, or the name of the
machine, and it never goes into your profile repo. Every event from the
machine carries it, so the Hedge team can count installs, not people: a
rebuilt hub or a second profile counts again. Saying no and later yes keeps
the same ID.

### A visit code from the Hedge site

The Hedge site can put a random visit code, such as `hv-3f9a2c7d1b8e`, into
its setup prompt. The agent passes it to `hedge setup` as `--visit`. When
you share usage, setup sends one `$identify` event that links the install
ID to the visit code, so the Hedge team sees which visit of the site led to
the install. It is the only event that lets PostHog make a person profile,
and that profile holds no name, email, or other trait: only the two random
IDs. Setup sends it in each run that has a code, and PostHog links the
same two IDs only once. It never sends it when you do not share. Setup takes only a code of that exact form, so no other text can
reach the link.

### Events

| Event | When | Fields |
| --- | --- | --- |
| `hedge setup started` | Right after you say yes in `hedge setup`, or when a later `hedge setup` starts. A setup that resumes after a stop or a pause sends no second one. | Only the fields every CLI event carries, without `posthog_team_pack`, since setup can turn on the team pack after this. |
| `hedge setup finished` | `hedge setup` ends with every step done. | `packs`: the packs the machine uses. `duration_s`: the seconds since the run's `hedge setup started`. |
| `hedge setup failed` | A setup step stops with an error. A setup that stops for an answer it still needs, or that you stop, sends none. | `step`: what kind of step failed: `profile`, `signin`, `devbox`, `packs`, `apply`, or `other`. Never the step's own name, since that can hold a host name or a pack name. |
| `hedge heartbeat` | Once a day per UTC date, from the `usage-heartbeat` job of the Usage heartbeat workflow, between 00:00 and 05:59 UTC. | `packs`: the packs the machine uses. `slack_paired`: whether the Slack pack is on and paired with the shared Hedge Slack app. `nodes`: how many nodes the profile names beside the hub, a count only, never their names. `active`: whether a person or an agent ran a `hedge` command on the machine in the last 24 hours. |
| `$identify` | `hedge setup` runs with `--visit`, in each run. | `$anon_distinct_id`: the visit code. It carries no `posthog_team_pack` and no `$process_person_profile`. |

`packs` lists the name of each pack that comes with Hedge itself, such as
`base` or `slack`. Every pack from another source, such as a team pack or
your own, counts as one entry, `custom`.

`active` comes from a time stamp that Hedge writes when a `hedge` command
starts, at most once an hour. A command that a scheduled job runs, and a
command that a node forwards to the hub, do not write it. A scheduled T3
Code task runs an agent, so a `hedge` command from it counts. Work on the
nodes alone is not seen.

### Fields every CLI event carries

- `distinct_id`: the install ID.
- `engine_version`: the Hedge release at the engine's commit, or the first
  12 characters of the commit.
- `os`: `linux` or `darwin`.
- `role`: `hub` on the hub, else `single`. A machine that becomes the hub
  after setup, with `hedge hub here`, sends its setup events as `single`.
- `posthog_team_pack`: whether the machine uses at least one pack from the
  PostHog team source, `PostHog/fleet-posthog`. It shows the reach of that
  pack, not who works at PostHog.
- `$lib`: `hedge`.
- `$process_person_profile`: `false`, so PostHog makes no person profile.
  Only `$identify` leaves it out.
- `timestamp`: the time Hedge recorded the event.

### How Hedge sends them

Hedge keeps the events in `~/.local/state/hedge/install-events.jsonl` until
they are sent, apart from the Usage events workflow's file. It sends them
to `https://us.i.posthog.com/batch/` with the Hedge project's public key.
`hedge setup` tries to send `hedge setup started` at once, for up to three
seconds, and sends what is left when it ends. The heartbeat job sends what
is left each day. When a send fails, the events wait for the next one.

Each request carries your IP address, like any web request. PostHog uses
it to add your country, region, and city, then drops the IP address before
it stores a Hedge CLI event.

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

Hedge does not send this yet. It is a tracked follow-up, and this page
lists its fields when it ships.

**`hedge feedback`.** This command sends a message that you write to the
Hedge team. It shows you each message first and sends it only after you
confirm it.
