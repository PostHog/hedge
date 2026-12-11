/// <reference lib="dom" />
import { answerVisit, startAnalytics, track, trackClicks, visitCode, visitKey, visitUnanswered } from "./analytics.ts";
import { addPackPrompt, addPackTemplate, checkSource, readmeLink, readSourceLink, refusedFromLink, shareLink, type SourceField } from "./extend.ts";
import { uiIcons } from "./icons.ts";
import { installNames, installPrompt, startPacksOn, startPrompt, startStatus, toggleSelected, toggleStart, type PromptData, type Start } from "./model.ts";
import { promptHtml, promptToggleLabel, t3Link } from "./prompt.ts";

const selectionKey = "hedge-packs";
const themeKey = "hedge-theme";
const usageDataLink = "https://github.com/PostHog/hedge/blob/main/docs/usage-data.md";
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
  const card = document.getElementById(id);
  const toggle = document.querySelector<HTMLButtonElement>(`button[data-expand="${id}"]`);
  if (card && toggle) toggle.textContent = promptToggleLabel(text, card.dataset.collapsed === "true", toggle.dataset.compact === "true");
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

function placeNotes() {
  for (const note of document.querySelectorAll<HTMLElement>(".place-more")) {
    const button = note.querySelector("button")!;
    const link = note.closest(".place")!.querySelector<HTMLElement>(".place-link")!;
    let pinned = false;
    let closing: ReturnType<typeof setTimeout> | undefined;
    const show = (open: boolean) => {
      clearTimeout(closing);
      if (!open) pinned = false;
      note.toggleAttribute("data-open", open);
      button.setAttribute("aria-expanded", String(open));
    };
    const peek = (open: boolean) => {
      if (!pinned) show(open);
    };
    show(false);
    button.addEventListener("click", () => {
      const pin = !pinned;
      show(pin);
      pinned = pin;
    });
    note.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "mouse") peek(true);
    });
    const holders = [link, button];
    note.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse") closing = setTimeout(() => holders.some((holder) => holder.matches(":focus-visible")) || peek(false), 300);
    });
    for (const holder of holders) {
      holder.addEventListener("focus", () => {
        if (holder.matches(":focus-visible")) peek(true);
      });
      holder.addEventListener("blur", (event) => {
        if (holders.includes(event.relatedTarget as HTMLElement)) return;
        pinned = false;
        if (!note.matches(":hover")) show(false);
      });
    }
    note.querySelector(".tip")!.addEventListener("click", () => show(false));
    document.addEventListener("click", (event) => {
      if (!note.contains(event.target as Node)) show(false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") show(false);
    });
  }
}

