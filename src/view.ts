// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
// The chat view (SPEC §4.1, §7.4). `items` is the only state; draw() derives everything shown from it: the topics,
// oldest to newest by their last message, grouped by day, then Needs input; one topic open at a time, with the
// composer inside it; the rest one line each. Each item's element is made once and kept, so a card keeps what's
// typed in it. Everything else only changes the state and calls invalidate().
import { type Schedule, type Topic, type TopicMeta, lineTime, groups, nextTime, topicsOf } from "./fold";
import type { Item } from "./store";

export interface ViewDeps {
  col: HTMLElement; // where the chat goes
  scroller: HTMLElement; // what scrolls
  working: HTMLElement; // "sha is working…", in the topic it works in
  composer: HTMLElement; // the message box: inside the open topic, or in `footer` for a new topic
  footer: HTMLElement; // the bar at the bottom: shown only when every topic is collapsed
  node(it: Item): HTMLElement | null; // an item's element (null: not shown)
  resolve(it: Item, state: string, el: HTMLElement): void; // show a card's answer on its element
  dayLabel(ts: number): string;
  busy(): boolean; // a request or wakeup is running
  busyTopic(): number; // the topic it works in (0: not known)
  waking?(): number; // a topic that woke up on its own and works now (0: none): its line shows it, nothing else
  behind?(n: number): number; // the topic n's message waits for (0: none), SPEC §4.1 "One run per topic"
  strip?(n: number, s: Schedule, running: boolean): HTMLElement; // a scheduled topic's strip (SPEC §4.1); `running`: its Stop works
  remove?(n: number): void; // the open topic's Delete topic (SPEC §4.1)
  collapseAll?: HTMLElement; // [collapse all]: at the very end of the chat, while a topic is open
  welcome?: HTMLElement; // what sha is, while there are no topics yet (SPEC §7.4): the app's words, not a message
  opened?(n: number | null): void; // the open topic changed (the composer's placeholder)
  frame?: (fn: () => void) => void; // requestAnimationFrame (tests: run now)
  see?(topic: number, seq: number): void; // the person saw topic up to seq here: tell the computer (SPEC §4.1 "Seen")
  news?(any: boolean): void; // whether any topic has something the person hasn't seen (the tab's icon)
  looking?(): boolean; // the person is looking at the app (tests: always)
  reply?(topic: number, text: string): void; // a quick reply tapped: sent as the person's message (SPEC §7.4)
}

/** Lower case, accents off: "Café" finds "cafe" (as the computer's search.fold). */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The prompt bar's parts, in the person's words (SPEC §7.4). */
export const PART_NAMES: Record<string, string> = {
  system: "System prompt",
  tools: "Tool definitions",
  context: "Context: today, you, what sha remembers",
  topic: "This topic's messages",
  notes: "sha's notes on this topic",
  request: "This request",
};

/** What a person reads in a chat item, for the filter (as the computer's search.item_text). */
export function itemText(it: Item): string {
  if (it.t === "msg" || it.t === "act") return typeof it.text === "string" ? it.text : "";
  if (it.t === "approval") {
    const fields = Array.isArray(it.fields) ? (it.fields as { value?: unknown; kind?: unknown }[]) : [];
    return `${typeof it.title === "string" ? it.title : ""} ${fields.filter((f) => f && f.kind !== "secret").map((f) => String(f.value ?? "")).join(" ")}`;
  }
  return "";
}

