/// <reference lib="dom" />
import { installNames, installPrompt, startPrompt, startStatus, toggleSelected, toggleStart, type PromptData, type Start } from "./model.ts";
import { promptHtml, t3Link } from "./prompt.ts";
import { startAnalytics, track, trackClicks } from "./analytics.ts";

const selectionKey = "hedge-packs";
let stepVisits = 0;
let movedByPage: string | undefined;
const dataNode = document.getElementById("hedge-data");
const data: PromptData | undefined = dataNode ? JSON.parse(dataNode.textContent!) : undefined;

function storedSelection(): string[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(selectionKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter((name) => typeof name === "string") : [];
  } catch {
    return [];
  }
}

function storeSelection(selected: string[]) {
  try {
    sessionStorage.setItem(selectionKey, JSON.stringify(selected));
  } catch {}
}

function showPrompt(id: string, text: string, status: string) {
  const pre = document.getElementById(`${id}-text`)!;
  pre.innerHTML = promptHtml(text, pre.textContent!.split("\n"));
  (document.getElementById(`${id}-t3`) as HTMLAnchorElement).href = t3Link(text);
  document.getElementById(`${id}-status`)!.textContent = status;
}

function chooser(form: HTMLFormElement, data: PromptData) {
  const switchOf = (pack: string) => form.elements.namedItem(`start:${pack}`) as HTMLInputElement | null;
  let start: Start = { off: data.startPacks.filter((pack) => switchOf(pack)?.checked === false) };

  const show = () => {
    for (const pack of data.startPacks) {
      const box = switchOf(pack);
      if (box) box.checked = !start.off.includes(pack);
    }
    showPrompt("start", startPrompt(data, start), startStatus(data, start));
  };

  form.addEventListener("change", (event) => {
    start = toggleStart(data, start, (event.target as HTMLInputElement).name.slice("start:".length));
    show();
  });
  show();
}

function picker(form: HTMLFormElement, data: PromptData) {
  const boxes = [...form.querySelectorAll<HTMLInputElement>('input[name="pack"]')];
  const stored = () => storedSelection().reduce((picked, name) => (picked.includes(name) ? picked : toggleSelected(data, picked, name)), [] as string[]);
  let selected = stored();

  const show = () => {
    for (const box of boxes) box.checked = selected.includes(box.value);
    storeSelection(selected);
    document.getElementById("install-empty")!.hidden = selected.length > 0;
    document.getElementById("install-full")!.hidden = selected.length === 0;
    const named = installNames(data, selected).length;
    const count = named === 1 ? "1 pack selected" : `${named} packs selected`;
    document.getElementById("install-count")!.textContent = count;
    const jump = document.getElementById("install-jump")!;
    jump.hidden = selected.length === 0;
    jump.textContent = `${count}. See the prompt`;
    showPrompt("install", installPrompt(data, selected), count);
  };

  form.addEventListener("change", (event) => {
    selected = toggleSelected(data, selected, (event.target as HTMLInputElement).value);
    show();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    selected = stored();
    show();
  });
  show();
}

function moveToStep(id: string) {
  movedByPage = `#${id}`;
  location.hash = id;
}

function addressedTarget() {
  try {
    return location.hash.length > 1 ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
  } catch {
    return null;
  }
}

const addressedStep = () => addressedTarget()?.closest<HTMLElement>("li.step") ?? document.querySelector<HTMLElement>("li.step");

function copyButtons() {
  document.addEventListener("click", async (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-copy]");
    if (!button) return;
    const label = button.textContent!;
    const visit = stepVisits;
    try {
      await navigator.clipboard.writeText(document.getElementById(button.dataset.copy!)!.textContent!);
      button.textContent = "Copied";
      track("prompt_copied", { prompt: button.dataset.copy!.replace(/-text$/, "") });
      if (button.dataset.next && visit === stepVisits && addressedStep() === button.closest("li.step")) moveToStep(button.dataset.next);
    } catch {
      button.textContent = "Select the text and copy it";
    }
    setTimeout(() => (button.textContent = label), 1600);
  });
}