function shippingLoop() {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-beat]")];
  const items = [...document.querySelectorAll<HTMLElement>("[data-beat-item]")];
  const panel = document.getElementById("beat-panel");
  const hint = document.getElementById("beat-hint");
  if (!buttons.length || !panel) return;
  let active = buttons.findIndex((button) => button.getAttribute("aria-expanded") === "true");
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
      const match = Number(info.dataset.beatPanel) === active;
      info.hidden = !match;
      if (match) {
        info.classList.remove("beat-enter");
        void info.offsetWidth;
        info.classList.add("beat-enter");
      }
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
      item.querySelector<HTMLButtonElement>("button[data-beat]")?.focus({ preventScroll: true });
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
    const pre = document.getElementById(`${card.id}-text`);
    button.textContent = promptToggleLabel(pre?.textContent ?? "", collapsed, button.dataset.compact === "true");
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
    const on = startPacksOn(data, start);
    for (const pack of data.startPacks) {
      const box = switchOf(pack);
      if (box) box.checked = on.includes(pack);
    }
    showPrompt("start", startPrompt(data, start, visitCode()), startStatus(data, start));
  };

  document.addEventListener("hedge:visit", show);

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
  const isCardVisible = (box: HTMLElement | null): box is HTMLInputElement => Boolean(box && !box.closest<HTMLElement>(".pack-card")?.hidden && !box.closest<HTMLElement>(".pack-group")?.hidden);
  const visibleFallback = (preferred?: string): HTMLElement | null => {
    const exact = preferred ? document.getElementById(`pick-${preferred}`) : null;
    if (isCardVisible(exact)) return exact;
    const activeFilter = document.querySelector<HTMLButtonElement>('#pack-filters button[aria-pressed="true"]');
    if (preferred && activeFilter && activeFilter.dataset.filter !== "all") return activeFilter;
    return boxes.find((box) => isCardVisible(box)) ?? activeFilter ?? boxes[0] ?? null;
  };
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
      const cardNames = new Set(boxes.map((box) => box.value));
      chips.replaceChildren(
        ...names.map((name) => {
          const item = document.createElement("li");
          if (!cardNames.has(name)) {
            const label = document.createElement("span");
            label.className = "tray-chip tray-chip-static";
            label.textContent = titleOf(name);
            item.append(label);
            return item;
          }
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
    const target = nextChips[Math.min(index, nextChips.length - 1)] ?? visibleFallback(removed);
    target?.focus();
  });
  clear?.addEventListener("click", () => {
    const firstSelected = selected[0];
    selected = [];
    show();
    visibleFallback(firstSelected)?.focus();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    selected = stored();
    show();
  });
  show();
}

