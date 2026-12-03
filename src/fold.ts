// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
// Topics (SPEC §4.1, §7.4): every chat item belongs to a numbered topic. The chat is the list of topics, oldest to
// newest by their last message, grouped by that day (…, Yesterday, Today); the topics waiting on the person come
// last, under Needs input, right above the composer. One topic is open at a time; the rest are one line each.
import { formatDate } from "./markdown";
import type { Item } from "./store";

/** A topic as the computer describes it (`topic` items and the sync's list, SPEC §6.5). */
export interface TopicMeta {
  topic: number;
  title: string;
  state: string; // "" | scheduled | waiting | done | failed
  last?: number;
  question?: string;
  schedule?: Schedule;
  prompt?: PromptMix; // what its latest request held, by part (SPEC §7.4 "The prompt bar")
  seen?: number; // the person saw it up to this item, on any of their devices (SPEC §4.1 "Seen")
}

/** What a topic's latest request held: each part's tokens, and the model's window (SPEC §7.4 "The prompt bar"). */
export interface PromptMix {
  window: number;
  parts: [string, number][]; // system | tools | context | topic | notes | request
}

export interface Schedule {
  waiting_for: string;
  prompt: string;
  done_when: string;
  every: number; // seconds
  at?: string[]; // once "2026-12-24 09:00", daily "08:00", weekly "Mon 08:00", monthly "15 08:00"
  repeat?: "once" | "daily" | "weekly" | "monthly";
  next: number;
  checks: number;
  paused: boolean;
  starting?: boolean; // Run now pressed, waiting for the model to be free
}

export interface Topic {
  n: number;
  items: Item[]; // what the chat shows of it, oldest first
  title: string;
  state: string;
  question: string;
  schedule?: Schedule;
  prompt?: PromptMix; // what its latest request held, for the bar under the message box
  last: number; // when its last message was
  needsInput: boolean; // it waits on the person: a card not answered yet
  unseen: number[]; // what it has that the person hasn't seen yet: sha's messages and cards, never ✓ lines
}

/** An item the chat shows, as sha_local/titles.py SHOWN: a message, a card, a Details line, a thing done. */
export const shown = (it: Item) => it.t === "msg" || it.t === "approval" || it.t === "steps" || it.t === "act" || it.t === "note";

/** What makes a topic new for the person (SPEC §4.1 "Seen"): sha's messages with words and its cards; never the ✓
 * lines of what it did, nor a Details line, nor what the person wrote. */
export const isNews = (it: Item) =>
  it.t === "approval" || (it.t === "msg" && it.role === "sha" && !!(String(it.text ?? "").trim() || it.image));

/** The first words of the person's first message: the title when the computer didn't give one. */
function firstWords(items: Item[]): string {
  const mine = items.find((it) => it.t === "msg" && it.role === "me" && String(it.text ?? "").trim());
  const words = String(mine?.text ?? "").trim().split(/\s+/);
  if (!words[0]) return "Untitled";
  return words.length > 7 ? `${words.slice(0, 7).join(" ").replace(/[,.;:!?]+$/, "")}…` : words.join(" ");
}

/** What's known of each topic, from its `topic` items (the latest wins) over the sync's list. Except `seen`: it
 * only moves on, and a `topic` item carries the mark as it was when it was sent (the computer sends none when a
 * mark moves), so the furthest of all wins; else every reload brought old news back as dots (2026-11-30). */
export function metaOf(all: Item[], synced: Map<number, TopicMeta>): Map<number, TopicMeta> {
  const out = new Map(synced);
  for (const it of [...all].sort((a, b) => a.seq - b.seq)) {
    if (it.t !== "topic" || typeof it.topic !== "number") continue;
    const seen = Math.max(Number(out.get(it.topic)?.seen ?? 0), Number(it.seen ?? 0));
    out.set(it.topic, { ...(it as unknown as TopicMeta), seen });
  }
  return out;
}

