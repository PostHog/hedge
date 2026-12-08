import { createHash } from "node:crypto";
import { shownLabel } from "./slack-text.ts";

export const logoMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="Hedge"><rect x="1" y="1" width="30" height="30" rx="8" fill="#f1a82c" stroke="#151515" stroke-width="2"/><path fill="#151515" d="M16.5 9.5 27 16l-10.5 6.5 2.6-6.5-2.6-6.5ZM6 5.5 14.5 10 6 14.5l2-4.5-2-4.5ZM6 17.5 14.5 22 6 26.5l2-4.5-2-4.5Z"/></svg>`;

const style = `
:root { --bg: #eeefe9; --surface: #fdfdf8; --sunk: #e3e5dd; --fg: #151515; --muted: #5c5d56; --edge: #151515; --shadow: #151515; --warn-bg: #fbebc8; --warn-fg: #6a4500; --f-body: "IBM Plex Sans", "Helvetica Neue", Arial, system-ui, sans-serif; --f-mono: "IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, monospace; color-scheme: light; }
@media (prefers-color-scheme: dark) { :root { --bg: #151515; --surface: #212121; --sunk: #2c2c2c; --fg: #eeefe9; --muted: #a9aaa2; --edge: #eeefe9; --shadow: #000000; --warn-bg: #3a2c10; --warn-fg: #f5d69a; color-scheme: dark; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--fg); font: 17px/1.55 var(--f-body); overflow-wrap: anywhere; }
main { width: min(100%, 560px); display: grid; gap: 16px; padding: 28px; background: var(--surface); border: 2px solid var(--edge); border-radius: 22px; box-shadow: 0 8px 0 var(--shadow); }
h1, p { margin: 0; }
header { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 1.15rem; letter-spacing: -0.01em; }
header svg { display: block; width: 36px; height: 36px; flex: none; }
.eyebrow { font: 600 0.74rem/1.2 var(--f-mono); letter-spacing: 0.14em; text-transform: uppercase; color: var(--muted); }
h1 { font-size: clamp(1.8rem, 6vw, 2.4rem); line-height: 1.08; letter-spacing: -0.03em; }
strong { font-weight: 700; }
code { font-family: var(--f-mono); font-size: 0.88em; background: var(--sunk); padding: 0.05em 0.35em; border-radius: 4px; }
#code { padding: 14px 16px; background: var(--sunk); border: 2px solid var(--edge); border-radius: 14px; font: 600 1.1rem/1.4 var(--f-mono); letter-spacing: 0.04em; word-break: break-all; user-select: all; -webkit-user-select: all; }
.warn { padding: 12px 14px; background: var(--warn-bg); color: var(--warn-fg); border-radius: 12px; font-size: 0.95rem; }
.next { padding: 12px 14px; background: var(--sunk); border-radius: 12px; }
`;

const csp = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(style).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": csp, "x-frame-options": "DENY" };
export const pairAgain = "Pair again: ask your agent to pair your hub, or run <code>hedge slack-trigger pair</code>.";

function page(status: number, title: string, body: string) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title} · Hedge</title><style>${style}</style></head><body><main><header><span aria-hidden="true">${logoMark}</span><span>Hedge</span></header><p class="eyebrow">Slack sign-in</p><h1>${title}</h1>${body}</main></body></html>`;
  return new Response(html, { status, headers });
}

export function codePage(label: string, code: string) {
  const hub = Bun.escapeHTML(shownLabel(label));
  return page(
    200,
    "Signed in to Slack",
    [
      `<p>A hub named "<strong id="hub">${hub}</strong>" asked for this sign-in. Hedge did not choose this name: whoever started the pairing did.</p>`,
      `<p>Copy this pairing code and paste it where it asked for it: into the card your agent opened, or at the <code>hedge slack-trigger pair</code> prompt in your terminal.</p>`,
      `<p id="code">${Bun.escapeHTML(code)}</p>`,
      `<p class="warn">If you did not start this pairing on your own hub, close this page. Never send this code to anyone: it pairs your Slack with that hub.</p>`,
      `<p class="next">If your hub asks for six words, run <code>hedge update</code> on it first, then pair again.</p>`,
    ].join(""),
  );
}

export type Refusal = { cause: string; next: string };

export const failurePage = (status: number, { cause, next }: Refusal) => page(status, "Sign-in failed", `<p>${cause}</p><p class="next"><strong>Next:</strong> ${next}</p>`);
