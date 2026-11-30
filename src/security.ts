// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
// Security (SPEC §5.7): where sha's cards went (a site, a person, Google search, Drive…), one narrow row each, with
// how often it asked and the trust the person chose: a site Always ask / Read / Read & write, a person Always ask /
// Message & mail, anything else Always ask / Allow. The most trusted first, then the most asked. The person's own
// choice, so no card.
import type { Client } from "./client";
import { ICONS, h, icon, openSheet } from "./dom";

export interface Place {
  dest: string;
  name: string; // "waitrose.com", "Natalia", "Google search"
  how: string; // "site", "whatsapp.com", "email", ""
  count: number;
  last: number; // epoch seconds
  level: string;
  levels: string[]; // the choices, lowest first
}

export interface SecurityUi {
  close(): void;
  show(items: Place[]): void;
}

export const LEVEL_NAMES: Record<string, string> = {
  ask: "Always ask",
  read: "Read",
  write: "Read & write",
  message: "Message & mail",
  allow: "Allow",
};

/** The computer's `security` list, keeping only well-formed entries. */
export function places(raw: unknown): Place[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e) => !!e && typeof e.dest === "string" && typeof e.name === "string" && typeof e.count === "number" && Array.isArray(e.levels))
    .map((e) => {
      const levels = (e.levels as unknown[]).filter((l): l is string => typeof l === "string");
      return {
        dest: e.dest,
        name: e.name,
        how: typeof e.how === "string" ? e.how : "",
        count: e.count,
        last: typeof e.last === "number" ? e.last : 0,
        level: typeof e.level === "string" && levels.includes(e.level) ? e.level : "ask",
        levels,
      };
    });
}

export function openSecurity(client: Client, onClose: () => void): SecurityUi {
  const close = h("button", { class: "icon-btn", type: "button", "aria-label": "Close" }, icon(ICONS.close));
  const list = h("div", { class: "places" }, h("p", { class: "fine" }, client.computer ? "Loading…" : "Your computer is offline."));
  const content = h(
    "div",
    { class: "sheet-in security" },
    h("header", {}, h("h2", {}, "Security"), close),
    h("p", { class: "fine" }, "Where sha asked you first, and how often. Choose how far it may go there without asking."),
    list,
  );
  const { shut } = openSheet("Security", content, onClose);
  close.onclick = shut;
  void client.send({ t: "security_request" });

  return {
    close: shut,
    show(items) {
      list.replaceChildren(
        ...(items.length
          ? items.map((p) => {
              const pick = h("select", { "aria-label": `Trust for ${p.name}` }) as HTMLSelectElement;
              for (const l of p.levels) pick.append(h("option", { value: l }, LEVEL_NAMES[l] ?? l));
              pick.value = p.level;
              if (p.level !== "ask") pick.classList.add("on");
              pick.onchange = async () => {
                pick.disabled = true;
                if (!(await client.send({ t: "security_set", dest: p.dest, level: pick.value }))) {
                  pick.value = p.level;
                  pick.disabled = false;
                }
                // The computer sends the list again, sorted with the new choice.
              };
              return h(
                "div",
                { class: "place" },
                h("span", { class: "who", title: p.dest }, p.name, p.how && p.how !== "site" ? h("small", {}, p.how) : ""),
                h("small", { class: "asked" }, `asked ${p.count}×`),
                pick,
              );
            })
          : [h("p", { class: "fine" }, "Nothing yet. Each time sha asks you before doing something, it shows here.")]),
      );
    },
  };
}