export function chatView(d: ViewDeps) {
  const items = new Map<number, Item>();
  const els = new Map<number, HTMLElement>();
  const pending = new Map<string, { el: HTMLElement; topic: number }>(); // sent from here, not echoed back yet
  const lines = new Map<number, HTMLElement>(); // each topic's line
  const boxes = new Map<number, HTMLElement>(); // the open topic's box
  const strips = new Map<number, { key: string; el: HTMLElement }>();
  const heads = new Map<string, HTMLElement>();
  const removers = new Map<number, HTMLElement>(); // each open topic's Delete topic button
  const answered = new Set<number>(); // cards already shown as answered
  const replyRows = new Map<number, HTMLElement>(); // quick replies, by the message's seq
  const synced = new Map<number, TopicMeta>(); // the sync's list of topics (SPEC §6.5)
  const frame = d.frame ?? ((fn: () => void) => requestAnimationFrame(fn));
  let open: number | null = null;
  let queued = false;
  let wantBottom = false;
  let scrollTo: number | null = null; // a topic just opened: its end comes to the bottom on the next draw
  let collapsed: { n: number; top: number } | null = null; // a topic just collapsed: its line stays where it was
  const seenHere = new Map<number, number>(); // marks seen on this device or told by another, not in the meta yet
  const looking = d.looking ?? (() => document.visibilityState === "visible" && document.hasFocus());
  // ↓: floating at the bottom of the chat while its end (the open topic's, else the chat's) is below the screen, and
  // goes there; it turns into ↓ new while the open topic has something the person hasn't seen (SPEC §4.1 "Seen",
  // 2026-11-30). Another topic's news never turns it.
  const newBelow = document.createElement("button");
  newBelow.type = "button";
  newBelow.className = "new-below";
  newBelow.hidden = true;
  /** How far the end is below the screen, in pixels: the open topic's (its box ends with its message box), else the
   * chat's. */
  const toEnd = () => {
    const box = open === null ? undefined : boxes.get(open);
    if (box?.isConnected) return box.getBoundingClientRect().bottom - d.scroller.getBoundingClientRect().bottom;
    return d.scroller.scrollHeight - d.scroller.scrollTop - d.scroller.clientHeight;
  };
  newBelow.onclick = () => {
    d.scroller.scrollTop += toEnd() + 8;
  };
  function showEnd(): void {
    const fresh = open !== null && unseenEls().length > 0;
    newBelow.hidden = !fresh && toEnd() < 80;
    if (newBelow.hidden) return;
    newBelow.textContent = fresh ? "↓ new" : "↓";
    newBelow.title = open === null ? "Go to the end" : "Go to the end of this topic";
    // Just above the chat's bottom edge: over the message box at the bottom, never on it.
    newBelow.style.bottom = `${Math.max(0, window.innerHeight - d.scroller.getBoundingClientRect().bottom) + 14}px`;
  }
  document.body.append(newBelow);

  const atBottom = () => d.scroller.scrollHeight - d.scroller.scrollTop - d.scroller.clientHeight < 80;
  const toBottom = () => (d.scroller.scrollTop = d.scroller.scrollHeight);

  /** What's on screen, where it is: the chat's own rows, and inside the open topic its messages. */
  function onScreen(): [Element, number][] {
    const view = d.scroller.getBoundingClientRect();
    const out: [Element, number][] = [];
    const look = (parent: Element) => {
      for (const el of parent.children) {
        const r = el.getBoundingClientRect();
        if (r.bottom <= view.top || r.top >= view.bottom) continue;
        out.push([el, r.top]);
        if (open !== null && boxes.get(open) === el) look(el);
      }
    };
    look(d.col);
    return out;
  }

  /** Keep what was on screen where it was: by how far most of it moved, so a topic's line that went to the end
   * (a new message in a topic above, SPEC §4.1) doesn't take the view with it. */
  function keep(before: [Element, number][]): boolean {
    const moved = new Map<number, number>();
    for (const [el, top] of before) {
      if (!d.col.contains(el)) continue; // gone from the chat
      const by = Math.round(el.getBoundingClientRect().top - top);
      moved.set(by, (moved.get(by) ?? 0) + 1);
    }
    if (moved.size === 0) return false;
    const [by] = [...moved.entries()].sort((a, b) => b[1] - a[1])[0];
    d.scroller.scrollTop += by;
    return true;
  }

  /** The open topic's unseen elements, in order. */
  function unseenEls(): HTMLElement[] {
    const t = open === null ? undefined : listed.find((x) => x.n === open);
    return (t?.unseen ?? []).map((seq) => els.get(seq)).filter((el): el is HTMLElement => !!el && d.col.contains(el));
  }

  /** What's on screen in the open topic while the person looks is seen: the mark moves on, here and on the
   * computer, and the ↓ button says new while something in it is unseen. */
  let seenTimer: ReturnType<typeof setTimeout> | null = null;
  function checkSeen(): void {
    seenTimer = null;
    if (open === null) return showEnd();
    const view = d.scroller.getBoundingClientRect();
    if (looking()) {
      let upTo = 0;
      for (const el of unseenEls()) {
        const r = el.getBoundingClientRect();
        if (r.bottom > view.top && r.top < view.bottom) upTo = Math.max(upTo, Number(el.dataset.seq));
      }
      if (upTo > (seenHere.get(open) ?? 0)) {
        seenHere.set(open, upTo);
        d.see?.(open, upTo);
        invalidate();
      }
    }
    showEnd();
  }
  function seeSoon(): void {
    if (seenTimer === null) seenTimer = setTimeout(checkSeen, 300);
  }
  d.scroller.addEventListener("scroll", seeSoon, { passive: true });
  window.addEventListener("resize", seeSoon); // the keyboard opening or closing moves the chat's bottom edge

  function elementFor(it: Item): HTMLElement | null {
    let el = els.get(it.seq);
    if (!el) {
      let made: HTMLElement | null;
      try {
        made = d.node(it);
      } catch (e) {
        // One item that can't be drawn must not break the chat on every open (SHA-17): show it as plain text
        console.error("item not drawn", e);
        made = document.createElement("div");
        made.className = "sha";
        made.textContent = String((it as { text?: unknown }).text ?? "");
      }
      if (!made) return null;
      made.dataset.seq = String(it.seq);
      els.set(it.seq, made);
      el = made;
    }
    return el;
  }

  function setOpen(n: number | null): void {
    if (n === open) return;
    // Collapsing keeps the topic's line where it is on screen, or at the top if it had scrolled above it
    // (2026-11-29: collapsing jumped the chat to its end).
    const was = open === null ? undefined : lines.get(open);
    if (n === null && was) collapsed = { n: open as number, top: Math.max(8, was.getBoundingClientRect().top - d.scroller.getBoundingClientRect().top) };
    open = n;
    if (n !== null) scrollTo = n;
    d.opened?.(n);
    invalidate();
  }

  function head(label: string): HTMLElement {
    let el = heads.get(label);
    if (!el) {
      el = document.createElement("div");
      el.className = label === "Needs input" ? "day needs" : "day";
      el.textContent = label;
      heads.set(label, el);
    }
    return el;
  }

  let listed: Topic[] = []; // the topics as last drawn
  let order: number[] = []; // their numbers in the order on screen (Needs input last)

  /** Why topic t's message hasn't been answered yet: another topic's run comes first. "" when it hasn't one. */
  function behindWords(t: Topic): { icon: string; line: string } | null {
    const a = d.behind?.(t.n) ?? 0;
    if (!a) return null;
    return listed.find((x) => x.n === a)?.needsInput
      ? { icon: `Waiting for your answer in #${a}`, line: `sha will answer once you reply in #${a}.` }
      : { icon: `Waiting for #${a} to finish`, line: `sha will answer once #${a} is done.` };
  }

  const behindLines = new Map<number, HTMLElement>();
  function behindLine(n: number, text: string): HTMLElement {
    let el = behindLines.get(n);
    if (!el) {
      el = document.createElement("div");
      el.className = "working behind";
      el.setAttribute("role", "status");
      behindLines.set(n, el);
    }
    if (el.textContent !== text) el.textContent = text;
    return el;
  }

  /** A topic's state, as one icon on its line (SPEC §4.1 "Icons"). */
  function stateIcon(t: Topic): HTMLElement | null {
    const span = (cls: string, text: string, label: string) => {
      const el = document.createElement("span");
      el.className = `state-icon ${cls}`;
      el.textContent = text;
      el.title = label;
      el.setAttribute("aria-label", label);
      return el;
    };
    // A card waiting on the person comes first: a wakeup's card leaves its dots on (SPEC §4.1).
    if (t.needsInput) return span("waiting", "●", "Waiting on you");
    if ((d.busy() && d.busyTopic() === t.n) || d.waking?.() === t.n) {
      const dots = span("running", "", "sha is working on it"); // the dots of "sha is working…", moving
      // On the clock: the line is drawn again often, and a fresh element would start its blink over each time.
      const at = Date.now() % 1200;
      dots.append(
        ...[0, 1, 2].map((i) => {
          const dot = document.createElement("i");
          dot.style.animationDelay = `${i * 200 - at}ms`;
          return dot;
        }),
      );
      return dots;
    }
    const behind = behindWords(t);
    if (behind) {
      // Two bars drawn in CSS: the ⏸ character shows as a coloured emoji on phones.
      const bars = span("behind", "", behind.icon);
      bars.append(document.createElement("i"), document.createElement("i"));
      return bars;
    }
    if (t.state === "scheduled" && t.schedule) {
      return span("scheduled", t.schedule.paused ? "⏱" : `⏱ ${nextTime(t.schedule.next)}`, "Checks on its own");
    }
    if (t.state === "done") return span("done", "✓", "Done");
    if (t.state === "failed") return span("failed", "!", "Couldn't be done");
    return null;
  }

  // The topic filter (SPEC §7.4 "Filter"): topic → how many of its items match; null when not filtering.
  let matches: Map<number, number> | null = null;

  function line(t: Topic): HTMLElement {
    let el = lines.get(t.n);
    if (!el) {
      el = document.createElement("div");
      el.className = "fold";
      el.setAttribute("role", "button");
      el.tabIndex = 0;
      const n = t.n;
      const toggle = () => {
        setOpen(open === n ? null : n);
      };
      // A long press shows the whole title, scrolling it along (2026-12-01): the line stays one line, cut short.
      let held = 0;
      let revealed = false;
      const line = el;
      line.onpointerdown = () => {
        revealed = false;
        held = window.setTimeout(() => {
          const title = line.querySelector<HTMLElement>(".title");
          if (!title || title.scrollWidth <= title.clientWidth) return; // it all shows already
          revealed = true;
          const shift = title.scrollWidth - title.clientWidth;
          title.style.setProperty("--shift", `-${shift}px`);
          title.style.setProperty("--reveal-time", `${Math.max(1.2, shift / 60)}s`);
          title.classList.remove("reveal");
          void title.offsetWidth; // restart the animation
          title.classList.add("reveal");
          title.onanimationend = () => title.classList.remove("reveal");
        }, 450);
      };
      line.onpointerup = line.onpointerleave = line.onpointercancel = () => clearTimeout(held);
      line.oncontextmenu = (e) => {
        if (revealed) e.preventDefault(); // a long touch isn't a menu
      };
      el.onclick = () => {
        if (revealed) {
          revealed = false; // the press that showed the title doesn't also open the topic
          return;
        }
        toggle();
      };
      el.onkeydown = (e) => {
        if (e.target === el && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          toggle();
        }
      };
      lines.set(t.n, el);
    }
    const isOpen = open === t.n;
    const chevron = document.createElement("span");
    chevron.className = "chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = isOpen ? "▾" : "▸";
    const num = document.createElement("span"); // its number, to ask sha about it ("topic 12")
    num.className = "num";
    num.textContent = t.n ? String(t.n) : "";
    const title = document.createElement("span");
    title.className = "title";
    const titleText = document.createElement("span"); // what scrolls on a long press
    titleText.textContent = t.title;
    title.append(titleText);
    const time = document.createElement("time");
    time.textContent = lineTime(t.last);
    const icon = stateIcon(t);
    // Open, its messages say when they came; closed, the line says when the last one did. How full the prompt got
    // is the bar under its message box now (2026-12-03), not a number here.
    const corner = isOpen ? [] : [time];
    // Something new in it the person hasn't seen (SPEC §4.1 "Seen"): a dot, no count.
    const fresh = !isOpen && t.unseen.length ? [Object.assign(document.createElement("span"), { className: "new-dot", title: "New" })] : [];
    const hits = matches?.get(t.n) ?? 0;
    const count = hits ? [Object.assign(document.createElement("span"), { className: "match-count", textContent: String(hits), title: `${hits} ${hits === 1 ? "match" : "matches"}` })] : [];
    el.replaceChildren(chevron, ...(t.n ? [num] : []), title, ...count, ...(icon ? [icon] : []), ...fresh, ...corner);
    if (t.needsInput && t.question && !isOpen) {
      const q = document.createElement("span");
      q.className = "question";
      q.textContent = t.question;
      el.append(q);
    }
    el.classList.toggle("open", isOpen);
    el.setAttribute("aria-label", `${t.n ? `Topic ${t.n}: ` : ""}${t.title} · ${time.textContent}`);
    el.setAttribute("aria-expanded", String(isOpen));
    return el;
  }

  function stripFor(t: Topic): HTMLElement | null {
    if (!t.schedule || !d.strip) return null;
    const running = d.waking?.() === t.n || (d.busy() && d.busyTopic() === t.n); // its Stop works only then
    const key = JSON.stringify(t.schedule) + running;
    let s = strips.get(t.n);
    if (!s || s.key !== key) {
      s = { key, el: d.strip(t.n, t.schedule, running) };
      strips.set(t.n, s);
    }
    return s.el;
  }

  function box(t: Topic, states: Map<string, string>): HTMLElement {
    let el = boxes.get(t.n);
    if (!el) {
      el = document.createElement("section");
      el.className = "topic-box";
      boxes.set(t.n, el);
    }
    const want: Node[] = [line(t)];
    if (d.remove && t.n) want.push(remover(t.n)); // at its top, under its line
    // The strip is at the end, over the message box, always (2026-11-30: "move the scheduled poll stick to
    // bottom... let's be bottom centric"): an opened topic shows its end.
    const strip = stripFor(t);
    for (const it of t.items) {
      const node = elementFor(it);
      if (!node) continue;
      want.push(node);
      const state = it.t === "approval" ? states.get(String(it.id)) : undefined;
      if (state && !answered.has(it.seq)) {
        answered.add(it.seq);
        d.resolve(it, state, node);
      }
    }
    const sent = [...pending.values()].filter((p) => p.topic === t.n);
    const working = d.busy() && d.busyTopic() === t.n;
    const quick = sent.length || working || t.needsInput ? null : repliesFor(t);
    if (quick) want.push(quick);
    want.push(...sent.map((p) => p.el));
    if (working) want.push(d.working);
    const behind = working ? null : behindWords(t);
    if (behind) want.push(behindLine(t.n, behind.line));
    if (strip) want.push(strip);
    want.push(d.composer);
    const bar = promptBar(t);
    if (bar) want.push(bar);
    place(el, want);
    return el;
  }

  /** The prompt bar (SPEC §7.4): under the open topic's message box, its full width the model's window, filled by
   * what the topic's latest request held, one colour per part; each part's name and tokens on hover. */
  const bars = new Map<number, HTMLElement>();
  function promptBar(t: Topic): HTMLElement | null {
    if (!t.prompt || !t.prompt.parts.length) return null;
    let el = bars.get(t.n);
    if (!el) {
      el = document.createElement("div");
      el.className = "prompt-bar";
      bars.set(t.n, el);
    }
    const { window: size, parts } = t.prompt;
    const total = parts.reduce((s, [, n]) => s + n, 0);
    // Hovered, every part with its tokens and share of the window (2026-12-03).
    const pct = (n: number) => `${((100 * n) / size).toFixed(n && (100 * n) / size < 1 ? 1 : 0)}%`;
    el.title = [
      `Prompt: ${total.toLocaleString()} of ${size.toLocaleString()} tokens (${pct(total)})`,
      ...parts.map(([kind, n]) => `${PART_NAMES[kind] ?? kind}: ${n.toLocaleString()} (${pct(n)})`),
    ].join("\n");
    el.setAttribute("aria-label", el.title.replaceAll("\n", "; "));
    el.replaceChildren(
      ...parts.map(([kind, n]) => {
        const seg = document.createElement("span");
        seg.className = `part ${kind}`;
        seg.style.width = `${(100 * n) / size}%`;
        seg.title = el!.title; // the whole list, wherever on the bar the pointer is
        return seg;
      }),
    );
    return el;
  }

  /** Quick replies (SPEC §7.4): buttons under sha's message while it's the topic's latest word, nothing sent or
   * running since; a tap sends that text in the topic, as if typed. */
  function repliesFor(t: Topic): HTMLElement | null {
    const last = [...t.items].reverse().find((it) => it.t === "msg" || it.t === "approval");
    const replies = last?.t === "msg" && last.role === "sha" && Array.isArray(last.replies) ? last.replies : [];
    const texts = replies.filter((r): r is string => typeof r === "string" && r.trim() !== "");
    if (!last || !texts.length || !d.reply) return null;
    let row = replyRows.get(last.seq);
    if (!row) {
      row = document.createElement("div");
      row.className = "quick-replies";
      for (const text of texts) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "quick-reply";
        b.textContent = text;
        b.onclick = () => d.reply?.(t.n, text);
        row.append(b);
      }
      replyRows.set(last.seq, row);
    }
    return row;
  }

  function remover(n: number): HTMLElement {
    let el = removers.get(n);
    if (!el) {
      el = document.createElement("button");
      el.className = "cut remove";
      (el as HTMLButtonElement).type = "button";
      el.textContent = "Delete topic";
      el.title = "Delete this topic, its messages and anything it checks on";
      el.onclick = () => d.remove?.(n);
      removers.set(n, el);
    }
    return el;
  }

  /** Put `want` in `parent`, in order, moving only what's out of place, so a card being typed into keeps its
   * focus. */
  function place(parent: HTMLElement, want: Node[]): void {
    let cur = parent.firstChild;
    for (const n of want) {
      if (n === cur) cur = cur.nextSibling;
      else parent.insertBefore(n, cur);
    }
    while (cur) {
      const next = cur.nextSibling;
      cur.remove();
      cur = next;
    }
  }

  function draw(): void {
    queued = false;
    // Only the person's own action moves the view (sending a message): nothing that arrives does, in any topic
    // (2026-12-03: "no answer should pull view or scroll"; seen: typing in one topic, another's answer moved its line
    // to the end, and being at the bottom scrolled the chat after it, taking the open topic away).
    const stick = wantBottom;
    wantBottom = false;
    const fromBottom = d.scroller.scrollHeight - d.scroller.scrollTop;
    const before = stick ? [] : onScreen();
    const all = [...items.values()];
    const states = new Map(all.filter((it) => it.t === "approval_state").map((it) => [String(it.id), String(it.state)]));
    const every = topicsOf(all, synced, new Set(states.keys()), seenHere);
    listed = every;
    const list = matches ? every.filter((x) => matches!.has(x.n) || x.n === open) : every;
    if (open !== null && !every.some((x) => x.n === open) && ![...pending.values()].some((p) => p.topic === open)) {
      open = null; // its history was cleared
      d.opened?.(null);
    }
    const want: Node[] = [];
    const shownGroups = groups(list, d.dayLabel);
    order = shownGroups.flatMap((g) => g.topics.map((x) => x.n)).filter((n) => n > 0);
    for (const g of shownGroups) {
      want.push(head(g.label));
      for (const topic of g.topics) {
        if (topic.n === open) {
          want.push(box(topic, states));
          continue;
        }
        // A message sent in it and not delivered yet stays in sight under its line when it's collapsed.
        want.push(line(topic), ...[...pending.values()].filter((p) => p.topic === topic.n).map((p) => p.el));
      }
    }
    const fresh = [...pending.values()].filter((p) => !p.topic || !list.some((x) => x.n === p.topic));
    want.push(...fresh.map((p) => p.el));
    if (d.welcome && every.length === 0 && pending.size === 0 && !d.busy()) want.push(d.welcome);
    if (d.busy() && (open === null || d.busyTopic() !== open) && !list.some((x) => x.n === d.busyTopic())) {
      want.push(d.working); // working on something not drawn yet (a new topic)
    }
    if (open !== null && d.collapseAll) want.push(d.collapseAll); // after everything, where scrolling ends
    place(d.col, want);
    if (open === null && d.composer.parentElement !== d.footer) d.footer.append(d.composer);
    d.footer.hidden = open !== null;
    // Bottom first (2026-11-30: "let's be bottom centric"): an opened topic shows its end, where its latest
    // message and the message box are.
    const opened = scrollTo === null ? undefined : boxes.get(scrollTo);
    scrollTo = null;
    const shut = collapsed && lines.get(collapsed.n);
    const shutTop = collapsed?.top ?? 0;
    collapsed = null;
    if (shut && d.col.contains(shut)) {
      d.scroller.scrollTop += shut.getBoundingClientRect().top - d.scroller.getBoundingClientRect().top - shutTop;
    } else if (opened?.isConnected) {
      d.scroller.scrollTop += opened.getBoundingClientRect().bottom - d.scroller.getBoundingClientRect().bottom + 8;
    } else if (stick) toBottom();
    else if (!keep(before)) d.scroller.scrollTop = d.scroller.scrollHeight - fromBottom; // what's on screen stays put
    d.news?.(list.some((x) => x.unseen.length > 0 && x.n !== open) || unseenEls().length > 0);
    seeSoon();
  }

  /** Draw on the next frame; `bottom`: then scroll to the end (a message sent from here). */
  function invalidate(bottom = false): void {
    wantBottom ||= bottom;
    if (queued) return;
    queued = true;
    frame(draw);
  }

  return {
    items,
    draw,
    invalidate,
    toBottom,
    atBottom,
    /** The topics' numbers in the order on screen (Alt+↑/↓). */
    order: () => order,
    /** The topic open now (where a message goes), or null: a message starts a new topic. */
    opened: () => open,
    /** Open topic n (or collapse every topic, null). */
    open(n: number | null): void {
      setOpen(n);
    },
    /** The sync's list of topics: their titles and states, whatever the device keeps (SPEC §4.1). */
    topics(list: TopicMeta[]): void {
      synced.clear(); // the whole list, as the computer has it now
      for (const m of list) if (typeof m.topic === "number") synced.set(m.topic, m);
      invalidate();
    },
    /** Items in (live, synced, older history, the cache). */
    add(list: Item[]): void {
      for (const it of list) {
        if (typeof it.seq !== "number" || items.has(it.seq)) continue;
        items.set(it.seq, it);
        if (it.t === "topic" && it.state === "deleted" && typeof it.topic === "number") {
          // The person deleted it, here or on another device: its items go (SPEC §4.1).
          for (const [seq, x] of items) {
            if (x.topic !== it.topic || x.t === "topic") continue;
            items.delete(seq);
            els.delete(seq);
            answered.delete(seq);
          }
          for (const m of [lines, boxes, strips, removers, behindLines]) m.delete(it.topic);
          if (open === it.topic) {
            open = null;
            d.opened?.(null);
          }
        }
        if (it.t === "msg" && it.role === "me" && typeof it.cid === "string") {
          const p = pending.get(it.cid);
          pending.delete(it.cid); // echoed back
          // A message sent with every topic collapsed started a topic: it's the open one now.
          if (p && !p.topic && typeof it.topic === "number") {
            open = it.topic;
            d.opened?.(open);
          }
        }
      }
      invalidate();
    },
    /** History before `start` is gone (its length, or Clear history): it goes from here too. */
    dropBefore(start: number): void {
      for (const seq of [...items.keys()]) {
        if (seq >= start) continue;
        items.delete(seq);
        els.delete(seq);
        answered.delete(seq);
      }
      invalidate();
    },
    /** A message sent from here, until the computer echoes it back; `topic`: where it was sent (0: a new one). */
    sending(cid: string, el: HTMLElement, topic = 0): void {
      pending.set(cid, { el, topic });
      invalidate(true);
    },
    pendingEntries: () => [...pending.entries()].map(([cid, p]) => [cid, p.el] as [string, HTMLElement]),
    /** Make these items' elements again on the next draw (e.g. the accounts shown as labels changed). */
    remake(which: (it: Item) => boolean): void {
      for (const [seq, it] of items) if (which(it)) els.delete(seq);
      invalidate();
    },
    oldest: () => (items.size ? Math.min(...items.keys()) : Infinity),
    /** Topic n was seen up to seq, on another device or as the computer keeps it. */
    seen(n: number, seq: number): void {
      if (seq <= (seenHere.get(n) ?? 0)) return;
      seenHere.set(n, seq);
      invalidate();
    },
    /** Show only these topics, each with its count of matching items (SPEC §7.4 "Filter"); null: all. */
    filter(m: Map<number, number> | null): void {
      matches = m;
      invalidate();
    },
    /** The filter over what this device keeps, while the computer searches everything: topic → matching items. */
    localMatches(query: string): Map<number, number> {
      const words = fold(query).split(/\s+/).filter(Boolean);
      const out = new Map<number, number>();
      if (!words.length) return out;
      const has = (text: string) => words.every((w) => fold(text).includes(w));
      for (const it of items.values()) {
        if (typeof it.topic === "number" && it.topic > 0 && has(itemText(it))) out.set(it.topic, (out.get(it.topic) ?? 0) + 1);
      }
      for (const t of listed) if (!out.has(t.n) && has(t.title)) out.set(t.n, 0);
      return out;
    },
    /** The person may be looking again (the window got the focus back): what's on screen is seen. */
    look: seeSoon,
  };
}
