// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
import { describe, expect, it } from "vitest";
import { dayWords, groups, topicsOf } from "../src/fold";
import type { Item } from "../src/store";

const T = new Date(2026, 10, 24, 9, 0).getTime() / 1000; // 24 Nov, 09:00 local
const min = 60;
let n = 0;
const me = (topic: number, ts: number, text = "hello there") => ({ seq: ++n, ts, t: "msg", role: "me", text, topic }) as Item;
const sha = (topic: number, ts: number, text = "ok") => ({ seq: ++n, ts, t: "msg", role: "sha", text, topic }) as Item;
const meta = (topic: number, extra: Record<string, unknown> = {}) => ({ seq: ++n, ts: T, t: "topic", topic, title: "", state: "", ...extra }) as Item;

describe("topics (SPEC §4.1)", () => {
  it("shows the note that older messages left sha's view in its topic, without making it new (SPEC §4.1)", () => {
    n = 0;
    const said = [me(1, T), sha(1, T + 1)];
    const note = { seq: ++n, ts: T + 5, t: "note", text: "Older messages here are out of sha's view now; it reads them again when it needs to.", topic: 1 } as Item;
    const items = [...said, note];
    const synced = new Map([[1, { topic: 1, title: "", state: "", seen: 2 }]]);
    const [topic] = topicsOf(items, synced, new Set());
    expect(topic.items.map((it) => it.t)).toEqual(["msg", "msg", "note"]);
    expect(topic.unseen).toEqual([]);
  });
  it("is new for what sha said or asked after the person's mark, never for ✓ lines (SPEC §4.1 \"Seen\")", () => {
    n = 0;
    const act = (topic: number) => ({ seq: ++n, ts: T, t: "act", text: "Opened fedex.com", topic }) as Item;
    const card = (topic: number) => ({ seq: ++n, ts: T, t: "approval", id: "a1", title: "Open fedex.com?", topic }) as Item;
    const items = [me(1, T), sha(1, T + 1), act(1), me(2, T + 2), act(2), act(2), card(3)];
    const synced = new Map([[1, { topic: 1, title: "", state: "", seen: 1 }]]);
    const unseen = (seen = new Map<number, number>()) => Object.fromEntries(topicsOf(items, synced, new Set(), seen).map((t) => [t.n, t.unseen]));
    expect(unseen()).toEqual({ 1: [2], 2: [], 3: [7] });
    expect(unseen(new Map([[1, 2]]))).toEqual({ 1: [], 2: [], 3: [7] }); // seen here or on another device
  });

  it("keeps the furthest seen mark: a topic item's older mark doesn't bring old news back after a reload", () => {
    n = 0;
    const items = [me(1, T), meta(1, { seen: 0 }), sha(1, T + 1), sha(1, T + 2)];
    const synced = new Map([[1, { topic: 1, title: "", state: "", seen: 4 }]]); // read since, as the computer keeps it
    expect(topicsOf(items, synced, new Set())[0].unseen).toEqual([]);
    const later = [...items, meta(1, { seen: 3, title: "Parcel" }), sha(1, T + 3)];
    const [t] = topicsOf(later, synced, new Set());
    expect([t.title, t.unseen]).toEqual(["Parcel", [6]]);
  });

  it("orders topics by their last message, titled by the computer or by the first words", () => {
    n = 0;
    const items = [me(1, T, "where is my evri parcel"), sha(1, T + min), me(2, T + 10 * min, "weather in Lisbon?"), sha(2, T + 11 * min), meta(2, { title: "Lisbon weather" })];
    expect(topicsOf(items, new Map(), new Set()).map((t) => [t.n, t.title])).toEqual([
      [1, "where is my evri parcel"],
      [2, "Lisbon weather"],
    ]);
    // A new message in topic 1 moves it to the end.
    items.push(me(1, T + 30 * min, "and when?"));
    expect(topicsOf(items, new Map(), new Set()).map((t) => t.n)).toEqual([2, 1]);
  });

  it("takes the latest topic item, over the sync's list", () => {
    n = 0;
    const synced = new Map([[1, { topic: 1, title: "Old", state: "scheduled" }]]);
    const items = [me(1, T), meta(1, { title: "Parcel", state: "done" })];
    const [t] = topicsOf(items, synced, new Set());
    expect([t.title, t.state]).toEqual(["Parcel", "done"]);
    expect(topicsOf([me(1, T)], synced, new Set())[0].state).toBe("scheduled");
  });

  it("puts only the topics with a card not answered under Needs input, last; a question alone isn't", () => {
    n = 0;
    const card = { seq: 0, ts: T + 2 * min, t: "approval", id: "c1", topic: 2, title: "Book it?" } as Item;
    const items = [me(1, T), meta(1, { state: "waiting", question: "Which day?" }), me(2, T + min)];
    card.seq = ++n;
    items.push(card, me(3, T + 3 * min));
    const list = topicsOf(items, new Map(), new Set());
    const g = groups(list, () => "Today");
    expect(g.map((x) => [x.label, x.topics.map((t) => t.n)])).toEqual([
      ["Today", [1, 3]],
      ["Needs input", [2]],
    ]);
    expect(list.find((t) => t.n === 2)?.question).toBe("Book it?");
    // The card answered: topic 2 goes back to its day.
    const answered = topicsOf(items, new Map(), new Set(["c1"]));
    expect(groups(answered, () => "Today")[0].topics.map((t) => t.n)).toEqual([1, 2, 3]);
  });

  it("groups by the day of the last message", () => {
    n = 0;
    const day = 24 * 60 * min;
    const list = topicsOf([me(1, T - day), me(2, T - day + min), me(3, T)], new Map(), new Set());
    expect(groups(list, (ts) => (ts < T - 60 ? "Yesterday" : "Today")).map((g) => [g.label, g.topics.length])).toEqual([
      ["Yesterday", 2],
      ["Today", 1],
    ]);
  });
});