/** A topic's `prompt`, keeping only well-formed parts. */
export function promptMix(raw: unknown): PromptMix | undefined {
  const p = raw as { window?: unknown; parts?: unknown } | undefined;
  if (!p || typeof p.window !== "number" || p.window <= 0 || !Array.isArray(p.parts)) return undefined;
  const parts = p.parts.filter((x): x is [string, number] => Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "number" && x[1] > 0);
  return { window: p.window, parts };
}

/** The topics, oldest to newest by their last message. `resolved`: the approval ids that have a state. */
export function topicsOf(all: Item[], synced: Map<number, TopicMeta>, resolved: Set<string>, seen = new Map<number, number>()): Topic[] {
  const meta = metaOf(all, synced);
  const by = new Map<number, Item[]>();
  for (const it of [...all].sort((a, b) => a.seq - b.seq)) {
    if (!shown(it)) continue;
    const n = typeof it.topic === "number" ? it.topic : 0;
    by.set(n, [...(by.get(n) ?? []), it]);
  }
  const out: Topic[] = [];
  for (const [n, items] of by) {
    const m = meta.get(n);
    if (m?.state === "deleted") continue; // the person deleted it (its items go too, SPEC §4.1)
    const said = items.filter((it) => it.t === "msg");
    const last = Math.max(...(said.length ? said : items).map((it) => it.ts));
    // Only an open card is input needed: a question in an answer is just the answer's end (SPEC §7.4).
    const open = items.find((it) => it.t === "approval" && !resolved.has(String(it.id)));
    // Seen: the furthest mark, from the computer's list, the topic's latest item or this device's own report.
    const upTo = Math.max(m?.seen ?? 0, seen.get(n) ?? 0);
    out.push({
      n,
      items,
      title: m?.title || firstWords(items),
      state: m?.state ?? "",
      question: open ? String(open.title ?? "") : "",
      schedule: m?.schedule,
      prompt: promptMix(m?.prompt),
      last,
      needsInput: !!open,
      unseen: n ? items.filter((it) => isNews(it) && it.seq > upTo).map((it) => it.seq) : [],
    });
  }
  return out.sort((a, b) => a.last - b.last || a.n - b.n);
}

/** The groups the chat shows, in order: each day's topics (by their last message), then Needs input. */
export function groups(list: Topic[], day: (ts: number) => string): { label: string; topics: Topic[] }[] {
  const out: { label: string; topics: Topic[] }[] = [];
  for (const t of list.filter((t) => !t.needsInput)) {
    const label = day(t.last);
    if (out[out.length - 1]?.label === label) out[out.length - 1].topics.push(t);
    else out.push({ label, topics: [t] });
  }
  const waiting = list.filter((t) => t.needsInput);
  if (waiting.length) out.push({ label: "Needs input", topics: waiting });
  return out;
}

/** A topic line's time: HH:MM of its last message. */
export function lineTime(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** When a topic checks next, on its line: the time today; the weekday and time within the week ("Thu 08:00");
 * further off, the date and time (2026-11-30: a weekly or monthly check showed a bare time, as if today). */
export function nextTime(ts: number, now: number = Date.now() / 1000): string {
  const d = new Date(ts * 1000);
  const n = new Date(now * 1000);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(d) - midnight(n)) / 86_400_000);
  const time = lineTime(ts);
  if (days <= 0) return time;
  if (days < 7) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return `${formatDate(d, n)} ${time}`;
}

/** A day's heading in the chat (SPEC §7.4 "Topics"): "Today", "Yesterday", "Last week · <date>" for the five days
 * before, then the date. */
export function dayWords(ts: number, now: number): string {
  const d = new Date(ts * 1000);
  const n = new Date(now * 1000);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(n) - midnight(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const date = formatDate(d, n);
  return days > 1 && days < 7 ? `Last week · ${date}` : date;
}
