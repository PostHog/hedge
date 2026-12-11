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
  before_send: cleanEvent,
};

type Fields = Record<string, unknown>;
type Captured = { properties?: Fields; $set?: Fields; $set_once?: Fields };
type Config = typeof settings & { bootstrap: { distinctID: string } };
type Properties = Record<string, string>;
type Options = { send_instantly: true; transport: "sendBeacon" };
type Snippet = unknown[] & { _i: [string, Config][]; people: unknown[] };
type Loaded = { __loaded?: boolean; capture: (event: string, properties: Properties, options: Options) => void };

declare global {
  interface Window {
    posthog?: Snippet | Loaded;
    doNotTrack?: unknown;
  }
  interface Navigator {
    globalPrivacyControl?: unknown;
    msDoNotTrack?: unknown;
  }
}

const publicHost = "posthog.github.io";
const publicPath = "/hedge/";

const optOutKey = `__ph_opt_in_out_${hedgeProject}`;
const campaignFields = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
const keywordFields = ["ph_keyword", "$initial_ph_keyword", "$session_entry_ph_keyword"];
const relativeBase = "https://relative.invalid";
const addressFields = ["$current_url", "$referrer", "$initial_current_url", "$initial_referrer", "$session_entry_url", "$session_entry_referrer"];

function cleanUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw, raw.startsWith("/") ? relativeBase : undefined);
  } catch {
    return raw;
  }
  url.search = new URLSearchParams([...url.searchParams].filter(([field]) => campaignFields.includes(field))).toString();
  url.hash = "";
  url.username = "";
  url.password = "";
  return url.origin === relativeBase ? `${url.pathname}${url.search}` : url.href;
}

function cleanFields(found: unknown) {
  if (typeof found !== "object" || !found) return;
  const fields = found as Fields;
  for (const field of keywordFields) delete fields[field];
  for (const field of addressFields) {
    const value = fields[field];
    if (typeof value === "string") fields[field] = cleanUrl(value);
  }
}

function cleanEvent(event: Captured | null) {
  if (event) [event.properties, event.properties?.$set, event.properties?.$set_once, event.$set, event.$set_once].forEach(cleanFields);
  return event;
}

const activeSignals: unknown[] = [true, "true", 1, "1", "yes"];
const optOutValues = ["false", "0", "no"];

const refuses = (signal: unknown) => activeSignals.includes(signal);
const unquoted = (stored: string) => stored.match(/^(["'])(.*)\1$/s)?.[2] ?? stored;
const optedOut = (stored: string | null) => stored !== null && optOutValues.includes(unquoted(stored));

function decoded(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function storedOptOut() {
  try {
    if (optedOut(localStorage.getItem(optOutKey))) return true;
  } catch {}
  try {
    return document.cookie.split(/;\s*/).some((pair) => pair.startsWith(`${optOutKey}=`) && optedOut(decoded(pair.slice(optOutKey.length + 1))));
  } catch {
    return false;
  }
}

const privacyAsked = () => [navigator.globalPrivacyControl, navigator.doNotTrack, window.doNotTrack, navigator.msDoNotTrack].some(refuses) || storedOptOut();

const sends = () => location.hostname === publicHost && location.pathname.startsWith(publicPath) && !privacyAsked();

const campaign = () => {
  const query = new URLSearchParams(location.search);
  return Object.fromEntries(campaignFields.flatMap((field) => (query.has(field) ? [[field, query.get(field)!]] : [])));
};

const visitKey = "hedge-visit";
const declined = "no";

export const isVisitCode = (text: string | null): text is string => text !== null && /^hv-[0-9a-f]{12}$/.test(text);

const newVisitCode = () => `hv-${[...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;

function storedVisit() {
  try {
    return localStorage.getItem(visitKey);
  } catch {
    return null;
  }
}

let pageLoad = "";
let kept = false;

export const visitCode = () => (kept && sends() ? pageLoad : undefined);

export const visitUnanswered = () => pageLoad !== "" && sends() && storedVisit() === null;

export function answerVisit(allow: boolean) {
  try {
    localStorage.setItem(visitKey, allow ? pageLoad : declined);
    kept = allow;
  } catch {
    return;
  }
}

export function startAnalytics() {
  if (!sends()) return;
  const stored = storedVisit();
  kept = isVisitCode(stored);
  pageLoad = isVisitCode(stored) ? stored : newVisitCode();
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
      ...campaign(),
      distinct_id: pageLoad,
      $current_url: cleanUrl(location.href),
      $host: location.host,
      $pathname: location.pathname,
      ...(document.referrer ? { $referrer: cleanUrl(document.referrer) } : {}),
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
