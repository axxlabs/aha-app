// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
import { afterEach, describe, expect, it } from "vitest";
import type { Item } from "../src/store";
import { chatView } from "../src/view";

const T = new Date(2026, 10, 24, 10, 0).getTime() / 1000;
let n = 0;
const me = (topic: number, ts: number, text: string, extra: Record<string, unknown> = {}) => ({ seq: ++n, ts, t: "msg", role: "me", text, topic, ...extra }) as Item;
const sha = (topic: number, ts: number, text: string) => ({ seq: ++n, ts, t: "msg", role: "sha", text, topic }) as Item;

function setup(busyTopic = 0, waking = 0, behind: Record<number, number> = {}) {
  n = 0;
  const col = document.createElement("div");
  const scroller = document.createElement("main");
  const working = document.createElement("div");
  working.className = "working";
  const composer = document.createElement("form");
  composer.className = "composer-in";
  const footer = document.createElement("footer");
  const collapseAll = document.createElement("button");
  collapseAll.className = "collapse-all";
  const welcome = document.createElement("p");
  welcome.className = "welcome-note";
  const opened: (number | null)[] = [];
  const replied: [number, string][] = [];
  let made = 0;
  const view = chatView({
    col,
    scroller,
    working,
    composer,
    footer,
    collapseAll,
    welcome,
    node: (it) => {
      if (it.t !== "msg" && it.t !== "approval") return null;
      made++;
      const el = document.createElement(it.t === "approval" ? "article" : "div");
      el.className = it.t === "approval" ? "card" : String(it.role);
      el.textContent = String(it.text ?? it.id);
      if (it.t === "approval") el.append(document.createElement("input"));
      return el;
    },
    resolve: () => undefined,
    strip: () => Object.assign(document.createElement("div"), { className: "strip", textContent: "[strip]" }),
    dayLabel: (ts) => new Date(ts * 1000).toDateString(),
    busy: () => busyTopic > 0,
    busyTopic: () => busyTopic,
    waking: () => waking,
    behind: (x) => behind[x] ?? 0,
    opened: (x) => opened.push(x),
    reply: (x, text) => replied.push([x, text]),
    frame: (fn) => fn(), // draw at once
  });
  /** What the chat shows: ▸title for a collapsed topic, ▾title for the open one, then its messages. */
  const shown = () =>
    [...col.querySelectorAll(".fold, .me, .sha, .card, .strip, .composer-in")].map((el) =>
      el.classList.contains("fold") ? `${el.classList.contains("open") ? "▾" : "▸"}${el.querySelector(".title")?.textContent}` : el.classList.contains("composer-in") ? "[composer]" : (el.textContent ?? ""),
    );
  return { col, scroller, view, shown, footer, composer, collapseAll, opened, replied, made: () => made };
}

