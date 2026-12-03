// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
import { describe, expect, it } from "vitest";
import type { Client, TraceEvent } from "../src/client";
import { stats } from "../src/client";
import { detailsLines, stepsSummary } from "../src/details";
import { loadLevel, statsChips, statsPanel, tempLevel } from "../src/stats";

const ev = (ts: string, kind: string, extra: Record<string, unknown> = {}) => ({ ts, kind, ...extra }) as TraceEvent;
const model = (ts: string, label = "") => ev(ts, "model", { model: "m", text: "", calls: label ? [{ name: "x", args: "{}", label }] : [] });
const tool = (ts: string, label: string) => ev(ts, "tool", { name: label.replace(" ", "_"), label, args: "{}", result: "ok" });

function fakeClient(online = true) {
  const sent: Record<string, unknown>[] = [];
  return { client: { computer: online, send: async (m: Record<string, unknown>) => (sent.push(m), true) } as unknown as Client, sent };
}

describe("Details line (SPEC §7.4)", () => {
  it("says what it used and how many steps, in the person's words", () => {
    expect(stepsSummary([model("1", "web search"), tool("2", "web search"), model("3", "browser"), tool("4", "browser"), model("5")])).toBe("web search, browser · 5 steps");
    expect(stepsSummary([model("1")])).toBe("1 step");
  });

  it("is live while the records come, and adds them as they happen when open", () => {
    const { client, sent } = fakeClient();
    const d = detailsLines(client);
    const el = d.line(7, "t1");
    const toggle = el.querySelector("button")!;
    const body = el.querySelector(".steps-body") as HTMLElement;
    expect(body.hidden).toBe(true);
    d.step("t1", model("a", "browser"));
    expect(el.classList.contains("live")).toBe(true);
    expect(el.textContent).toContain("browser · 1 step");
    toggle.click();
    expect(body.hidden).toBe(false);
    expect(sent).toEqual([{ t: "trace_request", seq: 7 }]); // the whole record so far, from the computer
    d.trace(7, [ev("0", "user", { text: "hi" }), model("a", "browser")]);
    d.step("t1", tool("b", "browser"));
    expect(body.querySelectorAll(".trace-row").length).toBe(3); // the record so far, then what came live
    d.idle();
    expect(el.classList.contains("live")).toBe(false);
    toggle.click();
    expect(body.hidden).toBe(true);
  });

  it("shows the prompt the model was given, each part labelled and collapsed (SPEC §7.4)", () => {
    const { client } = fakeClient();
    const d = detailsLines(client);
    const el = d.line(9, "t9");
    el.querySelector("button")!.click();
    const prompt = ev("0", "prompt", {
      tokens: 21000,
      tools: ["web_search", "topic_read"],
      messages: [
        { label: "System prompt (the same on every request)", chars: 9000, text: "" },
        { label: "Context: today, the person, what sha remembers", chars: 40, text: "<context>…" },
        { label: "Cut here", chars: 70, text: "[42 earlier messages of this topic aren't shown here; topic_read 7 reads them]" },
        { label: "sha's notes on this topic (memory)", chars: 30, text: "[sha's notes on this topic, covering what's cut above:\nhotel near Alfama]" },
        { label: "This message", chars: 14, text: "and the hotel?" },
      ],
    });
    d.trace(9, [prompt]);
    const row = el.querySelector(".trace-row")!;
    expect(row.textContent).toContain("Prompt");
    expect(row.textContent).toContain("~21,000 tokens · 5 parts · 2 tools");
    expect(row.querySelector(".prompt-part")!.textContent).toBe("System prompt (the same on every request) · 9,000 characters");
    const sections = [...row.querySelectorAll("details")];
    expect(sections.map((x) => x.querySelector("summary")!.textContent)).toEqual([
      "Context: today, the person, what sha remembers · 40 characters",
      "Cut here · 70 characters",
      "sha's notes on this topic (memory) · 30 characters",
      "This message · 14 characters",
      "Tools",
    ]);
    expect(sections.every((x) => !x.open)).toBe(true); // collapsed
  });

  it("closes open lines on screen for Escape and Back, before the topic (SPEC §7.4)", () => {
    const { client } = fakeClient();
    const d = detailsLines(client);
    const a = d.line(1, "a");
    const b = d.line(2, "b");
    document.body.append(a, b);
    expect(d.anyOpen()).toBe(false);
    expect(d.closeOpen()).toBe(false); // nothing open: Escape goes on to the topic
    a.querySelector("button")!.click();
    b.querySelector("button")!.click();
    expect(d.anyOpen()).toBe(true);
    expect(d.closeOpen()).toBe(true);
    expect([a, b].map((x) => (x.querySelector(".steps-body") as HTMLElement).hidden)).toEqual([true, true]);
    expect(d.anyOpen()).toBe(false);
    a.querySelector("button")!.click();
    a.remove(); // its topic collapsed: not on screen, so not Escape's to close
    expect(d.anyOpen()).toBe(false);
  });

  it("a background check's line says so, and opens like any other (SPEC §7.4)", () => {
    const { client, sent } = fakeClient();
    const d = detailsLines(client);
    const el = d.line(12, "check-1", true);
    expect(el.querySelector("b")!.textContent).toBe("Check details");
    el.querySelector("button")!.click();
    expect(sent).toEqual([{ t: "trace_request", seq: 12 }]);
    expect(d.line(13, "req-1").querySelector("b")!.textContent).toBe("Details");
  });

  it("an earlier request's line, opened later, shows what the computer kept", () => {
    const { client } = fakeClient();
    const d = detailsLines(client);
    const el = d.line(3, "old");
    el.querySelector("button")!.click();
    d.trace(3, [model("a", "web search"), tool("b", "web search")]);
    expect(el.querySelectorAll(".trace-row").length).toBe(2);
    expect(el.textContent).toContain("web search · 2 steps");
  });
});

describe("Live diagnostics (SPEC §7.4)", () => {
  it("one small chip per part, with the numbers in full on hover", () => {
    const s = stats({ t: "stats", cpu: { load: 23, temp: 54 }, mem: { used: 31.4, total: 125.7 }, gpu: { load: 91, temp: 78, mem: 14.1, mem_total: 15.9 } });
    expect(statsChips(s)).toEqual([
      { label: "CPU", load: 23, temp: 54, title: "CPU 23% · 54°C" },
      { label: "RAM", load: 25, title: "RAM 31.4 of 126 GB" },
      { label: "GPU", load: 91, temp: 78, title: "GPU 91% · 78°C · VRAM 14.1 of 15.9 GB" },
    ]);
    expect(statsChips(stats({ t: "stats", cpu: { load: "x" }, gpu: { load: 1 } }))).toEqual([]); // not numbers: left out
  });

  it("colours by level", () => {
    expect([loadLevel(23), loadLevel(60), loadLevel(91)]).toEqual(["ok", "warn", "hot"]);
    expect([tempLevel(54), tempLevel(78), tempLevel(88)]).toEqual(["ok", "warn", "hot"]);
    const p = statsPanel();
    p.show(stats({ t: "stats", gpu: { load: 91, temp: 78, mem: 1, mem_total: 2 } }));
    expect(p.el.querySelector(".bar")?.className).toBe("bar hot");
    expect(p.el.querySelector(".temp")?.className).toBe("temp warn");
    expect(p.el.textContent).toBe("GPU78°");
  });
});
