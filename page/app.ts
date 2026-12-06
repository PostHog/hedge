/// <reference lib="dom" />
import { installNames, installPrompt, startPrompt, startStatus, toggleSelected, toggleStart, type PromptData, type Start } from "./model.ts";
import { promptHtml, t3Link } from "./prompt.ts";

const selectionKey = "hedge-packs";
const themeKey = "hedge-theme";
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

function themeToggle() {
  const button = document.getElementById("theme-toggle");
  if (!button) return;
  const current = () => {
    const explicit = document.documentElement.dataset.theme;
    if (explicit === "light" || explicit === "dark") return explicit;
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  };
  const label = () => {
    const next = current() === "dark" ? "light" : "dark";
    button.setAttribute("aria-label", `Switch to ${next} theme`);
    button.setAttribute("title", `Switch to ${next} theme`);
  };
  button.addEventListener("click", () => {
    const next = current() === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(themeKey, next);
    } catch {}
    label();
  });
  label();
}

function shippingLoop() {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-beat]")];
  const panel = document.getElementById("beat-panel");
  const hint = document.getElementById("beat-hint");
  if (!buttons.length || !panel) return;
  let active = -1;
  const show = (index: number) => {
    active = active === index ? -1 : index;
    panel.hidden = active < 0;
    if (hint) hint.hidden = active >= 0;
    buttons.forEach((button, idx) => {
      const open = idx === active;
      button.setAttribute("aria-pressed", String(open));
      button.closest<HTMLElement>("[data-beat-item]")?.setAttribute("data-active", String(open));
    });
    for (const info of panel.querySelectorAll<HTMLElement>("[data-beat-panel]")) {
      info.hidden = Number(info.dataset.beatPanel) !== active;
    }
  };
  for (const button of buttons) {
    button.addEventListener("click", () => show(Number(button.dataset.beat)));
  }
}

function promptToggles() {
  document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-expand]");
    if (!button) return;
    const card = document.getElementById(button.dataset.expand!);
    if (!card) return;
    const collapsed = card.dataset.collapsed !== "true";
    card.dataset.collapsed = String(collapsed);
    button.setAttribute("aria-expanded", String(!collapsed));
    button.textContent = collapsed ? "Show full prompt" : "Collapse prompt";
  });
}

function packFilters() {
  const bar = document.getElementById("pack-filters");
  if (!bar) return;
  const buttons = [...bar.querySelectorAll<HTMLButtonElement>("button[data-filter]")];
  const groups = [...document.querySelectorAll<HTMLElement>(".pack-group")];
  const apply = (filter: string) => {
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
    for (const group of groups) {
      let visible = 0;
      for (const card of group.querySelectorAll<HTMLElement>(".pack-card")) {
        const match =
          filter === "all" ||
          (filter === "local" && card.dataset.scope === "local") ||
          (filter === "hub" && card.dataset.scope === "hub") ||
          (filter === "default" && card.dataset.preset === "default");
        card.hidden = !match;
        if (match) visible++;
      }
      group.hidden = visible === 0;
    }
  };
  for (const button of buttons) button.addEventListener("click", () => apply(button.dataset.filter!));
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
  const chips = document.getElementById("install-chips");
  const clear = document.getElementById("install-clear");
  const stored = () => storedSelection().reduce((picked, name) => (picked.includes(name) ? picked : toggleSelected(data, picked, name)), [] as string[]);
  let selected = stored();

  const titleOf = (name: string) => data.packs.find((pack) => pack.name === name)?.title ?? name;

  const show = () => {
    for (const box of boxes) box.checked = selected.includes(box.value);
    storeSelection(selected);
    document.getElementById("install-empty")!.hidden = selected.length > 0;
    document.getElementById("install-full")!.hidden = selected.length === 0;
    const names = installNames(data, selected);
    const named = names.length;
    const count = named === 1 ? "1 pack selected" : `${named} packs selected`;
    document.getElementById("install-count")!.textContent = count;
    if (chips) {
      chips.replaceChildren(
        ...names.map((name) => {
          const item = document.createElement("li");
          item.className = "tray-chip";
          const text = document.createElement("span");
          text.textContent = titleOf(name);
          const remove = document.createElement("button");
          remove.type = "button";
          remove.dataset.removePack = name;
          remove.setAttribute("aria-label", `Remove ${titleOf(name)}`);
          remove.textContent = "×";
          item.append(text, remove);
          return item;
        }),
      );
    }
    const jump = document.getElementById("install-jump")!;
    jump.hidden = selected.length === 0;
    jump.textContent = `${count}. See the prompt`;
    showPrompt("install", installPrompt(data, selected), count);
  };

  form.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    if (input.name !== "pack") return;
    selected = toggleSelected(data, selected, input.value);
    show();
  });
  chips?.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-remove-pack]");
    if (!button) return;
    selected = toggleSelected(data, selected, button.dataset.removePack!);
    show();
  });
  clear?.addEventListener("click", () => {
    selected = [];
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
      button.classList.add("copied");
      if (button.dataset.next && visit === stepVisits && addressedStep() === button.closest("li.step")) moveToStep(button.dataset.next);
    } catch {
      button.textContent = "Select the text and copy it";
    }
    setTimeout(() => {
      button.textContent = label;
      button.classList.remove("copied");
    }, 1600);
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
  const rail = [...document.querySelectorAll<HTMLAnchorElement>("#step-rail a[data-rail]")];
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
    rail.forEach((item, index) => {
      const state = index < open ? "done" : index === open ? "active" : "upcoming";
      item.dataset.state = state;
      item.setAttribute("aria-current", state === "active" ? "step" : "false");
      const badge = item.querySelector(".rail-num");
      if (badge) badge.textContent = state === "done" ? "✓" : String(index + 1);
    });
    return steps[open]!;
  };
  list.addEventListener("click", (event) => {
    const control = (event.target as Element).closest<HTMLElement>('[data-next]:not([data-copy]), a[href^="#"]');
    const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
    if (control && plain) moveToStep(control.dataset.next ?? control.getAttribute("href")!.slice(1));
  });
  document.getElementById("step-rail")?.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#"]');
    const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
    if (link && plain) moveToStep(link.getAttribute("href")!.slice(1));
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
themeToggle();
shippingLoop();
promptToggles();
packFilters();
copyButtons();
selectLinks();
linksFromDisk();