describe("the chat view (SPEC §4.1, §7.4)", () => {
  it("never moves the view for what arrives, in any topic; only a message sent from here scrolls (2026-12-03)", () => {
    const { view, scroller } = setup();
    let top = 500;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => (top = v) });
    view.add([me(1, T, "a table?"), sha(1, T + 5, "Which day?"), me(2, T + 6, "and the parcel?")]);
    view.topics([{ topic: 1, title: "Table", state: "" }, { topic: 2, title: "Parcel", state: "" }]);
    view.open(1);
    top = 500; // at the bottom, typing in topic 1
    view.add([sha(2, T + 60, "It's out for delivery.")]); // another topic answers
    expect(top).toBe(500);
    view.add([sha(1, T + 61, "Friday it is.")]); // and this one
    expect(top).toBe(500);
    view.sending("c1", document.createElement("div"), 1); // the person sends: that may scroll
    expect(top).toBe(1000);
  });

  it("says what sha is while there are no topics, and not once the first one starts", () => {
    const { view, col } = setup();
    view.add([]);
    expect(col.querySelector(".welcome-note")).not.toBeNull();
    view.add([me(1, T, "a table for two?")]);
    expect(col.querySelector(".welcome-note")).toBeNull();
  });

  it("shows quick replies under sha's latest message; a tap sends one; anything said after takes them away", () => {
    const { view, col, replied } = setup();
    const quick = () => [...col.querySelectorAll(".quick-reply")].map((b) => b.textContent);
    view.add([me(1, T, "a table?"), { ...sha(1, T + 5, "Which one?"), replies: ["Book 8pm", "Other times"] } as Item]);
    view.topics([{ topic: 1, title: "Table", state: "" }]);
    expect(quick()).toEqual([]); // collapsed: none
    view.open(1);
    expect(quick()).toEqual(["Book 8pm", "Other times"]);
    (col.querySelector(".quick-reply") as HTMLButtonElement).click();
    expect(replied).toEqual([[1, "Book 8pm"]]);
    view.add([me(1, T + 9, "Book 8pm")]);
    expect(quick()).toEqual([]);
  });

  it("starts with every topic collapsed, even the one going on (a refresh doesn't open one)", () => {
    const { view, shown, footer, composer } = setup();
    view.add([me(1, T, "order rice"), sha(1, T + 5, "ordered")]);
    expect(shown()).toEqual(["▸order rice"]);
    expect(view.opened()).toBe(null);
    expect(footer.hidden).toBe(false);
    expect(composer.parentElement).toBe(footer);
  });

  it("an opened topic has the composer inside it; the bar at the bottom hides", () => {
    const { view, shown, footer } = setup();
    view.add([me(1, T - 3 * 3600, "old one"), sha(1, T - 3 * 3600 + 60, "done"), me(2, T, "order rice"), sha(2, T + 5, "ordered")]);
    view.open(2);
    expect(shown()).toEqual(["▸old one", "▾order rice", "order rice", "ordered", "[composer]"]);
    expect(view.opened()).toBe(2);
    expect(footer.hidden).toBe(true);
  });

  it("after a break nothing is open: the composer is at the bottom, for a new topic", () => {
    const { view, shown, footer, composer } = setup();
    view.add([me(1, T, "order rice"), sha(1, T + 5, "ordered")]);
    expect(shown()).toEqual(["▸order rice"]);
    expect(view.opened()).toBe(null);
    expect(footer.hidden).toBe(false);
    expect(composer.parentElement).toBe(footer);
  });

  it("[collapse all] is last in the chat while a topic is open, and only then", () => {
    const { view, col, collapseAll } = setup();
    view.add([me(1, T - 60, "first"), me(2, T, "second")]);
    view.open(2);
    expect(col.lastElementChild).toBe(collapseAll);
    view.open(null);
    expect(col.contains(collapseAll)).toBe(false);
  });

  it("one topic open at a time: opening one closes the other, and its line closes it", () => {
    const { view, shown, col } = setup();
    view.add([me(1, T - 60, "first"), me(2, T, "second")]);
    view.open(2);
    expect(view.opened()).toBe(2);
    (col.querySelector(".fold") as HTMLElement).click(); // topic 1's line
    expect(view.opened()).toBe(1);
    expect(shown()).toEqual(["▾first", "first", "[composer]", "▸second"]);
    (col.querySelector(".fold.open") as HTMLElement).click();
    expect(view.opened()).toBe(null);
  });

  it("a message sent with every topic collapsed opens the topic it started, once echoed", () => {
    const { view, opened } = setup();
    view.add([me(1, T, "old")]);
    const el = document.createElement("div");
    view.sending("c1", el, 0);
    view.add([me(2, T + 4 * 3600, "new thing", { cid: "c1" })]);
    expect(view.opened()).toBe(2);
    expect(opened.at(-1)).toBe(2);
  });

  it("a topic with an open card is under Needs input, at the bottom, with the card's question", () => {
    const { view, col } = setup();
    view.add([me(1, T, "dinner with Natalia"), me(2, T + 60, "weather")]);
    view.add([{ seq: ++n, ts: T + 120, t: "topic", topic: 1, title: "Dinner", state: "waiting", question: "Which day?" } as Item]);
    view.add([{ seq: ++n, ts: T + 130, t: "approval", id: "c9", topic: 1, title: "She offered 17:00. OK?" } as Item]);
    const heads = [...col.querySelectorAll(".day")].map((d) => d.textContent);
    expect(heads.at(-1)).toBe("Needs input");
    const last = [...col.querySelectorAll(".fold")].at(-1) as HTMLElement;
    expect(last.querySelector(".title")?.textContent).toBe("Dinner");
    expect(last.querySelector(".question")?.textContent).toBe("She offered 17:00. OK?");
    expect(last.querySelector(".state-icon.waiting")).not.toBeNull();
  });

  it("a topic whose message waits for another topic says which, and why, on its line and at its end", () => {
    const { view, col } = setup(0, 0, { 2: 1 });
    view.add([me(1, T, "book a table"), { seq: ++n, ts: T + 5, t: "approval", id: "c1", topic: 1 } as Item, me(2, T + 60, "weather?")]);
    view.open(2);
    const icon = (k: number) => [...col.querySelectorAll(".fold")].find((el) => el.querySelector(".title")?.textContent?.startsWith(k === 1 ? "book" : "weather"))?.querySelector(".state-icon");
    expect(icon(1)?.classList.contains("waiting")).toBe(true); // its card waits on you
    expect(icon(2)?.getAttribute("aria-label")).toBe("Waiting for your answer in #1");
    expect(col.querySelector(".working.behind")?.textContent).toBe("sha will answer once you reply in #1.");
    view.add([{ seq: ++n, ts: T + 70, t: "approval_state", id: "c1", state: "approved" } as Item]);
    expect(icon(2)?.getAttribute("aria-label")).toBe("Waiting for #1 to finish");
    expect(col.querySelector(".working.behind")?.textContent).toBe("sha will answer once #1 is done.");
  });

  it("the filter shows only matching topics, each with its count, and the device answers at once", () => {
    const { view, col } = setup();
    view.add([me(1, T, "Book the Café Rouge"), me(2, T + 60, "parcel tracking"), me(1, T + 120, "cafe at 8 please")]);
    view.topics([{ topic: 1, title: "Dinner", state: "" }, { topic: 2, title: "Parcel", state: "" }]);
    view.draw();
    const local = view.localMatches("CAFE");
    expect([...local]).toEqual([[1, 2]]); // accents and case don't matter
    view.filter(local);
    view.draw();
    expect([...col.querySelectorAll(".fold .title")].map((e) => e.textContent)).toEqual(["Dinner"]);
    expect(col.querySelector(".fold .match-count")?.textContent).toBe("2");
    view.filter(new Map([[2, 0]])); // the computer's answer: a title match, no count
    view.draw();
    expect([...col.querySelectorAll(".fold .title")].map((e) => e.textContent)).toEqual(["Parcel"]);
    expect(col.querySelector(".fold .match-count")).toBeNull();
    view.filter(null);
    view.draw();
    expect(col.querySelectorAll(".fold").length).toBe(2);
  });

  it("shows a scheduled topic's next wake on its line", () => {
    const { view, col } = setup();
    view.add([me(1, T, "parcel")]);
    view.topics([{ topic: 1, title: "Parcel", state: "scheduled", schedule: { waiting_for: "Parcel", prompt: "x", done_when: "delivered", every: 1800, next: T + 5 * 3600, checks: 2, paused: false } }]);
    expect(col.querySelector(".state-icon.scheduled")?.textContent).toMatch(/^⏱ \d/);
  });

  it("a card keeps its element (and what's typed) across draws", () => {
    const { view, col, made } = setup();
    const card = { seq: 0, ts: T + 10, t: "approval", id: "a1", text: "card", topic: 1 } as Item;
    const ask = me(1, T, "book it");
    card.seq = ++n;
    view.add([ask, card]);
    view.open(1);
    const input = col.querySelector("input") as HTMLInputElement;
    input.value = "typed";
    const count = made();
    view.add([sha(1, T + 20, "more")]);
    expect(col.querySelector("input")).toBe(input);
    expect(input.value).toBe("typed");
    expect(made()).toBe(count + 1); // only the new item's element was made
  });

  it("a deleted topic goes, with its messages; if it was open, every topic is collapsed", () => {
    const { view, shown } = setup();
    view.add([me(1, T - 60, "keep"), me(2, T, "gone")]);
    view.open(2);
    view.add([{ seq: ++n, ts: T + 5, t: "topic", topic: 2, title: "", state: "deleted" } as Item]);
    expect(shown()).toEqual(["▸keep"]);
    expect(view.opened()).toBe(null);
  });

  it("a topic that woke up on its own shows moving dots on its line, and nothing else changes", () => {
    const { view, col, footer } = setup(0, 1);
    view.add([me(1, T, "parcel"), me(2, T + 60, "weather")]);
    const line = [...col.querySelectorAll(".fold")].find((l) => l.querySelector(".title")?.textContent === "parcel");
    expect(line?.querySelector(".state-icon.running")).not.toBeNull();
    expect(col.querySelector(".working")).toBeNull();
    expect(footer.hidden).toBe(false);
  });

  it("a scheduled topic's strip is at the end, over the message box", () => {
    const { view, shown } = setup();
    const sched = { waiting_for: "Reply", prompt: "x", done_when: "she replies", every: 300, next: T + 900, checks: 0, paused: false };
    view.add([me(1, T, "message her"), sha(1, T + 5, "sent"), me(1, T + 60, "monitor it"), { seq: ++n, ts: T + 61, t: "approval", id: "s1", kind: "task", topic: 1 } as Item, sha(1, T + 62, "watching")]);
    view.topics([{ topic: 1, title: "Natalia", state: "scheduled", schedule: sched }]);
    view.open(1);
    expect(shown()).toEqual(["▾Natalia", "message her", "sent", "monitor it", "s1", "watching", "[strip]", "[composer]"]);
  });

  it("a scheduled topic whose card isn't kept has its strip at the end too", () => {
    const { view, shown } = setup();
    const sched = { waiting_for: "Reply", prompt: "x", done_when: "she replies", every: 300, next: T + 900, checks: 0, paused: false };
    view.add([me(1, T, "watching")]);
    view.topics([{ topic: 1, title: "Natalia", state: "scheduled", schedule: sched }]);
    view.open(1);
    expect(shown()).toEqual(["▾Natalia", "watching", "[strip]", "[composer]"]);
  });

  it("an open topic shows its prompt bar under the message box, no percentage; a closed one its time", () => {
    const { view, col, composer } = setup();
    view.add([me(1, T, "hi")]);
    const prompt = { window: 1000, parts: [["system", 100], ["tools", 50], ["context", 50], ["topic", 200], ["request", 100]] };
    view.topics([{ topic: 1, title: "Hi", state: "", prompt } as never]);
    expect(col.querySelector(".prompt-bar")).toBeNull(); // closed: no bar
    expect(col.querySelector(".fold time")).not.toBeNull();
    view.open(1);
    const line = col.querySelector(".fold.open") as HTMLElement;
    expect(line.querySelector("time")).toBeNull();
    expect(line.textContent).not.toMatch(/%/);
    const bar = col.querySelector(".prompt-bar") as HTMLElement;
    expect(bar.previousElementSibling).toBe(composer); // under the message box, inside the topic
    const parts = [...bar.querySelectorAll(".part")] as HTMLElement[];
    expect(parts.map((p) => [p.className, p.style.width])).toEqual([
      ["part system", "10%"],
      ["part tools", "5%"],
      ["part context", "5%"],
      ["part topic", "20%"],
      ["part request", "10%"],
    ]);
    // hovered anywhere: every part, its tokens and its share of the window
    expect(bar.title).toBe(
      [
        "Prompt: 500 of 1,000 tokens (50%)",
        "System prompt: 100 (10%)",
        "Tool definitions: 50 (5%)",
        "Context: today, you, what sha remembers: 50 (5%)",
        "This topic's messages: 200 (20%)",
        "This request: 100 (10%)",
      ].join("\n"),
    );
    expect(parts[3].title).toBe(bar.title);
  });

  it("drops what's before the history's start", () => {
    const { view, col } = setup();
    view.add([me(1, T, "old")]);
    view.dropBefore(100);
    expect(col.querySelectorAll(".fold, [data-seq]").length).toBe(0);
  });

  it("remake draws chosen items again (labels after the accounts arrive)", () => {
    const { view, col } = setup();
    view.add([sha(1, T, "in fe@example.com")]);
    view.open(1);
    const before = col.querySelector("[data-seq]");
    view.remake((it) => it.role === "sha");
    expect(col.querySelector("[data-seq]")).not.toBe(before);
  });
});

