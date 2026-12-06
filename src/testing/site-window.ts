import { Window } from "happy-dom";
import type { SiteFiles } from "../../scripts/build-page.ts";

export type Snippet = unknown[] & { _i: [string, Record<string, unknown>][] };
export type Visit = { doNotTrack?: string; at?: string; preloaded?: { capture: (...call: unknown[]) => void } };

export function siteWindows(site: () => SiteFiles) {
  const open: Window[] = [];
  const visit = (path: string, { doNotTrack, at = "https://posthog.github.io/hedge/", preloaded }: Visit = {}) => {
    const window = new Window({ url: `${at}${path.replace(/index\.html$/, "")}`, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
    open.push(window);
    if (doNotTrack) Object.defineProperty(window.navigator, "doNotTrack", { value: doNotTrack, configurable: true });
    if (preloaded) Object.assign(window, { posthog: preloaded });
    window.document.write(site()[path] as string);
    window.document.addEventListener("click", (event) => {
      if ((event.target as unknown as Element).closest("a")) event.preventDefault();
    });
    return window;
  };
  const closeAll = async () => {
    for (const window of open.splice(0)) await window.happyDOM.close();
  };
  return { visit, closeAll };
}

export const press = (window: Window, link: unknown) => (link as EventTarget).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
export const snippetOf = (window: Window) => (window as unknown as { posthog?: Snippet }).posthog;
export const captures = (window: Window) => [...(snippetOf(window) ?? [])].filter((call) => Array.isArray(call) && call[0] === "capture");