describe("day headings (SPEC §7.4 \"Folding\")", () => {
  it("says Today, Yesterday, Last week with the date, then the date", () => {
    const day = 24 * 60 * min;
    expect(dayWords(T, T + 5 * 60 * min)).toBe("Today");
    expect(dayWords(T - 9 * 60 * min - 1, T)).toBe("Yesterday"); // a second before midnight is another day
    expect(dayWords(T - 2 * day, T)).toBe("Last week · Sun, 22 of Nov");
    expect(dayWords(T - 6 * day, T)).toBe("Last week · Wed, 18 of Nov");
    expect(dayWords(T - 7 * day, T)).toBe("Tue, 17 of Nov");
  });
});

describe("the idle line", () => {
  it("says how long checks wait, as the computer says", async () => {
    const { idleLine } = await import("../src/topics");
    expect(idleLine(300)).toBe("Checks run after 5 minutes with no one using sha.");
    expect(idleLine(60)).toBe("Checks run after a minute with no one using sha.");
  });
});

describe("a scheduled topic's next check, on its line", () => {
  it("is a time today, a weekday and time this week, a date and time later", async () => {
    const { nextTime } = await import("../src/fold");
    const now = new Date(2026, 10, 30, 23, 0).getTime() / 1000; // a Monday
    const at = (d: number, h: number) => new Date(2026, 10, d, h, 0).getTime() / 1000;
    const time = (ts: number) => new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const today = at(30, 23) + 600;
    const tue = new Date(2026, 11, 1, 8, 0).getTime() / 1000;
    const later = new Date(2026, 11, 15, 8, 0).getTime() / 1000;
    expect(nextTime(today, now)).toBe(time(today)); // today: the time alone
    expect(nextTime(tue, now)).toBe(`Tue ${time(tue)}`);
    expect(nextTime(later, now)).toMatch(new RegExp(`15.* ${time(later)}$`));
  });
});
