// Shared helpers for the portal's ES modules. No build step.

export class AuthError extends Error {}

export async function api(path, { method = "GET", body } = {}) {
  const init = { method, credentials: "same-origin", headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (res.status === 401) throw new AuthError("Not signed in");
  if (!res.ok) {
    let message = "";
    try {
      message = (await res.json()).error ?? "";
    } catch {
      // Non-JSON error body.
    }
    throw new Error(message || `Request failed (HTTP ${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

/** Tiny DOM builder: h("div", { class: "x", onclick: fn, hidden: true }, "text", child). */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

// 20×20 stroke icons. Each value is a list of path data.
const ICONS = {
  back: ["M12 4l-6 6 6 6"],
  close: ["M5 5l10 10", "M15 5L5 15"],
  chat: ["M3.5 4.5h13v9h-7l-3.5 3v-3h-2.5z"],
  fullscreen: ["M3.5 7.5v-4h4", "M16.5 7.5v-4h-4", "M3.5 12.5v4h4", "M16.5 12.5v4h-4"],
  keyboard: ["M2.5 5.5h15v9h-15z", "M5.5 8.5h1", "M9.5 8.5h1", "M13.5 8.5h1", "M6 11.5h8"],
  trackpad: ["M3.5 3.5h13v13h-13z", "M3.5 12.5h13", "M10 12.5v4"],
  touch: ["M8 10V4.5a1.5 1.5 0 013 0V9l3.6.9a1.5 1.5 0 011.1 1.7l-.6 3.4a2 2 0 01-2 1.5H9.6a2 2 0 01-1.6-.8L5 12l1-1z"],
  power: ["M10 3v6", "M6 5.3a6 6 0 108 0"],
  send: ["M3.5 10h12", "M11 5.5l4.5 4.5-4.5 4.5"],
  stop: ["M5.5 5.5h9v9h-9z"],
  plus: ["M10 4v12", "M4 10h12"],
};

/** Monochrome 20px icon; purely decorative (the control carries the name). */
export function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function githubIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute(
    "d",
    "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z",
  );
  svg.append(path);
  return svg;
}

/** A status label with its dot: statusBadge("online", "Online"). */
export function statusBadge(kind, text) {
  return h("span", { class: `badge badge-${kind}` }, h("span", { class: "badge-dot" }), h("span", { class: "badge-text" }, text));
}

export function setStatusBadge(badge, kind, text) {
  badge.className = `badge badge-${kind}`;
  badge.lastChild.textContent = text;
}

export function timeAgo(ms) {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days} d ago`;
  return new Date(ms).toLocaleDateString();
}

export function capitalize(text) {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/** localStorage that tolerates private mode and disabled storage. */
export const prefs = {
  get(key, fallback) {
    try {
      return localStorage.getItem(`doremote.${key}`) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`doremote.${key}`, value);
    } catch {
      // Preference just doesn't persist.
    }
  },
};