function sourceForm(form: HTMLFormElement) {
  const fields: SourceField[] = ["repo", "ref"];
  const inputOf = (field: SourceField) => form.elements.namedItem(field) as HTMLInputElement;
  const errorOf = (field: SourceField) => document.getElementById(`source-${field}-error`)!;
  const extendUrl = form.dataset.share!;
  const card = document.getElementById("source")!;
  const pre = document.getElementById("source-text")!;
  const t3 = document.getElementById("source-t3") as HTMLAnchorElement;
  const note = document.getElementById("source-note")!;
  const copies = [...document.querySelectorAll<HTMLButtonElement>('[data-copy="source-text"], [data-copy="share-text"], [data-copy="readme-text"]')];
  const share = document.getElementById("share-text")!;
  const readme = document.getElementById("readme-text")!;
  const emptyShare = share.textContent!;
  const emptyReadme = readme.textContent!;
  const linked = readSourceLink(location.search);
  const refused = new Map<SourceField, string>();
  for (const field of fields) {
    inputOf(field).value = linked.input[field];
    const why = linked.refused[field];
    if (why) refused.set(field, refusedFromLink[field][why]);
  }

  const show = () => {
    const check = checkSource({ repo: inputOf("repo").value, ref: inputOf("ref").value });
    for (const field of fields) {
      const problem = check.problems[field];
      const error = errorOf(field);
      error.textContent = problem ?? "";
      error.hidden = !problem;
      inputOf(field).setAttribute("aria-invalid", String(Boolean(problem) || refused.has(field)));
    }
    const notes = [...refused.values()];
    note.textContent = notes.join(" ");
    note.hidden = notes.length === 0;
    const pick = refused.size ? undefined : check.pick;
    card.dataset.empty = String(!pick);
    for (const button of copies) button.disabled = !pick;
    pre.textContent = pick ? addPackPrompt(pick) : addPackTemplate;
    share.textContent = pick ? shareLink(extendUrl, pick) : emptyShare;
    readme.textContent = pick ? readmeLink(extendUrl, pick) : emptyReadme;
    share.dataset.empty = readme.dataset.empty = String(!pick);
    if (pick) {
      t3.href = t3Link(addPackPrompt(pick));
      t3.removeAttribute("aria-disabled");
    } else {
      t3.removeAttribute("href");
      t3.setAttribute("aria-disabled", "true");
    }
    document.getElementById("source-status")!.textContent = pick ? `The prompt now adds ${pick.repo}${pick.ref ? ` at commit ${pick.ref}` : ""}.` : "";
  };

  form.addEventListener("input", (event) => {
    const field = (event.target as HTMLInputElement).name as SourceField;
    refused.delete(field);
    show();
  });
  form.addEventListener("submit", (event) => event.preventDefault());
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

function faqAnswers() {
  if (!document.querySelector("details.faq")) return;
  const openAddressed = () => {
    const target = addressedTarget();
    if (target instanceof HTMLDetailsElement) target.open = true;
  };
  openAddressed();
  window.addEventListener("hashchange", openAddressed);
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
    const clearPrevious = () => {
      const previous = timers.get(button);
      if (previous) clearTimeout(previous);
    };
    clearPrevious();
    try {
      await navigator.clipboard.writeText(document.getElementById(targetId)!.textContent!);
      button.textContent = "Copied";
      button.classList.add("copied");
      if (status) status.textContent = "Copied to clipboard";
      track("prompt_copied", { prompt: targetId.replace(/-text$/, "") });
      button.dispatchEvent(new CustomEvent("hedge:copied", { bubbles: true }));
      if (button.dataset.next && visit === stepVisits && addressedStep() === button.closest("li.step")) moveToStep(button.dataset.next);
    } catch {
      button.textContent = "Select the text and copy it";
      if (status) status.textContent = "Copy failed. Select the text and copy it.";
    }
    clearPrevious();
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
  const promptStep = document.getElementById("prompt");
  const promptTitle = promptStep?.querySelector<HTMLElement>(".step-title") ?? null;
  const promptRailLink = document.querySelector<HTMLAnchorElement>('#step-rail a[data-rail="prompt"]');
  const promptRailLabel = promptRailLink?.querySelector<HTMLElement>(".rail-label") ?? null;
  const promptBackLink = promptStep?.querySelector<HTMLAnchorElement>("a.step-back") ?? null;
  const macPath = document.getElementById("mac-path");
  const linuxDetails = document.getElementById("linux") as HTMLDetailsElement | null;
  const linuxSwitch = document.getElementById("linux-switch");
  const useMac = document.getElementById("use-mac") as HTMLButtonElement | null;
  let downloaded = false;
  let viaLinux = false;
  let promptActed = false;
  let focusStepTitle = false;
  const syncMode = () => {
    const isLinux = Boolean(linuxDetails?.open);
    const linuxActive = isLinux || viaLinux;
    const promptHref = linuxActive ? "#linux" : "#prompt";
    if (promptStep) promptStep.dataset.mode = isLinux ? "linux" : "mac";
    if (macPath) macPath.hidden = isLinux;
    if (linuxSwitch) linuxSwitch.hidden = !isLinux;
    if (promptTitle) promptTitle.textContent = isLinux ? (promptTitle.dataset.linuxTitle ?? promptTitle.textContent) : (promptTitle.dataset.macTitle ?? promptTitle.textContent);
    if (promptRailLabel) promptRailLabel.textContent = linuxActive ? (promptRailLabel.dataset.linuxLabel ?? promptRailLabel.textContent) : (promptRailLabel.dataset.macLabel ?? promptRailLabel.textContent);
    if (promptRailLink) promptRailLink.setAttribute("href", promptHref);
    if (promptBackLink) promptBackLink.setAttribute("href", promptHref);
  };
  const stepState = (index: number, open: number) => {
    if (index === open) return "active";
    if (index > open) return "upcoming";
    if (index === 0) return downloaded ? "done" : viaLinux ? "skipped" : "visited";
    if (index === 1) return promptActed ? "done" : "visited";
    return "done";
  };
  const syncIndicators = (open: number) => {
    steps.forEach((step, index) => {
      const state = stepState(index, open);
      step.dataset.state = state;
      if (index === 0) step.dataset.skipped = String(state === "skipped");
    });
    rail.forEach((item, index) => {
      const state = stepState(index, open);
      item.dataset.state = state;
      if (state === "active") item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
      const sr = item.querySelector(".rail-sr");
      if (item.dataset.optional !== "true") {
        const badge = item.querySelector(".rail-num");
        if (badge) badge.textContent = state === "done" ? "✓" : state === "skipped" ? "—" : String(index + 1);
        if (sr) sr.textContent = state === "done" ? " (done)" : state === "skipped" ? " (skipped)" : state === "visited" ? " (not completed)" : "";
      }
    });
  };
  const show = () => {
    const open = steps.indexOf(addressedStep()!);
    const target = addressedTarget();
    const isLinux = target?.id === "linux";
    if (isLinux) viaLinux = true;
    if (target instanceof HTMLDetailsElement) target.open = true;
    syncMode();
    steps.forEach((step, index) => {
      if (index === open && (step.hidden || step.classList.contains("done"))) stepVisits++;
      step.hidden = index > open;
      step.classList.toggle("done", index < open);
      if (index !== open) for (const video of step.querySelectorAll("video")) video.pause();
    });
    syncIndicators(open);
    return steps[open]!;
  };
  linuxDetails?.addEventListener("toggle", () => {
    viaLinux = linuxDetails.open;
    if (linuxDetails.open && location.hash === "#prompt") history.replaceState(null, "", "#linux");
    else if (!linuxDetails.open && location.hash === "#linux") history.replaceState(null, "", "#prompt");
    syncMode();
    syncIndicators(steps.indexOf(addressedStep()!));
    if (linuxDetails.open && promptStep) promptStep.scrollIntoView({ block: "start", behavior: "auto" });
  });
  useMac?.addEventListener("click", () => {
    if (linuxDetails) linuxDetails.open = false;
    viaLinux = false;
    if (location.hash === "#linux") history.replaceState(null, "", "#prompt");
    syncMode();
    syncIndicators(steps.indexOf(addressedStep()!));
    promptTitle?.focus({ preventScroll: true });
  });
  list.addEventListener("hedge:copied", (event) => {
    if ((event.target as Element).closest('[data-copy][data-next="how-it-works"]')) promptActed = true;
  });
  list.addEventListener("click", (event) => {
    if ((event.target as Element).closest('a[data-next="how-it-works"]')) promptActed = true;
    const control = (event.target as Element).closest<HTMLElement>('[data-next]:not([data-copy]), a[href^="#"]');
    const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
    if (control && plain) {
      if (control.closest("#download") && !control.classList.contains("step-back")) {
        if (control.getAttribute("href") === "#linux") viaLinux = true;
        else if (control.hasAttribute("data-next") || control.getAttribute("href") === "#prompt") {
          downloaded = true;
          viaLinux = false;
          if (linuxDetails) linuxDetails.open = false;
        }
      }
      const targetId = control.dataset.next ?? control.getAttribute("href")!.slice(1);
      focusStepTitle = control.classList.contains("step-back") && location.hash !== `#${targetId}`;
      moveToStep(targetId);
    }
  });
  document.getElementById("step-rail")?.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#"]');
    const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
    if (link && plain) {
      const targetId = link.getAttribute("href")!.slice(1);
      focusStepTitle = location.hash !== `#${targetId}`;
      moveToStep(targetId);
    }
  });
  document.querySelector(".skip")?.addEventListener("click", (event) => {
    event.preventDefault();
    const main = document.getElementById("main")!;
    main.scrollIntoView({ block: "start" });
    main.focus({ preventScroll: true });
  });
  window.addEventListener("hashchange", () => {
    const step = show();
    const toTitle = focusStepTitle;
    focusStepTitle = false;
    const inside = !toTitle && step.contains(addressedTarget()) && addressedTarget() !== step ? addressedTarget()! : undefined;
    (inside ?? step).scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    if (location.hash === movedByPage) (inside?.querySelector<HTMLElement>("summary") ?? step.querySelector<HTMLElement>(".step-title")!).focus({ preventScroll: true });
    movedByPage = undefined;
    if (location.hash === "#prompt" && linuxDetails?.open) history.replaceState(null, "", "#linux");
  });
  list.classList.add("stepped");
  show();
}

