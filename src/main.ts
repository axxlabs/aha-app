// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
//
// The sha app (SPEC §7.4): your topics with your own computer, one open at a time, end-to-end encrypted.

import "./style.css";
import { applyTheme } from "./themes";
import { APP_RELEASE, APP_VERSION, Client, computerOutOfDate, pruneCache, shortFingerprint, DEFAULT_SETTINGS, type Identity, type Settings, pair, parsePairLink } from "./client";
import { type Tap, MAX_TAPS, checkButton, tapOnImage, tapsValue } from "./taps";
import { Ratchet, type RatchetState, b64e } from "./crypto";
import { chatView } from "./view";
import { BUILD, ICONS, ask, h, icon, infoPopup, tell } from "./dom";
import { detailsLines } from "./details";
import { statsPanel } from "./stats";
import { type SettingsUi, openSettings } from "./settings";
import { type MemoryUi, openMemory } from "./memory";
import { type SecurityUi, openSecurity } from "./security";
import { dayWords } from "./fold";
import { scheduleStrip, setIdleAfter } from "./topics";
import { formatDate, render } from "./markdown";
import { externalUrl, platform, standalone } from "./links";
import { type Item, type Photo, Store } from "./store";

const app = document.getElementById("app") as HTMLElement;

/** An image the chat shows: only these types, as the computer sends them (sha_local/items.py IMAGE_TYPES). */
const isImage = (img: { mime?: string; b64?: string } | undefined): img is { mime: string; b64: string } =>
  !!img && /^image\/(png|jpeg|webp)$/.test(img.mime ?? "");

// A photo for sha (SPEC §7.4): at most 1600 px on its longest side, re-encoded as JPEG, which also drops its
// location and other metadata; smaller again if it's still over ~900 kB.
async function shrinkPhoto(file: File): Promise<Photo> {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  for (const [side, quality] of [[1600, 0.85], [1280, 0.75], [1024, 0.7]] as const) {
    const scale = Math.min(1, side / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d")?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", quality));
    if (!blob) break;
    if (blob.size <= 900_000) return { mime: "image/jpeg", b64: b64e(new Uint8Array(await blob.arrayBuffer())) };
  }
  throw new Error("photo too large");
}

function mark(): HTMLElement {
  return h("div", { class: "mark", "aria-label": "sha" }, h("span", {}, "sh"), h("span", { class: "a" }, "a"));
}

function screen(...children: (Node | string)[]): HTMLElement {
  app.replaceChildren(h("div", { class: "screen" }, ...children));
  return app;
}

// ---- boot

async function boot(): Promise<void> {
  if (!window.isSecureContext || !crypto.subtle) {
    screen(mark(), h("h1", {}, "Secure connection needed"), h("p", {}, "Open sha over https (or on this computer at localhost)."));
    return;
  }
  const store = await Store.open();
  const saved = await store.get<Settings>("settings");
  applyTheme(saved?.theme, saved?.appearance);
  if (location.hash.startsWith("#pair=")) return pairingScreen(store);
  const identity = await store.get<Identity>("identity");
  if (!identity) return welcomeScreen(store);
  return chat(store, identity);
}

const onIphone = () => platform(navigator.userAgent, navigator.maxTouchPoints) === "ios";

function welcomeScreen(store: Store): void {
  // The installed app on an iPhone can't be reached by scanning: the camera opens the link in Safari, whose data
  // is separate from the Home Screen app's. So the link can be pasted here too.
  const link = h("input", { type: "url", placeholder: "Paste the pairing link", "aria-label": "Pairing link", autocomplete: "off" }) as HTMLInputElement;
  const go = h("button", { class: "primary", type: "button" }, "Pair");
  const msg = h("p", { class: "error" });
  go.onclick = () => {
    const at = link.value.indexOf("#pair=");
    if (at < 0) {
      msg.textContent = "That isn't a pairing link. It starts with the app's address and has #pair= in it.";
      return;
    }
    location.hash = link.value.slice(at).trim();
    void pairingScreen(store);
  };
  screen(
    mark(),
    h("h1", {}, "sha, a self-hosted assistant"),
    h("p", {}, "To use sha, pair this device with your own computer: run ", h("code", {}, "sha pair <your name>"), " there and scan the QR code it shows."),
    standalone() && onIphone()
      ? h("p", {}, "In the Home Screen app, paste the link instead: point the Camera at the QR code, touch and hold the link it shows, choose Copy, and paste it here.")
      : h("p", { class: "fine" }, "Or paste the link the QR code holds:"),
    link,
    go,
    msg,
    h("p", { class: "fine" }, `Messages are end-to-end encrypted between this device and your computer. Version ${APP_VERSION} (${BUILD}).`),
  );
}

