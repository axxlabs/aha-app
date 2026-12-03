// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Axxlabs Limited
// Security (SPEC §5.7): where sha's cards went (a site, a person, Google search, Drive…), one narrow row each, with
// how often it asked and the trust the person chose: a site Always Ask / Read Only / Write Privately / Post Publicly, a person Always Ask /
// Message (chats and email), anything else Always ask / Allow. The most trusted first, then the most asked. The person's own
// choice, so no card. A person on two channels (a WhatsApp chat, an address) is linked by the person, "Same person
// as…", and split again with Unlink.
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
  person: boolean; // a chat or an address: can be linked to another as the same person
  members: { dest: string; name: string; how: string }[]; // a linked person's chats and addresses ([] when one)
}

export interface SecurityUi {
  close(): void;
  show(items: Place[], openAny?: boolean): void;
  /** Esc and Back clear the filter first, then close the pane (2026-12-03); false if it was empty. */
  clearFilter(): boolean;
}

/** Whether a row matches what's typed in the filter: its name, how it's reached, its address, or a linked one's. */
export function matches(p: Place, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = [p.name, p.how, p.dest, ...p.members.flatMap((m) => [m.name, m.dest])].join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

export const LEVEL_NAMES: Record<string, string> = {
  ask: "Always Ask",
  read: "Read Only",
  write: "Write Privately",
  post: "Post Publicly",
  message: "Message",
  allow: "Allow",
};

/** A column to sort by, and which way (SPEC §5.7): the computer's own order (most trusted, then most asked) until
 * the person picks one. */
export type SortKey = "name" | "count" | "trust";
export interface Sort {
  key: SortKey;
  down: boolean;
}

const rank = (p: Place) => Math.max(0, p.levels.indexOf(p.level));

/** The rows in the chosen order; ties keep the computer's order. */
export function sorted(items: Place[], sort: Sort | null): Place[] {
  if (!sort) return items;
  const by: Record<SortKey, (a: Place, b: Place) => number> = {
    name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    count: (a, b) => a.count - b.count,
    trust: (a, b) => rank(a) - rank(b),
  };
  const sign = sort.down ? -1 : 1;
  return items.map((p, i) => [p, i] as const).sort(([a, i], [b, j]) => sign * by[sort.key](a, b) || i - j).map(([p]) => p);
}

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
        person: e.person === true,
        members: Array.isArray(e.members)
          ? e.members.filter((m: unknown): m is { dest: string; name: string; how: string } => !!m && typeof (m as { dest?: unknown }).dest === "string" && typeof (m as { name?: unknown }).name === "string").map((m: { dest: string; name: string; how?: unknown }) => ({ dest: m.dest, name: m.name, how: typeof m.how === "string" ? m.how : "" }))
          : [],
      };
    });
}

