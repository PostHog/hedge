import type { PullRequest } from "./pr-ci.ts";
import type { ProofIdentity } from "./proof.ts";
import { withoutReceipt } from "./proof-receipt.ts";

const escape = Bun.escapeHTML;

function brief(body: string, source: string) {
  const problem: string[] = [];
  const changes: string[] = [];
  const flow: string[] = [];
  const sections = new Map([["problem", problem], ["changes", changes], ["flow", flow]]);
  let section: { level: number; lines: string[] } | undefined;
  const read = new Map<string, string>();
  const sources: [string, string][] = [];
  const block = (text: string) => `<p>${text}<p>`;
  const visible = Bun.markdown.render(withoutReceipt(body), {
    text: escape,
    heading: (text, { level }) => block(`<h${level}>${text}`),
    html: () => "", code: () => "", image: () => "", table: () => "", blockquote: () => "",
    paragraph: block, listItem: block,
    link: (label, { href }) => {
      const url = URL.parse(href);
      if (!url?.href.startsWith(source)) return label;
      return `${label}<link${sources.push([url.href, label]) - 1}>`;
    },
  });
  for (const part of visible.split("<p>")) {
    const text = part.replace(/<link(\d+)>/g, (_, index: string) => {
      read.set(...sources[Number(index)]!);
      return "";
    }).trim();
    const heading = /^<h([1-6])>(.*)$/s.exec(text);
    if (!heading) {
      if (text) section?.lines.push(text);
      continue;
    }
    const level = Number(heading[1]);
    if (section && level > section.level) continue;
    const lines = sections.get(heading[2]!.trim().toLowerCase());
    section = lines && { level, lines };
  }
  const stops = changes.map((text, index) => `<li><b>${index + 1}</b><span>${text}</span></li>`).join("");
  const paths = flow.map((line, index) => {
    const [start, ...steps] = line.split("→").map(step => step.trim()).filter(Boolean);
    return steps.length ? `<details name="path"${index ? "" : " open"}><summary>${start}</summary><div class="path">→ ${steps.map(step => `<span>${step}</span>`).join(" → ")}</div></details>` : "";
  }).join("");
  const links = [...read].map(([href, label]) => `<a href="${escape(href)}">${label} ↗</a>`).join("");
  return [
    problem.length ? `<p>${problem.join(" ")}</p>` : "",
    links ? `<nav><strong>Read first</strong>${links}</nav>` : "",
    paths ? `<h3>Follow a path</h3>${paths}` : "",
    stops ? `<details open><summary>What changed</summary><ol>${stops}</ol></details>` : "",
  ].join("");
}

function proof(markdown: string, repo: string) {
  const columns: string[] = [];
  let cell = 0;
  return Bun.markdown.render(markdown, {
    text: escape, html: () => "", image: () => "",
    link: (label, { href }) => href.startsWith(repo + "/") ? `<a href="${escape(href)}">${label} ↗</a>` : label,
    heading: text => `<h3>${text}</h3>`,
    paragraph: text => `<p>${text}</p>`,
    codespan: text => `<code>${text}</code>`,
    strong: text => `<strong>${text}</strong>`,
    table: text => { columns.length = cell = 0; return `<div class="scroll"><table>${text}</table></div>`; },
    tr: text => `<tr>${text}</tr>`,
    th: text => { columns.push(text); return `<th>${text}</th>`; },
    td: text => `<td data-label="${escape(columns[cell++ % columns.length] ?? "")}">${text ? `<span>${text}</span>` : ""}</td>`,
    list: text => `<ul>${text}</ul>`,
    listItem: text => `<li>${text}</li>`,
  });
}

const style = `
:root{color-scheme:light dark;--line:light-dark(#d7dee5,#384451);--muted:light-dark(#516173,#aebbc9);--blue:light-dark(#075ebb,#87baff)}
*{box-sizing:border-box}body{max-width:900px;margin:auto;padding:clamp(12px,3vw,30px);color:light-dark(#182333,#e6edf3);background:light-dark(white,#0d1117);font:15px/1.55 system-ui;overflow-wrap:anywhere}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}
header,nav,.switch{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
header{font-size:13px;color:var(--muted);justify-content:space-between}
h1{font-size:clamp(22px,4vw,31px);line-height:1.16;letter-spacing:-.025em;margin:16px 0 8px}
h3{font-size:16px;margin:18px 0 6px}p{margin:6px 0 14px}nav{font-size:14px}
details{margin:16px 0;border:1px solid var(--line);padding:12px 16px;border-radius:10px}
details[name]{margin:6px 0;padding:9px 16px}
.path{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px;color:var(--muted)}
.path span{color:var(--blue);background:light-dark(#eff6ff,#152638);font-size:14px;font-weight:600;padding:6px 12px;border-radius:6px}
summary,label{cursor:pointer;font-weight:600}ol,ul{list-style:none;padding:0;margin:8px 0 0}
li{display:flex;align-items:baseline;gap:10px;padding:6px 0}li b{background:var(--blue);color:light-dark(white,#0d1117);min-width:22px;line-height:22px;border-radius:50%;text-align:center;font-size:12px}
ul li{display:block;border-left:3px solid var(--blue);padding-left:12px}
.scroll{overflow-x:auto;margin:12px 0;border:1px solid var(--line);border-radius:8px}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;vertical-align:top;padding:9px;min-width:95px}td{border-top:1px solid var(--line)}th{color:var(--muted)}code{font:13px ui-monospace,monospace}
.switch{margin-top:18px;border-bottom:1px solid var(--line)}label{padding:8px 4px;color:var(--muted)}
@media(max-width:560px){tr:first-child,td:empty{display:none}tr{display:block;padding:8px}tr+tr{border-top:1px solid var(--line)}td{display:grid;grid-template-columns:32% 1fr;gap:6px;border:0;padding:3px}td:before{content:attr(data-label);color:var(--muted)}}
input{position:absolute;opacity:0;width:1px;height:1px}input:focus-visible+label{outline:2px solid var(--blue)}
input:checked+label{border-bottom:3px solid var(--blue);color:var(--blue)}
main:has(#review:checked) .current,main:has(#latest:checked) .review{display:none}
section>p:first-of-type{background:light-dark(#eff6ff,#152638);padding:12px;border-radius:8px;font-weight:600}footer{color:var(--muted);font-size:12px;margin-top:20px}
`;

export function renderWalkthrough(pull: PullRequest, head: ProofIdentity, current: string, review?: string) {
  const repo = `https://github.com/${head.repository}`;
  const pr = `${repo}/pull/${head.pr}`;
  const tabs = review ? `<div class="switch">
<input id="review" type="radio" name="phase"><label for="review">At review</label>
<input id="latest" type="radio" name="phase" checked><label for="latest">After merge</label></div>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Proof walkthrough</title><style>${style}</style></head><body>
<header><a href="${escape(pr)}">${escape(head.repository)} #${head.pr} ↗</a><a href="${escape(repo)}/commit/${head.commit}">Commit · ${head.commit.slice(0, 7)} ↗</a></header>
<h1>${escape(pull.title)}</h1>${brief(pull.body, `${repo}/blob/${head.commit}/`)}
<main>${tabs}${review ? `<section class="review">${proof(review, repo)}</section>` : ""}
<section class="current">${proof(current, repo)}</section></main>
<footer>Hedge · Proof for <code>${head.commit}</code>. Compare this commit with the PR before relying on it.</footer></body></html>`;
}