async function pairingScreen(store: Store): Promise<void> {
  let data;
  try {
    data = parsePairLink(location.hash);
  } catch (e) {
    history.replaceState(null, "", location.pathname);
    screen(mark(), h("h1", {}, "That link doesn't work"), h("p", { class: "error" }, String((e as Error).message)));
    return;
  }
  const fullLink = location.origin + location.pathname + location.hash;
  // The secret must not stay in the address bar or the history.
  history.replaceState(null, "", location.pathname);
  // On an iPhone, Safari and the Home Screen app keep separate data: a pairing made in Safari isn't in the app.
  const copy = h("button", { class: "btn", type: "button" }, "Copy pairing link");
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(fullLink);
      copy.textContent = "Copied: now open sha from your Home Screen and paste it";
    } catch {
      copy.textContent = "Couldn't copy";
    }
  };
  const iphoneBox =
    onIphone() && !standalone()
      ? h(
          "div",
          { class: "note-box" },
          h("p", {}, h("b", {}, "Using sha from your Home Screen?"), " Pair there, not here: on iPhone the Home Screen app keeps its own data, separate from Safari, so a pairing made in Safari isn't in it."),
          h("p", { class: "fine" }, "Copy the link, add sha to your Home Screen (Share → Add to Home Screen), open it from there and paste the link."),
          copy,
        )
      : "";
  const existing = await store.get<Identity>("identity");
  // A link for a different computer than the one this device is paired with (SPEC §6.4).
  const different = !!existing && (existing.fp ? existing.fp !== data.fp : existing.gw !== data.gw || existing.home !== data.home);
  const confirmInput = h("input", { type: "text", maxlength: "60", "aria-label": "Type the computer's name to confirm" }) as HTMLInputElement;
  const button = h("button", { class: "primary", type: "button" }, `Pair with ${data.home} as ${data.name}`);
  if (different) {
    button.setAttribute("disabled", "");
    confirmInput.addEventListener("input", () => button.toggleAttribute("disabled", confirmInput.value.trim() !== data.home));
  }
  const nameInput = h("input", { type: "text", maxlength: "60", value: defaultName(), "aria-label": "Name of this device" }) as HTMLInputElement;
  const msg = h("p", {});
  screen(
    mark(),
    h("h1", {}, `Hi ${data.name}`),
    h("p", {}, `This connects this device to sha on “${data.home}”. Everything you write is end-to-end encrypted to that computer.`),
    existing && !different ? h("p", { class: "error" }, "This device is already paired; pairing again replaces it.") : "",
    iphoneBox,
    different
      ? h(
          "div",
          { class: "warn-box" },
          h("p", {}, h("b", {}, `This isn't your computer “${existing!.home}”.`), ` If someone sent you this link, don't pair: they would receive everything you write.`),
          h("label", { class: "fine" }, `To pair with “${data.home}” anyway, type its name:`),
          confirmInput,
        )
      : "",
    h("p", { class: "fine" }, `Through the gateway ${new URL(data.gw).host}. Computer fingerprint ${shortFingerprint(data.fp)} (\`sha status\` shows it). Only pair with a QR code your own computer showed you.`),
    h("label", { class: "fine" }, "Name of this device"),
    nameInput,
    button,
    msg,
  );
  button.onclick = async () => {
    button.setAttribute("disabled", "");
    msg.textContent = "Pairing…";
    try {
      const { identity, ratchet } = await pair(data, nameInput.value.trim() || defaultName());
      await store.put("identity", identity);
      await store.put("ratchet", ratchet.toJSON());
      await store.put("pushSeq", -1); // a new pairing's items count from its own start (sw.ts)
      await store.put("settings", DEFAULT_SETTINGS);
      await store.put("last", 0);
      await store.clearItems();
      await chat(store, identity);
    } catch (e) {
      button.removeAttribute("disabled");
      msg.className = "error";
      msg.textContent = (e as Error).message;
    }
  };
}

function defaultName(): string {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android phone" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows PC" : "Computer";
}

// ---- the chat

