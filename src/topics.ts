// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
// A topic that checks on its own (SPEC §4.1 "No Tasks pane"): under its title, a strip with when it wakes next,
// how often and until what, and Run now, Edit and Stop; the person's own actions, so no card.
import type { Client } from "./client";
import { ask, h } from "./dom";
import type { Schedule } from "./fold";
import { formatDate } from "./markdown";

/** "Every 30 min", "Every 4 hours", "Every day at 08:00", "Every week on Mon 08:00", "Once on 2026-12-24 09:00". */
export function everyWords(s: Pick<Schedule, "every" | "at" | "repeat">): string {
  if (s.at?.length) {
    const times = s.at.join(" and ");
    if (s.repeat === "once") return `Once on ${times}`;
    if (s.repeat === "weekly") return `Every week on ${times}`;
    if (s.repeat === "monthly") return `Every month on day ${s.at.map((t) => t.replace(" ", " at ")).join(" and ")}`;
    return `Every day at ${times}`;
  }
  const m = Math.round(s.every / 60);
  if (m % 1440 === 0) return m === 1440 ? "Every day" : `Every ${m / 1440} days`;
  if (m % 60 === 0) return m === 60 ? "Every hour" : `Every ${m / 60} hours`;
  return `Every ${m} min`;
}

/** An epoch time as a datetime-local input's value, in this device's time. */
export function toLocalInput(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A datetime-local input's value as epoch seconds, or null when empty or not a time. */
export function fromLocalInput(value: string): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : Math.round(t / 1000);
}

/** The strip's first line: when it wakes next. */
export function nextWords(s: Pick<Schedule, "next" | "paused">, now: number, when: (epoch: number) => string): string {
  if (s.paused) return "Paused until you answer";
  return s.next <= now ? "Next check when sha is idle" : `Next check ${when(s.next)}`;
}

/** The idle line (SPEC §3.4): checks wait for a quiet household, as long as the computer says (`topic_idle`);
 * 5 minutes until it has. */
let idleAfter = 300;
export function idleLine(seconds = idleAfter): string {
  const m = Math.max(1, Math.round(seconds / 60));
  return `Checks run after ${m === 1 ? "a minute" : `${m} minutes`} with no one using sha.`;
}

/** The computer said how long checks wait: every strip shown says it too. */
export function setIdleAfter(seconds: number): void {
  idleAfter = seconds;
  for (const el of document.querySelectorAll(".idle-line")) el.textContent = idleLine();
}

export function scheduleStrip(client: Client, n: number, s: Schedule, running = false): HTMLElement {
  // One element for good: the topic list keeps it, so Cancel fills it again rather than swapping in another
  // (2026-12-01: the kept one still had the form).
  const strip = h("div", { class: "strip", role: "group", "aria-label": `Topic ${n} checks on its own` });
  fillStrip(strip, client, n, s, running);
  return strip;
}

