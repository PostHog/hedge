/// <reference lib="dom" />
import { uiIcons } from "./icons.ts";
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
  const items = [...document.querySelectorAll<HTMLElement>("[data-beat-item]")];
  const panel = document.getElementById("beat-panel");
  const hint = document.getElementById("beat-hint");
  if (!buttons.length || !panel) return;
  let active = -1;
  const set = (index: number) => {
    active = index;
    panel.hidden = active < 0;
    if (hint) hint.hidden = active >= 0;
    buttons.forEach((button, idx) => {
      const open = idx === active;
      button.setAttribute("aria-expanded", String(open));
      button.closest<HTMLElement>("[data-beat-item]")?.setAttribute("data-active", String(open));
    });
    for (const info of panel.querySelectorAll<HTMLElement>("[data-beat-panel]")) {
      info.hidden = Number(info.dataset.beatPanel) !== active;
    }
  };
  const toggle = (index: number) => set(active === index ? -1 : index);
  for (const button of buttons) {
    button.addEventListener("click", () => toggle(Number(button.dataset.beat)));
    button.addEventListener("keydown", (event) => {
      const idx = Number(button.dataset.beat);
      if (event.key === "ArrowRight") {
        event.preventDefault();
        buttons[(idx + 1) % buttons.length]!.focus();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        buttons[(idx - 1 + buttons.length) % buttons.length]!.focus();
      } else if (event.key === "Escape" && active >= 0) {
        event.preventDefault();
        set(-1);
      }
    });
  }
  for (const item of items) {
    item.addEventListener("click", (event) => {
      if ((event.target as Element).closest("button, a")) return;
      toggle(Number(item.dataset.beatItem));
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || active < 0) return;
    const prev = buttons[active];
    set(-1);
    if (panel.contains(document.activeElement)) prev?.focus();
  });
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
    const pre = document.getElementById(`${card.id}-text`);
    if (pre) pre.setAttribute("tabindex", collapsed ? "-1" : "0");
  });
}

