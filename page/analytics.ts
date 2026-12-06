/// <reference lib="dom" />

const hedgeProject = "phc_vatpy5EiZbDrY3QfPsGc7mfsDZPPXevgxn9kDLd8Bc99";
const library = "https://us-assets.i.posthog.com/static/array.js";

const config = {
  api_host: "https://us.i.posthog.com",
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

type Capture = [event: string, properties: Record<string, string>, options: { send_instantly: true }];
type Snippet = unknown[] & { _i: [string, typeof config][]; people: unknown[] };
type Loaded = { capture: (...call: Capture) => void };

declare global {
  interface Window {
    posthog?: Snippet | Loaded;
  }
}

const publicHost = "posthog.github.io";
const publicPath = "/hedge/";

const sends = () => location.hostname === publicHost && location.pathname.startsWith(publicPath) && navigator.doNotTrack !== "1" && navigator.doNotTrack !== "yes";

export function startAnalytics() {
  if (!sends()) return;
  window.posthog = Object.assign([], { _i: [[hedgeProject, config]] as Snippet["_i"], people: [] });
  const script = document.createElement("script");
  script.async = true;
  script.crossOrigin = "anonymous";
  script.src = library;
  document.head.append(script);
}

export function track(event: string, properties: Record<string, string>) {
  if (!sends()) return;
  const call: Capture = [event, properties, { send_instantly: true }];
  const posthog = window.posthog;
  if (Array.isArray(posthog)) posthog.push(["capture", ...call]);
  else posthog?.capture(...call);
}

export function trackClicks() {
  const send = (event: MouseEvent) => {
    const control = (event.target as Element).closest<HTMLElement>("[data-event]");
    if (control) track(control.dataset.event!, { place: control.dataset.place! });
  };
  document.addEventListener("click", send);
  document.addEventListener("auxclick", (event) => event.button === 1 && send(event));
}