function fillStrip(strip: HTMLElement, client: Client, n: number, s: Schedule, running: boolean): void {
  const when = (epoch: number) => {
    const d = new Date(epoch * 1000);
    const clock = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return new Date().toDateString() === d.toDateString() ? clock : `${formatDate(d)} ${clock}`;
  };
  const ends = s.done_when === "never" ? "until you stop it" : `until ${s.done_when}`;
  const line = h("p", { class: "strip-line" }, h("b", {}, nextWords(s, Date.now() / 1000, when)), ` · ${everyWords(s)}, ${ends}`);
  // Run now says what's happening: waiting for the model, or running (2026-11-30: no sign of a press, so it was
  // pressed twice).
  const run = h("button", { class: "run", type: "button" }, running ? "Running…" : s.starting ? "Starting…" : "Run now");
  if (running || s.starting) run.setAttribute("disabled", "");
  const edit = h("button", { class: "run", type: "button" }, "Edit");
  // Stop: this topic's run, now (greyed when nothing runs in it); Delete: the schedule (2026-11-30).
  const stop = h("button", { class: "run quiet", type: "button", title: running ? "Stop what it's doing now" : "Nothing running" }, "Stop");
  if (!running) stop.setAttribute("disabled", "");
  const del = h("button", { class: "run quiet", type: "button", title: "It won't check on its own any more" }, "Delete");
  const about = h("details", {}, h("summary", {}, `Waiting for: ${s.waiting_for}`), h("p", {}, s.prompt), h("p", { class: "fine idle-line" }, idleLine()));
  strip.replaceChildren(line, about, h("div", { class: "strip-actions" }, run, edit, stop, del));
  run.onclick = async () => {
    run.setAttribute("disabled", "");
    run.textContent = "Starting…";
    if (!(await client.send({ t: "topic_run", topic: n }))) {
      run.removeAttribute("disabled");
      run.textContent = "Run now";
    }
  };
  stop.onclick = async () => {
    stop.setAttribute("disabled", "");
    if (!(await client.send({ t: "topic_halt", topic: n }))) stop.removeAttribute("disabled");
  };
  del.onclick = async () => {
    if (!(await ask(`Delete topic ${n}'s schedule? The topic stays; it just won't check on its own.`, "Delete schedule"))) return;
    del.setAttribute("disabled", "");
    if (!(await client.send({ t: "topic_stop", topic: n }))) del.removeAttribute("disabled");
  };
  edit.onclick = () => {
    const field = (label: string, input: HTMLElement) => h("label", {}, h("span", {}, label), input);
    const title = h("input", { type: "text", value: s.waiting_for, maxlength: "120" }) as HTMLInputElement;
    const box = h("textarea", { rows: "5", maxlength: "2000" }, s.prompt) as HTMLTextAreaElement;
    const doneWhen = h("input", { type: "text", value: s.done_when, maxlength: "300", placeholder: "What ends it, or never" }) as HTMLInputElement;
    const every = h("input", { type: "number", min: "5", step: "1", value: String(Math.round(s.every / 60)) }) as HTMLInputElement;
    // The computer's own words for set times (background.parse_checks): "daily 08:00", "once 2026-12-24 09:00"…
    const at = h("input", { type: "text", value: s.at?.length ? `${s.repeat ?? "daily"} ${s.at.join(", ")}` : "", placeholder: "daily 08:00 · weekly Mon 08:00 · monthly 15 08:00 · once 2026-12-24 09:00", autocapitalize: "off" }) as HTMLInputElement;
    const nextShown = toLocalInput(Math.max(s.next, Date.now() / 1000));
    const nextAt = h("input", { type: "datetime-local", value: nextShown }) as HTMLInputElement;
    const error = h("p", { class: "fine error", hidden: "" });
    const save = h("button", { class: "run", type: "button" }, "Save");
    const back = h("button", { class: "run quiet", type: "button" }, "Cancel");
    const form = h(
      "div",
      { class: "task-edit" },
      field("Waiting for", title),
      field("How it checks", box),
      field("Done when (or never)", doneWhen),
      h("div", { class: "task-edit-row" }, field("Check every (minutes)", every), field("Or at set times", at), field("Next check", nextAt)),
      error,
      h("div", { class: "task-edit-actions" }, back, save),
    );
    strip.replaceChildren(form);
    back.onclick = () => fillStrip(strip, client, n, s, running);
    save.onclick = async () => {
      const minutes = Number(every.value);
      const next = nextAt.value === nextShown ? null : fromLocalInput(nextAt.value); // unchanged: the times set it
      if (!at.value.trim() && (!Number.isFinite(minutes) || minutes < 5)) {
        error.textContent = "Check at most every 5 minutes.";
        error.hidden = false;
        return;
      }
      save.setAttribute("disabled", "");
      const sent = await client.send({
        t: "topic_edit",
        topic: n,
        title: title.value.trim(),
        prompt: box.value.trim(),
        done_when: doneWhen.value.trim(),
        ...(at.value.trim() ? { when: at.value.trim() } : { every: Math.round(minutes) * 60 }),
        ...(next ? { next } : {}),
      });
      if (!sent) {
        save.removeAttribute("disabled");
        error.textContent = "Your computer is offline.";
        error.hidden = false;
      }
      // The computer sends the topic again with its new schedule, and the strip is drawn from it.
    };
    title.focus();
  };
}
