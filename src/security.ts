// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
// Security (SPEC §5.7): every kind of card sha has asked, and where it went ("message · Natalia", "browse ·
// waitrose.com"), the most used first, since those are the ones worth skipping. Ticked Trusted, that card stops
// asking. The person's own tick, so no card.
import type { Client } from "./client";
import { ICONS, h, icon, openSheet } from "./dom";
import { formatDate } from "./markdown";

export interface CardUse {
  key: string;
  kind: string; // "message", "browse", "type", "email", "search"…
  to: string; // where it goes: a chat, a site, people; "" for none
  count: number;
  last: number; // epoch seconds
  trusted: boolean;
}

export interface SecurityUi {
  close(): void;
  show(items: CardUse[]): void;
}

/** The computer's `security` list, keeping only well-formed entries. */
export function cardUses(raw: unknown): CardUse[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e) => !!e && typeof e.key === "string" && typeof e.kind === "string" && typeof e.count === "number")
    .map((e) => ({ key: e.key, kind: e.kind, to: typeof e.to === "string" ? e.to : "", count: e.count, last: typeof e.last === "number" ? e.last : 0, trusted: e.trusted === true }));
}

export function openSecurity(client: Client, onClose: () => void): SecurityUi {
  const close = h("button", { class: "icon-btn", type: "button", "aria-label": "Close" }, icon(ICONS.close));
  const list = h("div", { class: "uses" }, h("p", { class: "fine" }, client.computer ? "Loading…" : "Your computer is offline."));
  const content = h(
    "div",
    { class: "sheet-in security" },
    h("header", {}, h("h2", {}, "Security"), close),
    h("p", { class: "fine" }, "What sha asked you before doing, and how often. Tick Trusted and it stops asking for that one. The most asked are at the top."),
    h("section", {}, list),
  );
  const { shut } = openSheet("Security", content, onClose);
  close.onclick = shut;
  void client.send({ t: "security_request" });

  return {
    close: shut,
    show(items) {
      list.replaceChildren(
        ...(items.length
          ? items.map((u) => {
              const tick = h("input", { type: "checkbox", "aria-label": `Trust ${u.kind}${u.to ? ` to ${u.to}` : ""}` }) as HTMLInputElement;
              tick.checked = u.trusted;
              tick.onchange = async () => {
                tick.disabled = true;
                if (!(await client.send({ t: "security_trust", key: u.key, trusted: tick.checked }))) {
                  tick.checked = !tick.checked;
                  tick.disabled = false;
                }
              };
              const when = u.last ? ` · last ${formatDate(new Date(u.last * 1000))}` : "";
              return h(
                "div",
                { class: "row use" },
                h("span", {}, h("b", {}, u.kind), u.to ? `: ${u.to}` : "", h("small", {}, `${u.count} ${u.count === 1 ? "time" : "times"}${when}`)),
                h("label", { class: "trust" }, tick, "Trusted"),
              );
            })
          : [h("p", { class: "fine" }, "Nothing yet. Each time sha asks you before doing something, it shows here.")]),
      );
    },
  };
}