async function chat(store: Store, identity: Identity): Promise<void> {
  const state = await store.get<RatchetState>("ratchet");
  if (!state) return welcomeScreen(store);
  // Restored from the back-forward cache (Back, then Forward): its connection is gone, so start fresh.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) location.reload();
  });
  const ratchet = Ratchet.fromJSON(state);
  const settings: Settings = { ...DEFAULT_SETTINGS, ...((await store.get<Settings>("settings")) ?? {}) };
  // What's typed and not sent, per topic (0: a new topic), kept on this device, encrypted like the rest (2026-11-29).
  const drafts: Record<string, string> = (await store.get<Record<string, string>>("drafts")) ?? {};
  let draftTopic = 0;
  /** Another topic opened: what was typed stays with the one left, and the one opened gets its own back. */
  function switchDraft(n: number): void {
    if (n === draftTopic) return;
    if (input.value) drafts[draftTopic] = input.value;
    else delete drafts[draftTopic];
    draftTopic = n;
    input.value = drafts[n] ?? "";
    input.dispatchEvent(new Event("input")); // grows the box and keeps the draft
  }

  // One tab at a time uses the ratchet (SPEC §6.3).
  if ("locks" in navigator) {
    const got = await new Promise<boolean>((resolve) => {
      void navigator.locks.request("sha-session", { ifAvailable: true }, (lock) => {
        resolve(!!lock);
        return lock ? new Promise(() => {}) : undefined;
      });
    });
    if (!got) {
      screen(mark(), h("h1", {}, "sha is open in another tab"), h("p", {}, "Use that tab, or close it and reload this one."));
      return;
    }
  }

  const statusText = h("b", {});
  const dot = h("span", { class: "dot" });
  const statusBox = h("div", { class: "status" }, h("span", {}, dot, statusText), h("span", { class: "lock" }, icon(ICONS.lock), " End-to-end encrypted"));
  const live = statsPanel(); // between "home · online" and the buttons (SPEC §7.4 "Live diagnostics")
  const menu = h("button", { class: "icon-btn", type: "button", "aria-label": "Settings", title: "Settings" }, icon(ICONS.gear));
  const memoryBtn = h("button", { class: "icon-btn", type: "button", "aria-label": "Memory", title: "Memory" }, icon(ICONS.memory));
  const securityBtn = h("button", { class: "icon-btn shield-btn", type: "button", "aria-label": "Security", title: "Security" }, icon(ICONS.shield));
  const banner = h("div", { class: "banner", hidden: "" });
  // A computer more than the window of releases behind this app (SPEC §10.2).
  const outdated = h("div", { class: "banner", hidden: "" }, "sha on your computer is out of date: it updates itself, or run `sha update` there.");
  const col = h("div", { class: "col" });
  // A link in a reply, in the installed app with "In my browser" chosen: hand it to the phone's browser (links.ts).
  col.addEventListener("click", (e) => {
    const a = (e.target as Element).closest?.(".sha a[href]") as HTMLAnchorElement | null;
    if (!a || client.settings.links !== "browser" || !standalone()) return;
    const url = externalUrl(a.href, platform(navigator.userAgent, navigator.maxTouchPoints));
    if (url === a.href) return;
    e.preventDefault();
    location.href = url;
  });
  const scroller = h("main", { class: "chat" }, col);
  const workingText = h("span", {}, " sha is working…");
  const working = h("div", { class: "working", hidden: "", role: "status" }, h("i"), h("i"), h("i"), workingText);
  const input = h("textarea", { rows: "1", placeholder: "New topic…", "aria-label": "Message", enterkeyhint: "enter", maxlength: "20000" }) as HTMLTextAreaElement;
  const sendBtn = h("button", { class: "send", type: "submit", "aria-label": "Send" }, icon(ICONS.send));
  const photoBtn = h("button", { class: "attach", type: "button", "aria-label": "Add a photo" }, icon(ICONS.photo));
  const fileInput = h("input", { type: "file", accept: "image/*", hidden: "" }) as HTMLInputElement;
  const attachment = h("div", { class: "attachment", hidden: "" });
  let photo: Photo | null = null;
  const form = h("form", {}, photoBtn, fileInput, input, sendBtn);
  // The message box: inside the open topic, or at the bottom for a new topic (SPEC §4.1 "Routing").
  const composer = h("div", { class: "composer-in" }, attachment, form);
  const footer = h("footer", { class: "composer" }, composer);
  // At the very end of the chat while a topic is open: closes it, and the bar at the bottom starts a new topic.
  // On a desktop (a fine pointer that hovers) Escape does it too, and the button says so.
  const desktop = matchMedia("(hover: hover) and (pointer: fine)").matches;
  const collapseAllBtn = h("button", { class: "cut collapse-all", type: "button", title: "Close the open topic" }, desktop ? "[collapse all (esc)]" : "[collapse all]");
  collapseAllBtn.onclick = () => view.open(null);
  if (desktop) {
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector("dialog.ask[open]")) return; // a question (dom.ts ask) takes Escape: Cancel
      // Settings or Memories open: the first Escape closes it, wherever the focus is; the next collapses
      // (2026-11-29: with the focus in the chat, Escape did nothing while Settings was open beside it).
      if (settingsUi || memoryUi || securityUi) {
        e.preventDefault();
        if (!securityUi?.clearFilter()) closePanes(); // Security's filter first, then the pane (2026-12-03)
        return;
      }
      if (document.querySelector("dialog[open]")) return; // any other dialog or popup takes Escape itself
      if (details?.closeOpen()) {
        e.preventDefault(); // open Details first, then the topic (2026-12-03)
      } else if (view.opened() !== null) {
        e.preventDefault();
        view.open(null);
      } else if (filterBox.value) {
        e.preventDefault();
        clearFilter(); // the last thing Escape does (2026-12-02)
      }
    });
    // Moving around by keyboard (2026-11-29), each said in the margin (keysHint).
    document.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const order = view.order();
        if (!order.length) return;
        e.preventDefault();
        const at = order.indexOf(view.opened() ?? -1);
        const up = e.key === "ArrowUp";
        const next = at < 0 ? (up ? order[order.length - 1] : order[0]) : order[Math.max(0, Math.min(order.length - 1, at + (up ? -1 : 1)))];
        view.open(next);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyN") {
        e.preventDefault();
        view.open(null);
        input.focus();
        return;
      }
      const typing = document.activeElement?.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']");
      if (e.key === "/" && !e.altKey && !e.ctrlKey && !e.metaKey && !typing) {
        e.preventDefault();
        input.focus();
      }
    });
  }
  // The keys, greyed in the empty margin of a wide window: no room, no hint (style.css .keys-hint).
  const key = (k: string, what: string) => h("div", {}, h("kbd", {}, k), ` ${what}`);
  const keysHint = h(
    "aside",
    { class: "keys-hint", "aria-hidden": "true" },
    key("Alt ↑ ↓", "previous / next topic"),
    key("Alt N", "new topic"),
    key("/", "type a message"),
    key("Ctrl F  Alt F", "filter topics"),
    key("Ctrl Enter", "send"),
    key("Esc", "close Settings, then the topic"),
  );
  keysHint.hidden = !desktop;
  // Above the message box's line, however tall the box grows (2026-12-01: the line crossed the hint).
  if (typeof ResizeObserver !== "undefined")
    new ResizeObserver(() => document.documentElement.style.setProperty("--composer-h", `${footer.offsetHeight}px`)).observe(footer);
  // A newer app is live: one tap loads it (2026-11-29: a window kept running yesterday's code for hours).
  const newVersion = h("div", { class: "new-version", hidden: "", role: "status" }, "A new version of sha is ready. ", h("button", { class: "btn primary", type: "button" }, "Reload"));
  (newVersion.querySelector("button") as HTMLButtonElement).onclick = () => location.reload();
  const checkVersion = async () => {
    if (BUILD === "dev" || !newVersion.hidden) return;
    try {
      const r = await fetch("/release.txt", { cache: "no-store" });
      const live = (await r.text()).split("\n")[0]?.split(" ")[1] ?? "";
      if (r.ok && live && !live.startsWith(BUILD)) newVersion.hidden = false;
    } catch {
      // offline: asked again later
    }
  };
  setInterval(checkVersion, 10 * 60_000);
  // Safari deletes a non-installed site's storage after 7 days without a visit, and the pairing with it (SPEC §9.2).
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const installed = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  const installHint = h("div", { class: "banner" }, "Safari may delete this pairing after 7 days without a visit. To keep sha on your Home Screen, add it (Share → Add to Home Screen) and pair it again there: it keeps its own data, so this pairing isn't in it.");
  installHint.hidden = !ios || installed;
  // The topic filter (SPEC §7.4 "Filter"): only the topics whose content matches, each with its count. This device
  // answers at once from what it keeps; the computer then answers from the whole history.
  const filterBox = h("input", { type: "search", class: "filter", placeholder: "Filter topics", "aria-label": "Filter topics", autocapitalize: "off", spellcheck: "false" }) as HTMLInputElement;
  const filterBar = h("div", { class: "filter-bar" }, filterBox);
  let searchId = 0; // only the answer to what's typed now counts
  let searchTimer = 0;
  app.replaceChildren(
    h("header", { class: "top" }, mark(), h("div", { class: "right" }, statusBox, live.el, securityBtn, memoryBtn, menu)),
    filterBar,
    installHint,
    banner,
    outdated,
    scroller,
    footer,
    keysHint,
    newVersion,
  );

  let busy = false;
  let busyTopic = 0; // the topic sha works in (SPEC §4.1)
  let behind = new Map<number, number>(); // topic → the topic its message waits for (SPEC §4.1)
  let wakingTopic = 0; // a topic that woke up on its own and works now: only its line shows it
  let historyStart = 1; // the first message the computer still holds (SPEC §3.8.1)
  // The chat view (src/view.ts): the items are its only state, and it draws everything from them.
  const view = chatView({
    col,
    scroller,
    working,
    composer,
    footer,
    collapseAll: collapseAllBtn,
    welcome: h("p", { class: "welcome-note" }, "Hi! I'm ", h("b", {}, "sha"), ", a truly private personal assistant, running on your own computer. Ask me anything, or say ", h("b", {}, "help"), "."),
    node,
    resolve: (_it, st, el) => applyState(el, st),
    dayLabel,
    busy: () => busy,
    busyTopic: () => busyTopic,
    waking: () => wakingTopic,
    behind: (n) => behind.get(n) ?? 0,
    strip: (n, sched, running) => scheduleStrip(client, n, sched, running),
    remove(n) {
      void ask(`Delete topic #${n}? Its messages go from your computer and all your devices, and it stops anything it was checking on.`, "Delete topic").then((yes) => {
        if (yes) void client.send({ t: "topic_delete", topic: n });
      });
    },
    opened(n) {
      input.placeholder = n ? `Reply in #${n}…` : "New topic…";
      switchDraft(n ?? 0);
      queueMicrotask(showStop); // Stop shows only in the topic sha works in
    },
    see(n, seq) {
      void client.send({ t: "seen", topic: n, seq });
    },
    async reply(n, text) {
      lastSend = Date.now();
      setTimeout(showStop, STOP_GRACE + 50);
      const cid = await client.say(text, undefined, n);
      showPending(cid, text, client.computer, undefined, n);
    },
    news(any) {
      tabDot(any);
    },
  });

  const toBottom = view.toBottom;

  function dayLabel(ts: number): string {
    return dayWords(ts, Date.now() / 1000);
  }

  /** Live diagnostics only while the app is on screen (SPEC §7.4): each reading is a saved step of the device's
   * encryption on the computer, so a hidden app asks for none. */
  function watchStats(): void {
    if (client?.computer) void client.send({ t: "stats_watch", on: document.visibilityState === "visible" });
  }
  let details: ReturnType<typeof detailsLines> | null = null; // each request's Details line (SPEC §7.4); made with the client
  // The person's connected accounts, shown as labels in replies (SPEC §7.4 "Labels"); asked once online.
  let accounts: string[] = [];
  let askedAccounts = false;
  function relabel(list: string[]): void {
    if (list.join() === accounts.join()) return;
    accounts = list;
    view.remake((it) => it.t === "msg" && it.role === "sha"); // drawn again with the labels
  }

  function node(it: Item): HTMLElement | null {
    if (it.t === "msg" && it.role === "me") {
      const el = h("div", { class: "me" }, String(it.text ?? ""));
      const img = it.image as { mime?: string; b64?: string } | undefined;
      if (isImage(img)) el.prepend(h("img", { class: "photo", alt: "Your photo", src: `data:${img.mime};base64,${img.b64}` }));
      return el;
    }
    if (it.t === "msg") {
      const text = String(it.text ?? "");
      const el = h("div", { class: "sha" });
      el.innerHTML = render(text, accounts); // html disabled; labels
      const img = it.image as { mime?: string; b64?: string } | undefined;
      if (isImage(img)) el.append(h("img", { class: "shot", alt: "Screenshot", src: `data:${img.mime};base64,${img.b64}` }));
      // When it came, at its foot (SPEC §7.4): the open topic's line no longer says it.
      if (text.trim() || img) el.append(h("time", { class: "msg-time" }, stamp(it.ts)));
      const run = typeof it.run === "string" ? it.run : "";
      if (run) {
        // A request's answer (SPEC §7.4): what it did is already in the chat, where each thing happened; its
        // Details line comes after the answer, closed, one click to open.
        const tail = details ? [details.line(it.seq, run)] : [];
        return h("div", { class: "sha-turn" }, ...(text.trim() || img ? [el] : []), ...tail);
      }
      // What a request did shows as its ✓ lines, where it happened (SPEC §7.4 "Action lines").
      return text.trim() || img ? el : null;
    }
    if (it.t === "approval") return approvalCard(it);
    // Where a request's work starts: nothing shows there; its Details line comes with the answer (SPEC §7.4).
    // A request's Details hang off its answer (`run`); a background check's are its own line, where it ran,
    // news or not (SPEC §7.4, 2026-12-03).
    if (it.t === "steps") return it.check === true && details && typeof it.task === "string" ? details.line(it.seq, it.task, true) : null;
    // One thing a request did, where it happened (SPEC §7.4 "Action lines"): the computer's line, not the model's.
    if (it.t === "act" && typeof it.text === "string") return h("div", { class: "act", role: "note", "aria-label": "sha did" }, h("span", { class: "tick", "aria-hidden": "true" }, "✓"), it.text);
    // The harness telling the person something about the topic (SPEC §4.1, §6.5 `note`): older messages left
    // sha's view. A divider where it happened, the computer's words.
    if (it.t === "note" && typeof it.text === "string") return h("div", { class: "note", role: "note" }, it.text);
    return null; // not shown
  }

  /** A message's time: HH:MM today, else its date too ("Wed, 2 of Dec 17:05"). */
  function stamp(ts: number): string {
    const d = new Date(ts * 1000);
    const clock = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return new Date().toDateString() === d.toDateString() ? clock : `${formatDate(d)} ${clock}`;
  }

  function approvalCard(it: Item): HTMLElement {
    const id = String(it.id);
    const fields = (it.fields as { label: string; value: string; editable: boolean; kind?: string }[]) ?? [];
    const buttons = (it.buttons as string[]) ?? ["Approve", "Decline"];
    const dl = h("dl", {});
    const inputs: (HTMLInputElement | HTMLTextAreaElement | null)[] = [];
    fields.forEach((f) => {
      const hidden: Record<string, string> = f.kind === "taps" ? { hidden: "" } : {}; // a check card's taps are made on the screenshot
      const cls = f.kind === "longtext" ? "long" : f.kind === "bool" ? "tick" : "";
      dl.append(h("dt", cls === "tick" ? { class: "tick", ...hidden } : hidden, f.label));
      // A tick reads as ✓ or —; only Edit makes it a checkbox.
      const dd = h("dd", cls ? { class: cls, ...hidden } : hidden, cls === "tick" ? (f.value === "true" ? "✓" : "—") : f.value);
      dl.append(dd);
      inputs.push(null);
    });
    const stateEl = h("div", { class: "state" });
    const actions = h("div", { class: "actions" });
    // The computer sends each card's icon (SPEC §6.5); a card from an older computer has none.
    const icon = typeof it.icon === "string" && it.icon.length <= 8 ? it.icon : "✋";
    const card = h("article", { class: `card card-${String(it.kind ?? "action")}` }, h("h3", {}, `${icon} ${String(it.title)}`));
    // Why this card is shown, as the computer's code decided it (SPEC §5.2, §7.4): one popup under the (i), shown
    // on hover and kept open by a click or tap (phones have no hover); a click elsewhere or Escape closes it.
    const why = typeof it.why === "string" ? it.why.trim() : "";
    if (why) {
      card.classList.add("has-why");
      card.append(...infoPopup(why, "Why am I asked?"));
    }
    const img = it.image as { mime?: string; b64?: string } | undefined;
    const shot = isImage(img) ? (h("img", { alt: "Screenshot of the page", src: `data:${img.mime};base64,${img.b64}` }) as HTMLImageElement) : null;
    // A check card (SPEC §3.4, §5.3): the person taps the screenshot where they'd click.
    const tapsAt = it.kind === "check" ? fields.findIndex((f) => f.kind === "taps") : -1;
    const taps: Tap[] = [];
    let showTaps = () => {};
    if (shot && tapsAt >= 0) {
      const frame = h("div", { class: "tap-frame" }, shot);
      const undo = h("button", { class: "btn", type: "button", disabled: "" }, "Undo last tap");
      showTaps = () => {
        for (const d of frame.querySelectorAll(".tap")) d.remove();
        taps.forEach((t, i) => {
          const dot = h("span", { class: "tap" }, String(i + 1));
          dot.style.left = `${(t.x / shot.naturalWidth) * 100}%`; // CSSOM, which the CSP allows
          dot.style.top = `${(t.y / shot.naturalHeight) * 100}%`;
          frame.append(dot);
        });
        undo.toggleAttribute("disabled", taps.length === 0);
        approve.textContent = checkButton(taps);
      };
      shot.addEventListener("click", (e) => {
        if (approve.hasAttribute("disabled") || taps.length >= MAX_TAPS) return;
        const tap = tapOnImage(e.clientX, e.clientY, shot.getBoundingClientRect(), { width: shot.naturalWidth, height: shot.naturalHeight });
        if (!tap) return;
        taps.push(tap);
        showTaps();
      });
      undo.onclick = () => {
        taps.pop();
        showTaps();
      };
      card.append(frame, h("p", { class: "fine" }, "Tap the picture where you'd click, then send your taps. When the check is done, tap “It's done”."), undo);
    } else if (shot) card.append(shot);
    // "Always allow for this topic" (SPEC §4.1, §5.3): on every action card; ticked, the same action isn't asked
    // again in this topic, its wakeups included, until it's done.
    const always = it.always === true ? (h("input", { type: "checkbox" }) as HTMLInputElement) : null;
    // `always_for`: what it covers, named on it (an open card's site: every address on it).
    const covers = typeof it.always_for === "string" && it.always_for ? ` for ${it.always_for}` : "";
    card.append(dl, ...(always ? [h("label", { class: "always" }, always, h("span", {}, `Always allow for this topic${covers}`))] : []), actions, stateEl);
    let editing = false;
    // A sign-in card's inputs are open from the start: the person types into them (SPEC §5.3). A check card's
    // only input is the screenshot.
    const openInputs = it.kind === "signin" || it.kind === "check";
    const inputFor = (f: (typeof fields)[number]): HTMLInputElement | HTMLTextAreaElement => {
      if (f.kind === "longtext") {
        const ta = h("textarea", { rows: "8", "aria-label": f.label }) as HTMLTextAreaElement;
        ta.value = f.value;
        return ta;
      }
      if (f.kind === "bool") {
        const box = h("input", { type: "checkbox", "aria-label": f.label }) as HTMLInputElement;
        box.checked = f.value === "true";
        return box;
      }
      if (f.kind === "secret") {
        // Never pre-filled, never stored: cleared as soon as it's sent. Codes get the phone's one-time-code fill.
        const code = /code|otp|pin|verif/i.test(f.label);
        return h("input", {
          type: code ? "text" : "password",
          autocomplete: code ? "one-time-code" : "off",
          ...(code ? { inputmode: "numeric" } : {}),
          "aria-label": f.label,
        }) as HTMLInputElement;
      }
      return h("input", { type: "text", value: f.value, "aria-label": f.label, ...(openInputs ? { autocomplete: "username" } : {}) }) as HTMLInputElement;
    };
    const valueOf = (f: (typeof fields)[number], i: number): string => {
      if (i === tapsAt) return tapsValue(taps);
      const inp = inputs[i];
      if (!inp) return f.value;
      return inp instanceof HTMLInputElement && inp.type === "checkbox" ? String(inp.checked) : inp.value;
    };
    const approve = h("button", { class: "primary", type: "button" }, buttons[0] ?? "Approve");
    const edit = buttons.length === 3 ? h("button", { type: "button" }, buttons[1]) : null;
    const decline = h("button", { type: "button" }, buttons[buttons.length - 1] ?? "Decline");
    actions.append(approve, ...(edit ? [edit] : []), decline);
    showTaps();
    const disable = (text: string) => {
      for (const b of actions.querySelectorAll("button")) b.setAttribute("disabled", "");
      stateEl.textContent = text;
    };
    approve.onclick = async () => {
      const values = fields.map(valueOf);
      const sent = await client.send({ t: "approval_reply", id, decision: "approve", ...(editing ? { values } : {}), ...(always?.checked ? { always: true } : {}) });
      fields.forEach((f, i) => {
        const inp = inputs[i];
        if (f.kind === "secret" && inp) inp.value = "";
      });
      if (sent) disable("Sending…");
    };
    decline.onclick = async () => {
      if (await client.send({ t: "approval_reply", id, decision: "decline" })) disable("Sending…");
    };
    if (edit)
      edit.onclick = () => {
        editing = true;
        edit.setAttribute("disabled", "");
        [...dl.querySelectorAll("dd")].forEach((dd, i) => {
          if (!fields[i].editable && fields[i].kind !== "bool") return; // a tick: Edit can revoke it
          const inp = inputFor(fields[i]);
          inputs[i] = inp;
          dd.replaceChildren(inp);
        });
        inputs.find(Boolean)?.focus();
      };
    if (openInputs) {
      editing = true;
      [...dl.querySelectorAll("dd")].forEach((dd, i) => {
        if (i === tapsAt) return;
        if (!fields[i].editable && fields[i].kind !== "bool") return;
        const inp = inputFor(fields[i]);
        if (inp instanceof HTMLInputElement && inp.type !== "checkbox")
          inp.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.isComposing) {
              e.preventDefault();
              approve.click();
            }
          });
        inputs[i] = inp;
        dd.replaceChildren(inp);
      });
    }
    return card;
  }

  /** A card's answer, on the card (the view calls it once per card). */
  function applyState(card: HTMLElement, st: string): void {
    for (const b of card.querySelectorAll("button")) b.setAttribute("disabled", "");
    for (const i of card.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
      i.setAttribute("disabled", "");
      if (i.type === "password" || i.autocomplete === "one-time-code") i.value = "";
    }
    const label: Record<string, string> = { approved: "✓ Approved", declined: "Declined", expired: "Expired", stopped: "Stopped", replaced: "Replaced by an edited version" };
    const el = card.querySelector(".state");
    if (el) el.textContent = label[st] ?? st;
  }

  function setStatus(connected: boolean, computer: boolean): void {
    dot.className = `dot${computer ? " on" : ""}`;
    statusText.textContent = !connected ? "Connecting…" : computer ? `${identity.home} · online` : `${identity.home} · offline`;
    banner.toggleAttribute("hidden", !connected || computer);
    banner.textContent = "Your sha computer is offline. What you write waits here and is sent when it's back.";
  }

  // The send button turns into Stop while sha works in the open topic (never in another one, nor in the bar for a
  // new topic), but only from 1.5 s after the last send, so a double tap
  // or a second tap on Send never cancels the message just sent (SPEC §7.4).
  const STOP_GRACE = 1500;
  let lastSend = 0;
  const stopMode = () => busy && view.opened() === busyTopic && !input.value.trim() && !photo && Date.now() - lastSend >= STOP_GRACE;
  /** sha started or stopped working: "sha is working…" shows in its topic, drawn by the view (which follows only
   * when the chat is at its end), and the send button may turn into Stop. */
  function setBusy(on: boolean): void {
    if (on !== busy) view.invalidate();
    busy = on;
    working.toggleAttribute("hidden", !on);
    showStop();
  }

  /** The send button: Stop or Send (what's typed, the photo, the open topic, the grace after a send). */
  function showStop(): void {
    const stop = stopMode();
    sendBtn.classList.toggle("stop", stop);
    sendBtn.replaceChildren(icon(stop ? ICONS.stop : ICONS.send));
    sendBtn.setAttribute("aria-label", stop ? "Stop" : "Send");
  }

  function showPending(cid: string, text: string, sent: boolean, image?: Photo, topic = 0): void {
    const el = h("div", { class: "me pending" }, text, h("span", { class: "note" }, sent ? "Sending…" : "Waiting for your computer"));
    if (image) el.prepend(h("img", { class: "photo", alt: "Your photo", src: `data:${image.mime};base64,${image.b64}` }));
    view.sending(cid, el, topic);
  }

  const client = new Client(store, identity, ratchet, settings, {
    item(it) {
      // Drawn on the next frame; it follows only if the chat is at its end (view.ts draw): reading up, or another
      // topic, nothing moves (2026-11-29). "Working" comes only from the computer (typing frames and the sync),
      // never guessed from what arrives (SPEC §3.3).
      view.add([it]);
    },
    waiting(list) {
      behind = new Map(list.map((w) => [w.topic, w.behind]));
      view.invalidate();
    },
    typing(on, queued, topic, wake) {
      if (wake) {
        // A wakeup (SPEC §4.1): moving dots on its topic's line; no "working…", no Stop.
        wakingTopic = on ? topic || wakingTopic : 0;
        view.invalidate();
        return;
      }
      // The model answers one request at a time for the household (SPEC §3.3): say when it's someone else's turn.
      workingText.textContent = queued ? " sha is finishing someone else's request first…" : " sha is working…";
      busyTopic = on ? topic || busyTopic : 0;
      setBusy(on);
      if (!on) details?.idle();
    },
    computerRelease(release) {
      outdated.toggleAttribute("hidden", !computerOutOfDate(APP_RELEASE, release));
    },
    status(s) {
      setStatus(s.connected, s.computer);
      if (!s.computer) live.hide();
      else watchStats(); // a reconnected computer has forgotten who's watching
      if (s.computer && !askedAccounts) {
        askedAccounts = true;
        void client.send({ t: "connections_request" });
        void client.send({ t: "topic_idle" }); // how long checks wait for a quiet household (topics.ts)
      }
      for (const [, el] of view.pendingEntries()) {
        const note = el.querySelector(".note");
        if (note) note.textContent = s.computer ? "Sending…" : "Waiting for your computer";
      }
    },
    history(older) {
      view.add(older); // the view keeps what's on screen in place as older messages go in above
      loadingOlder = false;
    },
    historyStart(start) {
      historyStart = Math.max(historyStart, start);
      view.dropBefore(start);
    },
    historySettings(days) {
      settingsUi?.showHistory(days);
    },
    memories(list, topics) {
      memoryUi?.show(list, topics);
    },
    search(id, found) {
      if (id !== searchId || !filterBox.value.trim()) return; // an answer to what was typed before
      view.filter(new Map(found.map((x) => [x.topic, x.count])));
    },
    security(items, openAny) {
      securityUi?.show(items, openAny);
    },
    topics(list) {
      view.topics(list);
    },
    devices(list) {
      settingsUi?.showDevices(list);
    },
    connections(emails, services) {
      relabel(emails);
      settingsUi?.showConnections(emails, services);
    },
    browser(list) {
      settingsUi?.showBrowser(list);
    },
    model(m) {
      settingsUi?.showModel(m);
    },
    trace(seq, events) {
      details?.trace(seq, events);
    },
    step(task, event) {
      details?.step(task, event);
    },
    stats(s) {
      live.show(s);
    },
    idle(seconds) {
      setIdleAfter(seconds);
    },
    seen(n, seq) {
      view.seen(n, seq);
    },
    report(msg) {
      settingsUi?.onReport(msg);
    },
    error(code) {
      if (code === "bad_model") settingsUi?.modelNote("That model isn't on your computer. Run `sha models` there to download it.");
      if (code === "bad_site") settingsUi?.browserNote("That isn't a web site's name. Type it like waitrose.com.");
      if (code === "other_tab") screen(mark(), h("h1", {}, "sha is open somewhere else"), h("p", {}, "This device connected again from another tab or window."));
      if (code === "pin") screen(mark(), h("h1", {}, "Gateway key changed"), h("p", { class: "error" }, "The gateway's key no longer matches the one from pairing, so sha won't connect. Pair this device again."));
    },
    async revoked() {
      client.stop();
      await store.wipe();
      screen(mark(), h("h1", {}, "This device was unpaired"), h("p", {}, "Its keys and cached messages were deleted. Pair it again with a new QR code from your computer."));
    },
  });
  details = detailsLines(client);

  // cached messages first
  // The device keeps the last 5 days (SPEC §7.5); older messages come from the computer on scroll.
  await pruneCache(store, settings);
  const cached = await store.items();
  view.add(cached);
  // a pending approval's card stays usable only if no state was recorded for it
  for (const m of await store.outbox()) showPending(m.cid, m.text, false, m.image, m.topic ?? 0);
  view.draw();
  toBottom();
  setStatus(false, false);
  await client.start();

  filterBox.addEventListener("input", () => {
    const q = filterBox.value.trim();
    clearTimeout(searchTimer);
    searchId += 1;
    if (!q) return view.filter(null);
    view.filter(view.localMatches(q));
    const id = searchId;
    searchTimer = window.setTimeout(() => void client.send({ t: "search", q, id }), 250);
  });
  // Ctrl/Cmd+F or Alt+F goes to the filter, not the browser's find: that only finds what's drawn, and the filter searches
  // everything (2026-11-30).
  document.addEventListener("keydown", (e) => {
    const ctrlF = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f";
    const altF = e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyF"; // as Alt N and Alt ↑ ↓; e.code: Alt+F types ƒ on a Mac
    if ((ctrlF || altF) && !e.shiftKey) {
      e.preventDefault();
      filterBox.focus();
      filterBox.select();
    }
  });
  function clearFilter(): void {
    filterBox.value = "";
    filterBox.dispatchEvent(new Event("input"));
  }
  filterBox.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !filterBox.value) return;
    e.preventDefault();
    e.stopPropagation(); // Escape here clears the filter, not the open topic
    clearFilter();
  });

  // older history on demand
  let loadingOlder = false;
  scroller.addEventListener("scroll", () => {
    const first = view.oldest();
    if (scroller.scrollTop < 40 && !loadingOlder && first > historyStart && first !== Infinity && client.computer) {
      loadingOlder = true;
      void client.send({ t: "history_request", before: first, limit: 50 });
    }
  });

  // composer
  const grow = () => {
    // scrollHeight leaves out the border, so the box was 2px short and always scrollable: count it in, and only
    // let the box scroll once it's at its tallest.
    input.style.height = "auto";
    const full = input.scrollHeight + input.offsetHeight - input.clientHeight;
    const max = window.innerHeight * 0.4;
    input.style.height = `${Math.min(full, max)}px`;
    input.style.overflowY = full > max ? "auto" : "hidden";
    showStop();
  };
  input.addEventListener("input", grow);
  requestAnimationFrame(grow);
  function setPhoto(p: Photo | null): void {
    photo = p;
    attachment.replaceChildren();
    attachment.hidden = !p;
    if (p) {
      const remove = h("button", { type: "button", "aria-label": "Remove the photo" }, icon(ICONS.close));
      remove.onclick = () => setPhoto(null);
      attachment.append(h("img", { alt: "Photo to send", src: `data:${p.mime};base64,${p.b64}` }), remove);
    }
    showStop();
  }
  /** What's typed, kept for its topic (drafts above). */
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  function keepDraft(): void {
    if (input.value) drafts[draftTopic] = input.value;
    else delete drafts[draftTopic];
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => void store.put("drafts", drafts), 400);
  }
  input.addEventListener("input", keepDraft);
  // An image dropped on the app attaches as the photo, as a pasted one does (2026-11-29).
  document.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files") && !document.querySelector("dialog[open]")) e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (!file || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    input.focus();
    void shrinkPhoto(file).then(setPhoto, () => void tell("That photo couldn't be used. Try another one, or a screenshot of it."));
  });
  photoBtn.onclick = () => fileInput.click();
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      setPhoto(await shrinkPhoto(file));
      input.focus();
    } catch {
      setPhoto(null);
      void tell("That photo couldn't be used. Try another one, or a screenshot of it.");
    }
  });
  input.addEventListener("keydown", (e) => {
    // Enter is a new line (SPEC §7.4); the send button or Ctrl/Cmd+Enter sends. With "Enter sends" on, Enter sends
    // and Shift+Enter is the new line.
    const sends = e.ctrlKey || e.metaKey || (client.settings.enterSends && !e.shiftKey);
    if (e.key === "Enter" && sends && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  // Typing or pasting anywhere goes to the message box (SPEC §7.4), unless something else that takes text has the
  // focus (a card's fields, Settings, a dialog).
  const takesText = (el: Element | null) =>
    !!el && (el.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']") || !!el.closest("dialog[open]"));
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length !== 1 || takesText(document.activeElement) || document.querySelector("dialog[open]")) return;
    input.focus(); // the key lands in the box: focus moves before the browser inserts it
  });
  // An image pasted attaches as the photo, the message box focused or not (2026-11-29: pasting one into the box
  // did nothing: it takes text, so this stood back, and a text box drops an image).
  document.addEventListener("paste", (e) => {
    const inBox = document.activeElement === input;
    if ((!inBox && takesText(document.activeElement)) || document.querySelector("dialog[open]")) return;
    const data = e.clipboardData;
    if (!data) return;
    const file =
      [...data.files].find((f) => f.type.startsWith("image/")) ??
      [...data.items].find((i) => i.kind === "file" && i.type.startsWith("image/"))?.getAsFile() ??
      undefined;
    if (file) {
      e.preventDefault();
      input.focus();
      void shrinkPhoto(file).then(setPhoto, () => void tell("That photo couldn't be used. Try another one, or a screenshot of it."));
      return;
    }
    if (inBox) return; // text into the box itself: the browser pastes it
    e.preventDefault();
    input.focus();
    const text = data.getData("text/plain");
    if (!text) return;
    const at = input.selectionStart ?? input.value.length;
    input.setRangeText(text, at, input.selectionEnd ?? at, "end");
    input.dispatchEvent(new Event("input")); // grows the box, and turns Stop back into Send
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text && !photo) {
      if (stopMode()) await client.send({ t: "stop", topic: busyTopic });
      return;
    }
    const image = photo ?? undefined;
    input.value = "";
    keepDraft();
    setPhoto(null);
    lastSend = Date.now();
    setTimeout(showStop, STOP_GRACE + 50);
    grow();
    const topic = view.opened() ?? 0; // the open topic, or a new one (SPEC §4.1 "Routing")
    const cid = await client.say(text, image, topic);
    showPending(cid, text, client.computer, image, topic);
  });

  // Settings, Memory and Security share the side pane: each button toggles its own, and opening one closes the other.
  let settingsUi: SettingsUi | null = null;
  let memoryUi: MemoryUi | null = null;
  let securityUi: SecurityUi | null = null;
  const closePanes = () => {
    settingsUi?.close();
    memoryUi?.close();
    securityUi?.close();
  };
  menu.onclick = () => {
    if (settingsUi) return settingsUi.close();
    closePanes();
    settingsUi = openSettings(store, client, () => (settingsUi = null));
  };
  memoryBtn.onclick = () => {
    if (memoryUi) return memoryUi.close();
    closePanes();
    memoryUi = openMemory(client, () => (memoryUi = null));
  };
  securityBtn.onclick = () => {
    if (securityUi) return securityUi.close();
    closePanes();
    securityUi = openSecurity(client, () => (securityUi = null));
  };

  // Back (Android's edge swipe, the browser's button) does what Escape does on a desktop, one thing at a time: a
  // question is cancelled, Settings or Memory closes, the open topic collapses, and last the filter is cleared
  // (2026-12-02). With all that done it leaves the app, as Back does anywhere (2026-11-30). So a history entry of our own sits on top only while something is
  // open, added after a tap or key (Chrome skips entries a page adds without one) and taken off once all is closed.
  const anyOpen = () => view.opened() !== null || !!details?.anyOpen() || !!settingsUi || !!memoryUi || !!securityUi || !!filterBox.value || !!document.querySelector("dialog[open]");
  let held = !!(history.state as { sha?: number } | null)?.sha; // a reload on our entry: it's still there
  let unholding = false; // our history.back() is on its way: its popstate isn't the person's Back
  const holdBack = () => {
    if (unholding) return;
    const open = anyOpen();
    if (open && !held) {
      history.pushState({ sha: 1 }, "");
      held = true;
    } else if (!open && held) {
      held = false;
      unholding = true;
      history.back();
    }
  };
  const holdSoon = () => setTimeout(holdBack, 0);
  document.addEventListener("click", holdSoon, true);
  document.addEventListener("keydown", holdSoon, true);
  window.addEventListener("popstate", () => {
    if (unholding) {
      unholding = false;
      holdBack(); // opened again meanwhile
      return;
    }
    held = false;
    const dialog = document.querySelector<HTMLDialogElement>("dialog.ask[open]");
    const other = document.querySelector<HTMLDialogElement>("dialog[open]:not(.sheet)");
    if (dialog) dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    else if (securityUi?.clearFilter()) {
      // Security's filter first, then the pane (2026-12-03)
    } else if (settingsUi || memoryUi || securityUi) closePanes();
    else if (other) {
      if (other.dispatchEvent(new Event("cancel", { cancelable: true }))) other.close();
    } else if (details?.closeOpen()) {
      // open Details close before their topic (2026-12-03)
    } else if (view.opened() !== null) view.open(null);
    else if (filterBox.value) clearFilter();
    holdBack(); // more left open: Back again closes the next
  });
  // Looked at again: drawn again (a day may have turned, so "Today" and "Yesterday" move); where it was scrolled
  // stays (2026-11-29: switching desktops and back to the browser jumped the chat to its end).
  document.addEventListener("visibilitychange", () => {
    watchStats();
    if (document.visibilityState !== "visible") return;
    view.invalidate();
    view.look();
    void checkVersion();
  });
  addEventListener("focus", () => view.look()); // back to this window: what's on screen is seen now

  // keep the cache window: prune every hour while open
  setInterval(() => {
    void pruneCache(store, client.settings);
  }, 3_600_000);

  if ("serviceWorker" in navigator && import.meta.env.PROD) void navigator.serviceWorker.register("/sw.js");
}