export function openSecurity(client: Client, onClose: () => void): SecurityUi {
  const close = h("button", { class: "icon-btn", type: "button", "aria-label": "Close" }, icon(ICONS.close));
  const list = h("div", { class: "places" }, h("p", { class: "fine" }, client.computer ? "Loading…" : "Your computer is offline."));
  // A filter over the rows (2026-12-03): every word typed must appear in the row's name or address.
  const filterBox = h("input", { type: "search", class: "filter", placeholder: "Filter", "aria-label": "Filter Security", autocapitalize: "off", spellcheck: "false" }) as HTMLInputElement;
  // One switch for every site (SPEC §5.7, 2026-12-03): opening a site to read it never asks. Typing, sending and
  // searching still do, and so does an address sha put together with data in it.
  const openAny = h("input", { type: "checkbox", disabled: "" }) as HTMLInputElement;
  const openAnyRow = h("label", { class: "row open-any" }, openAny, h("span", {}, "Open websites to read without asking", h("small", {}, "Home pages only. Typing, sending and searching still ask.")));
  openAny.onchange = async () => {
    const want = openAny.checked;
    openAny.disabled = true;
    if (!(await client.send({ t: "security_open_any", on: want }))) {
      openAny.checked = !want;
      openAny.disabled = false;
    }
  };
  const content = h(
    "div",
    { class: "sheet-in security" },
    h("header", {}, h("h2", {}, "Security"), close),
    h("p", { class: "fine" }, "Where sha asked you first, and how often. Choose how far it may go there without asking."),
    openAnyRow,
    filterBox,
    list,
  );
  const { shut } = openSheet("Security", content, onClose);
  const clearFilter = (): boolean => {
    if (!filterBox.value) return false;
    filterBox.value = "";
    ui.show(last);
    return true;
  };
  filterBox.oninput = () => ui.show(last);
  // Esc inside the pane: the filter first, then the pane (2026-12-03).
  content.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && clearFilter()) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  close.onclick = shut;
  void client.send({ t: "security_request" });

  // The first row sorts by each column; a second tap turns it round. Kept while the pane is open, as the list comes
  // again with every change.
  let sort: Sort | null = null;
  let last: Place[] = [];
  let ui: SecurityUi;
  const heads = () => {
    const head = (key: SortKey, label: string, first: boolean) => {
      const on = sort?.key === key;
      const b = h("button", { type: "button", class: `sort${on ? " on" : ""}`, "aria-pressed": String(on) }, label, on ? (sort!.down ? " ↓" : " ↑") : "");
      b.onclick = () => {
        sort = on ? { key, down: !sort!.down } : { key, down: !first };
        ui.show(last);
      };
      return b;
    };
    return h("div", { class: "place heads" }, head("name", "Name", true), head("count", "Asked", false), head("trust", "Trust", false), h("span"));
  };

  ui = {
    close: shut,
    clearFilter,
    show(items, on) {
      if (typeof on === "boolean") {
        openAny.checked = on;
        openAny.disabled = false;
      }
      last = items;
      const q = filterBox.value.trim();
      const rows = sorted(q ? items.filter((p) => matches(p, q)) : items, sort);
      list.replaceChildren(
        ...(items.length ? [heads()] : []),
        ...(items.length
          ? rows.map((p) => {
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
              const row = h(
                "div",
                { class: "place" },
                h("span", { class: "who", title: p.dest }, p.name, p.how && p.how !== "site" ? h("small", {}, p.how) : ""),
                h("small", { class: "asked" }, `asked ${p.count}×`),
                pick,
              );
              if (!p.person) {
                row.append(h("span")); // the ⋯ column, empty: every row has the same four columns
                return row;
              }
              // A person: "Same person as…" links this row to another; each linked chat or address can be split off.
              const more = h("button", { class: "link-btn", type: "button", "aria-label": `Link ${p.name}`, title: "Same person as…", "aria-expanded": "false" }, "⋯");
              row.append(more);
              const panel = h("div", { class: "place-links", hidden: "" });
              const send = async (msg: Record<string, unknown>) => {
                if (!(await client.send(msg))) panel.append(h("p", { class: "fine" }, "Your computer is offline."));
              };
              const others = items.filter((o) => o.person && o.dest !== p.dest);
              if (others.length) {
                const same = h("select", { "aria-label": `${p.name} is the same person as` }, h("option", { value: "" }, "Same person as…")) as HTMLSelectElement;
                for (const o of others) same.append(h("option", { value: o.dest }, o.how && o.how !== "site" ? `${o.name} · ${o.how}` : o.name));
                same.onchange = () => same.value && void send({ t: "security_link", dest: p.dest, to: same.value });
                panel.append(same);
              }
              for (const m of p.members) {
                const split = h("button", { class: "btn", type: "button" }, "Unlink");
                split.onclick = () => void send({ t: "security_link", dest: m.dest, to: "" });
                panel.append(h("div", { class: "member" }, h("span", {}, m.name, m.how ? h("small", {}, m.how) : ""), split));
              }
              more.onclick = () => {
                panel.hidden = !panel.hidden;
                more.setAttribute("aria-expanded", String(!panel.hidden));
              };
              return h("div", {}, row, panel);
            })
          : [h("p", { class: "fine" }, "Nothing yet. Each time sha asks you before doing something, it shows here.")]),
        ...(items.length && !rows.length ? [h("p", { class: "fine" }, "Nothing matches.")] : []),
      );
    },
  };
  return ui;
}