function player(dialog: HTMLDialogElement) {
  const video = dialog.querySelector("video")!;
  const close = dialog.querySelector<HTMLButtonElement>(".player-close")!;
  let opener: HTMLButtonElement | undefined;
  document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-video]");
    if (!button) return;
    opener = button;
    video.poster = button.dataset.poster!;
    video.src = button.dataset.video!;
    document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent = button.dataset.title!;
    document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent = button.dataset.line!;
    const page = dialog.querySelector<HTMLAnchorElement>(".player-page")!;
    page.setAttribute("href", fromDisk(button.dataset.page!));
    page.textContent = `Read how ${button.dataset.title} works`;
    dialog.showModal();
    close.focus();
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) video.play().catch(() => {});
  });
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    video.pause();
    opener?.focus();
    opener = undefined;
  });
}

function setClipPlaying(video: HTMLVideoElement, playing: boolean, moveFocus = false) {
  const box = video.closest<HTMLElement>(".clip-box");
  const play = box?.querySelector<HTMLButtonElement>(".clip-play");
  if (playing) {
    video.controls = true;
    if (box) box.dataset.playing = "true";
    if (moveFocus) video.focus({ preventScroll: true });
    if (play) play.hidden = true;
    return;
  }
  const returnFocus = document.activeElement === video;
  if (box) delete box.dataset.playing;
  if (play) play.hidden = false;
  if (returnFocus) play?.focus({ preventScroll: true });
  video.controls = false;
}