describe("scrolling (2026-11-29: a message in a collapsed topic pulled the chat to the bottom)", () => {
  const real = Element.prototype.getBoundingClientRect;
  afterEach(() => {
    Element.prototype.getBoundingClientRect = real;
  });
  /** A layout for jsdom: every row 100px tall, in document order, in a 300px scroller. */
  function layout(col: HTMLElement, scroller: HTMLElement) {
    const rows = () => [...col.querySelectorAll(".fold, .me, .sha, .card, .strip, .composer-in")] as HTMLElement[];
    let top = 0;
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { get: () => rows().length * 100, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      get: () => top,
      set: (v: number) => (top = Math.max(0, Math.min(v, rows().length * 100 - 300))),
      configurable: true,
    });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 300 }) as DOMRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const all = rows();
      const inside = all.map((r, i) => [r, i] as const).filter(([r]) => this === r || this.contains(r));
      if (!inside.length) return { top: 0, bottom: 0 } as DOMRect;
      return { top: inside[0][1] * 100 - top, bottom: (inside[inside.length - 1][1] + 1) * 100 - top } as DOMRect;
    };
    return { at: (v: number) => (top = v), top: () => top };
  }

  it("keeps what's on screen when another topic's line moves to the end", () => {
    const { col, scroller, view, shown } = setup();
    view.add([1, 2, 3, 4, 5, 6, 7, 8].map((t) => me(t, T + t, `topic ${t}`)));
    view.draw();
    const s = layout(col, scroller);
    const rowOf = (text: string) => shown().indexOf(text);
    const before = rowOf("▸topic 4");
    s.at(before * 100); // topic 4's line at the top of the screen, the chat's end out of sight
    view.add([sha(2, T + 50, "news in topic 2")]); // topic 2's line goes to the end
    view.invalidate();
    expect(rowOf("▸topic 2")).toBeGreaterThan(rowOf("▸topic 8"));
    expect(rowOf("▸topic 4") * 100 - s.top()).toBe(0); // still at the top of the screen
  });

  it("keeps a topic's line where it was when it collapses (2026-11-29: it jumped to the end)", () => {
    const { col, scroller, view, shown } = setup();
    view.add([1, 2, 3, 4, 5, 6, 7, 8].map((t) => me(t, T + t, `topic ${t}`)));
    view.add([2, 3, 4].map((k) => sha(3, T + 3 + k / 10, `reply ${k}`)));
    view.draw();
    const s = layout(col, scroller);
    view.open(3);
    const row = () => shown().indexOf("▾topic 3") >= 0 ? shown().indexOf("▾topic 3") : shown().indexOf("▸topic 3");
    s.at(row() * 100 - 100); // its line a row from the top, the chat's end out of sight
    view.open(null);
    expect(row() * 100 - s.top()).toBe(100);
  });

  it("doesn't follow new messages even at the chat's end: what's on screen stays (2026-12-03)", () => {
    const { col, scroller, view, shown } = setup();
    view.add([1, 2, 3, 4, 5, 6].map((t) => me(t, T + t, `topic ${t}`)));
    view.draw();
    const s = layout(col, scroller);
    const rowOf = (text: string) => shown().indexOf(text);
    s.at(scroller.scrollHeight - 300); // at the end
    const top = rowOf("▸topic 4") * 100 - s.top(); // where topic 4's line is on screen
    view.add([sha(1, T + 50, "news")]); // topic 1's line goes to the end, below the screen
    view.invalidate();
    expect(rowOf("▸topic 4") * 100 - s.top()).toBe(top); // still there: the chat didn't follow the news
  });
});

it("keeps a message not delivered yet in sight under its topic's line when the topic is collapsed", () => {
  const { view, shown } = setup();
  view.add([me(1, T, "one"), me(2, T + 1, "two")]);
  view.open(1);
  view.sending("c1", Object.assign(document.createElement("div"), { className: "me", textContent: "on its way" }), 1);
  view.open(null);
  expect(shown()).toEqual(["▸one", "on its way", "▸two"]); // the message box is in the bar at the bottom
});

it("puts a dot on a collapsed topic with something new, and takes it off once seen (SPEC §4.1 \"Seen\")", () => {
  const { view, col } = setup();
  view.add([me(1, T, "one"), sha(1, T + 1, "the answer"), me(2, T + 2, "two")]);
  const dots = () => [...col.querySelectorAll(".fold")].map((el) => !!el.querySelector(".new-dot"));
  expect(dots()).toEqual([true, false]);
  view.seen(1, 2); // seen on the phone
  expect(dots()).toEqual([false, false]);
});