function selectLinks() {
  for (const link of document.querySelectorAll<HTMLAnchorElement>("a[data-select]"))
    link.addEventListener("click", () => storeSelection([...new Set([...storedSelection(), link.dataset.select!])]));
}

const fromDisk = (href: string) => (location.protocol === "file:" ? href.replace(/\/(#.*)?$/, "/index.html$1") : href);

function linksFromDisk() {
  if (location.protocol !== "file:") return;
  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href^="."], a[href$="/"]:not([href*=":"])')) link.setAttribute("href", fromDisk(link.getAttribute("href")!));
}

function startSteps(list: HTMLElement) {
  const steps = [...list.querySelectorAll<HTMLElement>(":scope > li.step")];
  const show = () => {
    const open = steps.indexOf(addressedStep()!);
    const target = addressedTarget();
    if (target instanceof HTMLDetailsElement) target.open = true;
    steps.forEach((step, index) => {
      if (index === open && (step.hidden || step.classList.contains("done"))) stepVisits++;
      step.hidden = index > open;
      step.classList.toggle("done", index < open);
      if (index !== open) for (const video of step.querySelectorAll("video")) video.pause();
    });
    return steps[open]!;
  };
  list.addEventListener("click", (event) => {
    const control = (event.target as Element).closest<HTMLElement>('[data-next]:not([data-copy]), a[href^="#"]');
    const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
    if (control && plain) moveToStep(control.dataset.next ?? control.getAttribute("href")!.slice(1));
  });
  document.querySelector(".skip")?.addEventListener("click", (event) => {
    event.preventDefault();
    const main = document.getElementById("main")!;
    main.scrollIntoView({ block: "start" });
    main.focus({ preventScroll: true });
  });
  window.addEventListener("hashchange", () => {
    const step = show();
    const inside = step.contains(addressedTarget()) && addressedTarget() !== step ? addressedTarget()! : undefined;
    (inside ?? step).scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    if (location.hash === movedByPage) (inside?.querySelector<HTMLElement>("summary") ?? step.querySelector<HTMLElement>(".step-title")!).focus({ preventScroll: true });
    movedByPage = undefined;
  });
  list.classList.add("stepped");
  show();
}

function player(dialog: HTMLDialogElement) {
  const video = dialog.querySelector("video")!;
  document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-video]");
    if (!button) return;
    video.poster = button.dataset.poster!;
    video.src = button.dataset.video!;
    document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent = button.dataset.title!;
    document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent = button.dataset.line!;
    const page = dialog.querySelector<HTMLAnchorElement>(".player-page")!;
    page.setAttribute("href", fromDisk(button.dataset.page!));
    page.textContent = `Read how ${button.dataset.title} works`;
    dialog.showModal();
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) video.play().catch(() => {});
  });
  dialog.querySelector(".player-close")!.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => video.pause());
}

function chapters(video: HTMLVideoElement) {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-seek]")];
  for (const button of buttons)
    button.addEventListener("click", () => {
      video.currentTime = Number(button.dataset.seek);
      video.play().catch(() => {});
    });
  video.addEventListener("timeupdate", () => {
    const current = buttons.filter((button) => Number(button.dataset.seek) <= video.currentTime + 0.05).at(-1);
    for (const button of buttons) button.setAttribute("aria-current", String(button === current));
  });
}

startAnalytics();
trackClicks();
const chooserForm = document.getElementById("chooser") as HTMLFormElement | null;
const pickerForm = document.getElementById("picker") as HTMLFormElement | null;
if (chooserForm && data) chooser(chooserForm, data);
if (pickerForm && data) picker(pickerForm, data);
const stepList = document.getElementById("steps");
if (stepList) startSteps(stepList);
const playerDialog = document.querySelector<HTMLDialogElement>("dialog.player");
if (playerDialog) player(playerDialog);
const lessonVideo = document.getElementById("lesson-video") as HTMLVideoElement | null;
if (lessonVideo) chapters(lessonVideo);
copyButtons();
selectLinks();
linksFromDisk();
