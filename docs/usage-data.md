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

- posthog-js sets no cookie and writes nothing to local or session storage.
  The Packs page keeps the packs you select in session storage under
  `hedge-packs`, so a reload keeps them. No event sends that value. When you
  click Open in T3 Code, the prompt with your packs goes to `app.t3.codes`
  in the link, as the page shows it.
- It makes no person profile and records no session.
- It captures no clicks, form fields, or text on its own. It sends only the
  events below.
- Each page load gets a new random ID, so the project cannot link two pages
  that you open.

When your browser sends Do Not Track, the site loads no PostHog code and
sends nothing.

### Events

| Event | When | Fields |
| --- | --- | --- |
| `$pageview` | A page of the site loads. | Only the fields every event carries. |
| `get_started_clicked` | You click a Get started link. | `place`: where the link is. `header` is the top bar, `hero` is the first screen of the home page, `closing` is the last band of the home page, `packs` is the Packs page, and `footer` is the bottom of a page. |
| `prompt_copied` | The page copies a setup prompt to your clipboard. | `prompt`: which text you copied. `start` is the start prompt on Get started, `install` is the prompt on the Packs page, and `by-hand` is the Linux VM line on Get started. |

### Fields every event carries

posthog-js adds these fields to each event:

- The page address with its query and fragment, its host, path, and title,
  and the address and domain of the page you came from.
- The campaign tags of the address, when it has them, each as its own
  field: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`,
  `utm_term`, and ad click IDs such as `gclid`.
- Your browser's user agent: your browser and its version, your operating
  system, and your device type.
- The size of your screen and of the browser window.
- The language of your browser, your time zone, and its offset from UTC.
- Random IDs for the page load, the session, the browser window, the device,
  and the event. posthog-js keeps them in memory only, so they end with the
  page.
- The name, version, and settings of posthog-js, and how long it took to
  start.
- The time of the event.

PostHog receives your IP address with each request, as any web server
does, and keeps it with the event. It uses the address to add your country,
region, city, postal code, time zone, and an approximate location to the
event.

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