function packFilters() {
  const bar = document.getElementById("pack-filters");
  if (!bar) return;
  const buttons = [...bar.querySelectorAll<HTMLButtonElement>("button[data-filter]")];
  const groups = [...document.querySelectorAll<HTMLElement>(".pack-group")];
  const status = document.getElementById("pack-filter-status");
  const allowed = new Set(buttons.map((button) => button.dataset.filter!));
  const apply = (filter: string, announce = true) => {
    if (!allowed.has(filter)) filter = "all";
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
    let totalVisible = 0;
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
      totalVisible += visible;
    }
    if (announce && status) status.textContent = totalVisible === 1 ? "Showing 1 pack" : `Showing ${totalVisible} packs`;
    try {
      const url = new URL(location.href);
      if (filter === "all") url.searchParams.delete("filter");
      else url.searchParams.set("filter", filter);
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {}
  };
  for (const button of buttons) button.addEventListener("click", () => apply(button.dataset.filter!, true));
  const initial = new URLSearchParams(location.search).get("filter");
  if (initial && allowed.has(initial)) apply(initial, false);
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
  const jump = document.getElementById("install-jump")!;
  const trayPrompt = document.getElementById("install");
  const stored = () => storedSelection().reduce((picked, name) => (picked.includes(name) ? picked : toggleSelected(data, picked, name)), [] as string[]);
  let selected = stored();
  let trayInView = false;

  const titleOf = (name: string) => data.packs.find((pack) => pack.name === name)?.title ?? name;
  const syncJump = () => {
    jump.hidden = selected.length === 0 || trayInView;
  };

  const show = () => {
    for (const box of boxes) box.checked = selected.includes(box.value);
    storeSelection(selected);
    form.dataset.hasSelection = String(selected.length > 0);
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
          const button = document.createElement("button");
          button.type = "button";
          button.className = "tray-chip";
          button.dataset.removePack = name;
          button.setAttribute("aria-label", `Remove ${titleOf(name)}`);
          const text = document.createElement("span");
          text.textContent = titleOf(name);
          const icon = document.createElement("span");
          icon.className = "chip-x";
          icon.setAttribute("aria-hidden", "true");
          icon.innerHTML = uiIcons.close;
          button.append(text, icon);
          item.append(button);
          return item;
        }),
      );
    }
    jump.textContent = `${count}. See the prompt`;
    syncJump();
    showPrompt("install", installPrompt(data, selected), count);
  };

  if (trayPrompt && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        trayInView = entries.some((entry) => entry.isIntersecting);
        syncJump();
      },
      { threshold: 0.15 },
    );
    observer.observe(trayPrompt);
  }

  form.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    if (input.name !== "pack") return;
    selected = toggleSelected(data, selected, input.value);
    show();
  });
  chips?.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-remove-pack]");
    if (!button) return;
    const currentChips = [...chips.querySelectorAll<HTMLButtonElement>("button[data-remove-pack]")];
    const index = currentChips.indexOf(button);
    const removed = button.dataset.removePack!;
    selected = toggleSelected(data, selected, removed);
    show();
    const nextChips = [...chips.querySelectorAll<HTMLButtonElement>("button[data-remove-pack]")];
    const target = nextChips[Math.min(index, nextChips.length - 1)] ?? document.getElementById(`pick-${removed}`) ?? boxes[0];
    target?.focus();
  });
  clear?.addEventListener("click", () => {
    const firstSelected = selected[0];
    selected = [];
    show();
    const target = (firstSelected ? document.getElementById(`pick-${firstSelected}`) : null) ?? boxes.find((box) => !box.closest<HTMLElement>(".pack-card")?.hidden) ?? boxes[0];
    target?.focus();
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
  const timers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();
  document.addEventListener("click", async (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-copy]");
    if (!button) return;
    const original = (button.dataset.label ??= button.textContent!);
    const visit = stepVisits;
    const targetId = button.dataset.copy!;
    const status = document.getElementById(targetId.replace(/-text$/, "-status"));
    const previous = timers.get(button);
    if (previous) clearTimeout(previous);
    try {
      await navigator.clipboard.writeText(document.getElementById(targetId)!.textContent!);
      button.textContent = "Copied";
      button.classList.add("copied");
      if (status) status.textContent = "Copied to clipboard";
      if (button.dataset.next && visit === stepVisits && addressedStep() === button.closest("li.step")) moveToStep(button.dataset.next);
    } catch {
      button.textContent = "Select the text and copy it";
      if (status) status.textContent = "Copy failed. Select the text and copy it.";
    }
    timers.set(
      button,
      setTimeout(() => {
        button.textContent = original;
        button.classList.remove("copied");
        timers.delete(button);
      }, 1600),
    );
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
  let downloaded = false;
  const show = () => {
    const open = steps.indexOf(addressedStep()!);
    const target = addressedTarget();
    const isLinux = target?.id === "linux";
    if (target instanceof HTMLDetailsElement) target.open = true;
    const skippedMac = open > 0 && isLinux && !downloaded;
    steps.forEach((step, index) => {
      if (index === open && (step.hidden || step.classList.contains("done"))) stepVisits++;
      step.hidden = index > open;
      step.classList.toggle("done", index < open);
      if (index === 0) step.dataset.skipped = String(skippedMac);
      if (index !== open) for (const video of step.querySelectorAll("video")) video.pause();
    });
    rail.forEach((item, index) => {
      const state = index < open ? (index === 0 && skippedMac ? "skipped" : "done") : index === open ? "active" : "upcoming";
      item.dataset.state = state;
      if (state === "active") item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
      if (item.dataset.optional !== "true") {
        const badge = item.querySelector(".rail-num");
        if (badge) badge.textContent = state === "done" ? "✓" : state === "skipped" ? "—" : String(index + 1);
      }
    });
    return steps[open]!;
  };
  list.addEventListener("click", (event) => {
    const control = (event.target as Element).closest<HTMLElement>('[data-next]:not([data-copy]), a[href^="#"]');
    const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
    if (control && plain) {
      if (control.closest("#download") && control.getAttribute("href") !== "#linux") downloaded = true;
      moveToStep(control.dataset.next ?? control.getAttribute("href")!.slice(1));
    }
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
  const markCurrent = (active?: HTMLButtonElement) => {
    for (const button of buttons) {
      if (button === active) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  };
  for (const button of buttons)
    button.addEventListener("click", () => {
      const target = Number(button.dataset.seek);
      markCurrent(button);
      const jump = () => {
        video.currentTime = target;
        video.play().catch(() => {});
      };
      if (video.readyState >= 1) jump();
      else {
        video.addEventListener("loadedmetadata", jump, { once: true });
        video.load();
      }
    });
  video.addEventListener("timeupdate", () => {
    const current = buttons.filter((button) => Number(button.dataset.seek) <= video.currentTime + 0.05).at(-1);
    markCurrent(current);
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