void boot();

/** A dot on the tab's icon while a topic has something the person hasn't seen (2026-11-29: "like WhatsApp"). */
let plainIcons: [HTMLLinkElement, string][] | null = null;
let dotted: Promise<string> | null = null;
let dotOn = false;
function tabDot(on: boolean): void {
  if (on === dotOn) return;
  dotOn = on;
  plainIcons ??= [...document.querySelectorAll<HTMLLinkElement>("link[rel='icon']")].map((l) => [l, l.href]);
  if (!on) {
    for (const [l, href] of plainIcons) l.href = href;
    return;
  }
  dotted ??= new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = c.height = 64;
      const g = c.getContext("2d");
      if (!g) return resolve("");
      g.drawImage(img, 0, 0, 64, 64);
      g.beginPath();
      g.arc(48, 16, 14, 0, 2 * Math.PI);
      g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#E8A33D";
      g.fill();
      g.lineWidth = 4;
      g.strokeStyle = "#fff";
      g.stroke();
      resolve(c.toDataURL("image/png"));
    };
    img.onerror = () => resolve("");
    img.src = "/sha-s-192.png";
  });
  void dotted.then((url) => {
    if (url && dotOn) for (const [l] of plainIcons ?? []) l.href = url; // still wanted when it's drawn
  });
}