function playClip(video: HTMLVideoElement, focusVideo = false) {
  if (video.error) video.load();
  setClipPlaying(video, true, focusVideo);
  video.play()?.catch(() => setClipPlaying(video, false));
}

function clipPlayers() {
  for (const box of document.querySelectorAll<HTMLElement>(".clip-box")) {
    const video = box.querySelector<HTMLVideoElement>("video");
    const play = box.querySelector<HTMLButtonElement>(".clip-play");
    if (!video || !play) continue;
    setClipPlaying(video, false);
    const start = () => playClip(video, true);
    play.addEventListener("click", start);
    video.addEventListener("click", () => {
      if (!play.hidden) start();
    });
    video.addEventListener("play", () => setClipPlaying(video, true));
    video.addEventListener("ended", () => setClipPlaying(video, false));
  }
}

function chapters(video: HTMLVideoElement) {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-seek]")];
  const jumps = [...document.querySelectorAll<HTMLAnchorElement>(".chapters a.chapter-jump")];
  const list = document.querySelector<HTMLElement>(".chapters ol");
  let pendingSeek: number | undefined;
  let currentActive: HTMLButtonElement | undefined = buttons.find((button) => button.getAttribute("aria-current") === "true");
  let spyPausedUntil = 0;
  let readingText = false;
  const markCurrent = (active?: HTMLButtonElement, scrollStrip = true) => {
    const changed = active !== currentActive;
    currentActive = active;
    for (const button of buttons) {
      if (button === active) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
    if (scrollStrip && changed && active && list && list.scrollWidth > list.clientWidth + 2) {
      const targetLeft = Math.max(0, active.offsetLeft - 16);
      list.scrollTo({ left: targetLeft, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }
  };
  video.addEventListener("loadedmetadata", () => {
    if (pendingSeek === undefined) return;
    const target = pendingSeek;
    pendingSeek = undefined;
    video.currentTime = target;
  });
  video.addEventListener("error", () => {
    pendingSeek = undefined;
    setClipPlaying(video, false);
  });
  for (const button of buttons)
    button.addEventListener("click", () => {
      const target = Number(button.dataset.seek);
      readingText = false;
      spyPausedUntil = Date.now() + 900;
      markCurrent(button);
      const rect = video.getBoundingClientRect();
      if (rect.bottom < 80 || rect.top > window.innerHeight) {
        video.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
      if (video.readyState >= 1 && !video.error) {
        pendingSeek = undefined;
        video.currentTime = target;
        playClip(video);
      } else {
        const needsLoad = pendingSeek === undefined || Boolean(video.error);
        pendingSeek = target;
        if (needsLoad && !video.error) video.load();
        if (needsLoad || video.paused) playClip(video);
      }
    });
  jumps.forEach((jump, idx) => {
    jump.addEventListener("click", () => {
      readingText = true;
      spyPausedUntil = Date.now() + 600;
      if (buttons[idx]) markCurrent(buttons[idx]);
    });
  });
  video.addEventListener("seeking", () => {
    readingText = false;
  });
  video.addEventListener("play", () => {
    readingText = false;
  });
  video.addEventListener("timeupdate", () => {
    if (readingText) return;
    const current = buttons.filter((button) => Number(button.dataset.seek) <= video.currentTime + 0.05).at(-1);
    markCurrent(current);
  });
  const headings = [...document.querySelectorAll<HTMLElement>(".lesson-chapter h3[id]")];
  if (headings.length && "IntersectionObserver" in window) {
    const spy = new IntersectionObserver(
      (entries) => {
        if ((!video.paused && !readingText) || Date.now() < spyPausedUntil) return;
        const videoBottom = video.getBoundingClientRect().bottom;
        if (videoBottom > 140) return;
        const visible = entries.find((entry) => entry.isIntersecting);
        if (!visible) return;
        const idx = headings.indexOf(visible.target as HTMLElement);
        if (idx >= 0 && buttons[idx]) markCurrent(buttons[idx]);
      },
      { rootMargin: "-80px 0px -65% 0px" },
    );
    for (const heading of headings) spy.observe(heading);
  }
}

function visitBanner() {
  window.addEventListener("storage", (event) => {
    if (event.key !== visitKey && event.key !== null) return;
    if (!visitUnanswered()) document.querySelector(".visit-banner")?.remove();
    document.dispatchEvent(new CustomEvent("hedge:visit"));
  });
  if (!visitUnanswered()) return;
  const banner = document.createElement("aside");
  banner.className = "visit-banner";
  banner.setAttribute("aria-label", "Visit code");
  banner.innerHTML = `<p>Hedge counts page views without cookies. May we keep a random visit code in this browser, so we can see which page led to your install? No name, no email. <a href="${usageDataLink}">What we send</a></p><div class="visit-choices"><button type="button" class="btn btn-yellow" data-visit="allow">Allow</button><button type="button" class="btn" data-visit="decline">No thanks</button></div>`;
  banner.addEventListener("click", (event) => {
    const choice = (event.target as Element).closest<HTMLButtonElement>("[data-visit]")?.dataset.visit;
    if (!choice) return;
    answerVisit(choice === "allow");
    banner.remove();
    document.dispatchEvent(new CustomEvent("hedge:visit"));
  });
  document.body.append(banner);
}

startAnalytics();
trackClicks();
visitBanner();
const chooserForm = document.getElementById("chooser") as HTMLFormElement | null;
const pickerForm = document.getElementById("picker") as HTMLFormElement | null;
if (chooserForm && data) chooser(chooserForm, data);
if (pickerForm && data) picker(pickerForm, data);
const sourceFormNode = document.getElementById("source-form") as HTMLFormElement | null;
if (sourceFormNode) sourceForm(sourceFormNode);
const stepList = document.getElementById("steps");
if (stepList) startSteps(stepList);
const playerDialog = document.querySelector<HTMLDialogElement>("dialog.player");
if (playerDialog) player(playerDialog);
const lessonVideo = document.getElementById("lesson-video") as HTMLVideoElement | null;
if (lessonVideo) chapters(lessonVideo);
clipPlayers();
themeToggle();
placeNotes();
shippingLoop();
promptToggles();
packFilters();
copyButtons();
selectLinks();
linksFromDisk();
faqAnswers();
