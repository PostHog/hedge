/// <reference lib="dom" />

const hedgeProject = "phc_vatpy5EiZbDrY3QfPsGc7mfsDZPPXevgxn9kDLd8Bc99";
const captureHost = "https://us.i.posthog.com";
const library = "https://us-assets.i.posthog.com/static/array.js";
const earlyCapture = `${captureHost}/e/`;

const settings = {
  api_host: captureHost,
  persistence: "memory",
  person_profiles: "never",
  autocapture: false,
  rageclick: false,
  capture_pageview: true,
  capture_pageleave: false,
  capture_dead_clicks: false,
  capture_heatmaps: false,
  capture_performance: false,
  capture_exceptions: false,
  disable_session_recording: true,
  disable_surveys: true,
  disable_product_tours: true,
  disable_conversations: true,
  advanced_disable_flags: true,
  disable_external_dependency_loading: true,
  respect_dnt: true,
};

type Config = typeof settings & { bootstrap: { distinctID: string } };
type Properties = Record<string, string>;
type Options = { send_instantly: true; transport: "sendBeacon" };
type Snippet = unknown[] & { _i: [string, Config][]; people: unknown[] };
type Loaded = { __loaded?: boolean; capture: (event: string, properties: Properties, options: Options) => void };

declare global {
  interface Window {
    posthog?: Snippet | Loaded;
  }
}

const publicHost = "posthog.github.io";
const publicPath = "/hedge/";

const sends = () => location.hostname === publicHost && location.pathname.startsWith(publicPath) && navigator.doNotTrack !== "1" && navigator.doNotTrack !== "yes";

let pageLoad = "";

export function startAnalytics() {
  if (!sends()) return;
  pageLoad = crypto.randomUUID();
  window.posthog = Object.assign([], { _i: [[hedgeProject, { ...settings, bootstrap: { distinctID: pageLoad } }]] as Snippet["_i"], people: [] });
  const script = document.createElement("script");
  script.async = true;
  script.crossOrigin = "anonymous";
  script.src = library;
  document.head.append(script);
}

const loaded = (posthog: Window["posthog"]): posthog is Loaded => !!posthog && !Array.isArray(posthog) && posthog.__loaded === true;

function sendEarly(event: string, properties: Properties) {
  const body = JSON.stringify({
    api_key: hedgeProject,
    event,
    timestamp: new Date().toISOString(),
    properties: {
      ...properties,
      distinct_id: pageLoad,
      $current_url: location.href,
      $host: location.host,
      $pathname: location.pathname,
      ...(document.referrer ? { $referrer: document.referrer } : {}),
      $lib: "hedge-site",
      $process_person_profile: false,
    },
  });
  if (navigator.sendBeacon?.(earlyCapture, body)) return;
  fetch(earlyCapture, { method: "POST", body, keepalive: true, mode: "no-cors", credentials: "omit" }).catch(() => {});
}

export function track(event: string, properties: Properties) {
  if (!sends() || !pageLoad) return;
  const posthog = window.posthog;
  if (loaded(posthog)) posthog.capture(event, properties, { send_instantly: true, transport: "sendBeacon" });
  else sendEarly(event, properties);
}

export function trackClicks() {
  const send = (event: MouseEvent) => {
    const control = (event.target as Element).closest<HTMLElement>("[data-event]");
    if (control) track(control.dataset.event!, { place: control.dataset.place! });
  };
  document.addEventListener("click", send);
  document.addEventListener("auxclick", (event) => event.button === 1 && send(event));
}
