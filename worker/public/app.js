// doremote portal: vanilla ES modules, no build step.

import { AuthError, api, githubIcon, h, setStatusBadge, statusBadge, timeAgo } from "./dom.js";
import { renderViewer } from "./viewer.js";

const app = document.getElementById("app");

const PRESETS = [
  [1280, 720],
  [1600, 900],
  [1920, 1080],
  [2560, 1440],
  [3840, 2160],
];
const LIMITS = { minW: 640, maxW: 7680, minH: 480, maxH: 4320 };
const OS_LABELS = { darwin: "macOS", windows: "Windows" };
const REFRESH_MS = 5000;

let me = null;
let cleanupView = null;

function signInHref() {
  return `/auth/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
}

function showSignedOut() {
  me = null;
  route();
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function route() {
  if (cleanupView) {
    const cleanup = cleanupView;
    cleanupView = null;
    cleanup();
  }
  if (!me) {
    try {
      me = await api("/api/me");
    } catch (err) {
      if (err instanceof AuthError) return renderSignedOut();
      return renderFatal(err);
    }
  }
  const view = /^#\/view\/([0-9a-f-]{36})$/.exec(location.hash);
  if (view) {
    cleanupView = renderViewer(view[1], {
      mount: app,
      isSignedIn: () => me !== null,
      onAuthExpired: () => (me = null),
      reroute: route,
    });
  } else if (location.hash === "#/account") {
    renderAccount();
  } else {
    renderMachines();
  }
}

window.addEventListener("hashchange", route);
route();

// ---------------------------------------------------------------------------
// Signed out / fatal
// ---------------------------------------------------------------------------

function renderSignedOut() {
  document.title = "doremote";
  app.replaceChildren(
    h(
      "main",
      { class: "gate" },
      h(
        "div",
        { class: "gate-panel" },
        h("div", { class: "logo" }, "doremote"),
        h("h1", {}, "Sign in to reach your computers"),
        h(
          "p",
          { class: "muted" },
          "Run the doremote app on a Mac or Windows PC, pair it with your GitHub account, and control it from this browser.",
        ),
        h("a", { class: "btn btn-primary btn-lg", href: signInHref() }, githubIcon(), "Sign in with GitHub"),
      ),
    ),
  );
}

function renderFatal(err) {
  app.replaceChildren(
    h(
      "main",
      { class: "gate" },
      h(
        "div",
        { class: "gate-panel" },
        h("div", { class: "logo" }, "doremote"),
        h("h1", {}, "doremote couldn't load"),
        h("p", { class: "muted" }, err instanceof Error ? err.message : String(err)),
        h("button", { class: "btn btn-primary", type: "button", onclick: () => route() }, "Retry"),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

function topbar(current) {
  const signOut = async () => {
    try {
      await fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
    } finally {
      if (location.hash) history.replaceState(null, "", location.pathname + location.search);
      showSignedOut();
    }
  };
  const navLink = (href, label, key) =>
    h("a", { class: "nav-link", href, "aria-current": current === key ? "page" : null }, label);
  return h(
    "header",
    { class: "topbar" },
    h("a", { class: "logo", href: "#/" }, "doremote"),
    h("nav", { class: "nav", "aria-label": "Sections" }, navLink("#/", "Machines", "machines"), navLink("#/account", "Account", "account")),
    h("span", { class: "spacer" }),
    h(
      "div",
      { class: "user" },
      me.avatar ? h("img", { class: "avatar", src: me.avatar, alt: "", referrerpolicy: "no-referrer" }) : null,
      h("span", { class: "user-login" }, me.login),
      h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: signOut }, "Sign out"),
    ),
  );
}

// ---------------------------------------------------------------------------
// Machine list
// ---------------------------------------------------------------------------

function renderMachines() {
  document.title = "Machines | doremote";
  const list = h("ul", { class: "machines" });
  const empty = h(
    "div",
    { class: "empty", hidden: true },
    h("h2", {}, "No machines yet"),
    h(
      "p",
      { class: "muted" },
      "Install and start the doremote app on a Mac or Windows PC. It opens this site to pair with your account, and the machine then shows up here.",
    ),
    h(
      "a",
      { class: "btn", href: "https://github.com/AVeryLostNomad/doremote/releases/latest", target: "_blank", rel: "noopener noreferrer" },
      "Download the app",
    ),
  );
  const banner = h("div", { class: "banner banner-error", role: "alert", hidden: true });
  const loading = h("div", { class: "loading" }, h("div", { class: "spinner", "aria-label": "Loading" }));

  app.replaceChildren(topbar("machines"), h("main", { class: "container" }, h("h1", {}, "Machines"), banner, loading, list, empty));

  const rows = new Map();
  let disposed = false;
  let inflight = false;

  const showError = (message) => {
    banner.textContent = message;
    banner.hidden = !message;
  };

  async function refresh() {
    if (inflight || disposed) return;
    inflight = true;
    try {
      const machines = await api("/api/machines");
      if (disposed) return;
      showError("");
      loading.remove();
      const seen = new Set();
      for (const [index, machine] of machines.entries()) {
        seen.add(machine.id);
        let row = rows.get(machine.id);
        if (!row) {
          row = machineRow(machine, { onRemoved: () => removeRow(machine.id), onError: showError });
          rows.set(machine.id, row);
        }
        row.update(machine);
        // Keep server order without detaching nodes that are already in place (preserves input focus).
        const at = list.children[index] ?? null;
        if (at !== row.el) list.insertBefore(row.el, at);
      }
      for (const id of [...rows.keys()]) if (!seen.has(id)) removeRow(id);
      empty.hidden = rows.size > 0;
      list.hidden = rows.size === 0;
    } catch (err) {
      if (err instanceof AuthError) return showSignedOut();
      if (!disposed) showError(`Couldn't load machines: ${err.message}`);
    } finally {
      inflight = false;
    }
  }

  function removeRow(id) {
    const row = rows.get(id);
    if (!row) return;
    row.el.remove();
    rows.delete(id);
    empty.hidden = rows.size > 0;
    list.hidden = rows.size === 0;
  }

  const onVisible = () => {
    if (document.visibilityState === "visible") refresh();
  };
  document.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(onVisible, REFRESH_MS);
  refresh();

  cleanupView = () => {
    disposed = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

function presetValue(w, hgt) {
  return `${w}x${hgt}`;
}

function validateResolution(w, hgt) {
  if (!Number.isInteger(w) || !Number.isInteger(hgt)) return "Width and height must be whole numbers.";
  if (w < LIMITS.minW || w > LIMITS.maxW) return `Width must be between ${LIMITS.minW} and ${LIMITS.maxW}.`;
  if (hgt < LIMITS.minH || hgt > LIMITS.maxH) return `Height must be between ${LIMITS.minH} and ${LIMITS.maxH}.`;
  if (w % 2 || hgt % 2) return "Width and height must be even.";
  return "";
}

function machineRow(initial, { onRemoved, onError }) {
  let machine = initial;
  let renaming = false;
  let editingCustom = false;
  let busy = false;

  const status = statusBadge("offline", "Offline");
  const nameEl = h("span", { class: "machine-name" });
  const nameInput = h("input", { class: "input name-input", type: "text", maxlength: "64", hidden: true, "aria-label": "Machine name" });
  const osEl = h("span", {});
  const versionEl = h("span", {});
  const seenEl = h("span", {});
  const connectBtn = h("a", { class: "btn btn-primary" }, "Connect");

  const resId = `res-${initial.id}`;
  const select = h(
    "select",
    { class: "input", id: resId },
    PRESETS.map(([w, hgt]) => h("option", { value: presetValue(w, hgt) }, `${w} × ${hgt}`)),
    h("option", { value: "custom" }, "Custom…"),
  );
  const customW = h("input", { class: "input num", type: "number", min: String(LIMITS.minW), max: String(LIMITS.maxW), step: "2", "aria-label": "Width" });
  const customH = h("input", { class: "input num", type: "number", min: String(LIMITS.minH), max: String(LIMITS.maxH), step: "2", "aria-label": "Height" });
  const applyBtn = h("button", { class: "btn btn-sm", type: "button" }, "Apply");
  const cancelCustomBtn = h("button", { class: "btn btn-ghost btn-sm", type: "button" }, "Cancel");
  const custom = h("div", { class: "custom-res", hidden: true }, customW, h("span", { class: "muted" }, "×"), customH, applyBtn, cancelCustomBtn);

  const renameBtn = h("button", { class: "btn btn-ghost btn-sm", type: "button" }, "Rename");
  const saveNameBtn = h("button", { class: "btn btn-sm", type: "button", hidden: true }, "Save");
  const cancelNameBtn = h("button", { class: "btn btn-ghost btn-sm", type: "button", hidden: true }, "Cancel");
  const removeBtn = h("button", { class: "btn btn-ghost btn-sm btn-danger", type: "button" }, "Remove");

  const el = h(
    "li",
    { class: "machine" },
    h(
      "div",
      { class: "machine-main" },
      h("div", { class: "machine-title" }, nameEl, nameInput, status),
      h("div", { class: "machine-meta" }, osEl, versionEl, seenEl),
    ),
    h("div", { class: "machine-res" }, h("label", { class: "field-label", for: resId }, "Resolution"), select, custom),
    h("div", { class: "machine-actions" }, renameBtn, saveNameBtn, cancelNameBtn, removeBtn, connectBtn),
  );

  function syncResolution() {
    if (editingCustom) return;
    if (PRESETS.some(([pw, ph]) => pw === machine.width && ph === machine.height)) {
      select.value = presetValue(machine.width, machine.height);
      custom.hidden = true;
    } else {
      select.value = "custom";
      custom.hidden = false;
      customW.value = String(machine.width);
      customH.value = String(machine.height);
    }
  }

  function setBusy(value) {
    busy = value;
    el.classList.toggle("busy", value);
    for (const control of [select, customW, customH, applyBtn, renameBtn, saveNameBtn, removeBtn, nameInput]) {
      control.disabled = value;
    }
  }

  async function patch(body) {
    setBusy(true);
    try {
      const updated = await api(`/api/machines/${machine.id}`, { method: "PATCH", body });
      onError("");
      return updated;
    } catch (err) {
      if (err instanceof AuthError) showSignedOut();
      else onError(`Couldn't update "${machine.name}": ${err.message}`);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function applyResolution(w, hgt) {
    const problem = validateResolution(w, hgt);
    if (problem) {
      onError(problem);
      return;
    }
    const updated = await patch({ width: w, height: hgt });
    editingCustom = false;
    update(updated ?? machine);
  }

  select.addEventListener("change", () => {
    if (select.value === "custom") {
      editingCustom = true;
      custom.hidden = false;
      customW.value = String(machine.width);
      customH.value = String(machine.height);
      customW.focus();
      return;
    }
    const [w, hgt] = select.value.split("x").map(Number);
    editingCustom = false;
    custom.hidden = true;
    applyResolution(w, hgt);
  });
  for (const input of [customW, customH]) {
    input.addEventListener("focus", () => (editingCustom = true));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") applyBtn.click();
      if (e.key === "Escape") cancelCustomBtn.click();
    });
  }
  applyBtn.addEventListener("click", () => applyResolution(Number(customW.value), Number(customH.value)));
  cancelCustomBtn.addEventListener("click", () => {
    editingCustom = false;
    syncResolution();
  });

  function setRenaming(value) {
    renaming = value;
    nameEl.hidden = value;
    nameInput.hidden = !value;
    renameBtn.hidden = value;
    saveNameBtn.hidden = !value;
    cancelNameBtn.hidden = !value;
    if (value) {
      nameInput.value = machine.name;
      nameInput.focus();
      nameInput.select();
    }
  }

  async function saveName() {
    const name = nameInput.value.trim();
    if (!name) {
      onError("Name must not be empty.");
      return;
    }
    if (name === machine.name) {
      setRenaming(false);
      return;
    }
    const updated = await patch({ name });
    if (updated) {
      setRenaming(false);
      update(updated);
    }
  }

  renameBtn.addEventListener("click", () => setRenaming(true));
  cancelNameBtn.addEventListener("click", () => setRenaming(false));
  saveNameBtn.addEventListener("click", saveName);
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveName();
    if (e.key === "Escape") setRenaming(false);
  });

  removeBtn.addEventListener("click", async () => {
    const ok = confirm(
      `Remove "${machine.name}"?\n\nIts doremote app will be signed out and has to be paired again to reconnect.`,
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api(`/api/machines/${machine.id}`, { method: "DELETE" });
      onError("");
      onRemoved();
    } catch (err) {
      if (err instanceof AuthError) showSignedOut();
      else onError(`Couldn't remove "${machine.name}": ${err.message}`);
      setBusy(false);
    }
  });

  function update(next) {
    machine = next;
    const label = machine.name || "Unnamed machine";
    if (!renaming) {
      nameEl.textContent = label;
      nameEl.title = label;
    }
    setStatusBadge(status, machine.online ? "online" : "offline", machine.online ? "Online" : "Offline");
    el.classList.toggle("offline", !machine.online);

    osEl.textContent = OS_LABELS[machine.os] ?? machine.os ?? "Unknown OS";
    versionEl.textContent = machine.version ? `v${machine.version.replace(/^v/, "")}` : "";
    versionEl.hidden = !machine.version;
    seenEl.textContent = machine.online ? "" : `Last seen ${timeAgo(machine.lastSeen)}`;
    seenEl.hidden = machine.online;

    if (machine.online) {
      connectBtn.href = `#/view/${machine.id}`;
      connectBtn.classList.remove("disabled");
      connectBtn.removeAttribute("aria-disabled");
      connectBtn.title = `Connect at ${machine.width} × ${machine.height}`;
    } else {
      connectBtn.removeAttribute("href");
      connectBtn.classList.add("disabled");
      connectBtn.setAttribute("aria-disabled", "true");
      connectBtn.title = "Machine is offline";
    }
    if (!busy) syncResolution();
  }

  return { el, update };
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

function renderAccount() {
  document.title = "Account | doremote";
  const banner = h("div", { class: "banner banner-error", role: "alert", hidden: true });
  const body = h("div", {}, h("div", { class: "loading" }, h("div", { class: "spinner", "aria-label": "Loading" })));
  app.replaceChildren(topbar("account"), h("main", { class: "container container-narrow" }, h("h1", {}, "Account"), banner, body));

  let disposed = false;
  cleanupView = () => (disposed = true);

  const showError = (message) => {
    banner.textContent = message;
    banner.hidden = !message;
  };

  /** Runs one account request, then redraws from the account it returns. */
  async function request(path, init, busyControls) {
    for (const control of busyControls) control.disabled = true;
    try {
      const account = await api(path, init);
      if (disposed) return;
      showError("");
      draw(account);
    } catch (err) {
      if (err instanceof AuthError) return showSignedOut();
      if (disposed) return;
      showError(err.message);
      for (const control of busyControls) control.disabled = false;
    }
  }

  function draw(account, { replacing = false } = {}) {
    const profile = h(
      "section",
      { class: "panel" },
      h("h2", {}, "Signed in"),
      h(
        "div",
        { class: "profile" },
        me.avatar ? h("img", { class: "avatar avatar-lg", src: me.avatar, alt: "", referrerpolicy: "no-referrer" }) : null,
        h("div", {}, h("div", { class: "profile-name" }, me.name || me.login), h("div", { class: "muted" }, `github.com/${me.login}`)),
      ),
    );

    const section = h(
      "section",
      { class: "panel" },
      h("h2", {}, "Computer Use"),
      h(
        "p",
        { class: "muted" },
        "An AI model can operate a connected computer for you from a chat panel in the session. It runs on your own OpenRouter account, and screenshots of the computer are sent only to OpenRouter providers that keep no data.",
      ),
    );

    if (!account.available) {
      section.append(h("p", { class: "note" }, "Computer Use isn't set up on this server: it has no key to encrypt stored keys with."));
      body.replaceChildren(profile, section);
      return;
    }

    const key = account.openrouter;
    if (key && !replacing) {
      const replaceBtn = h("button", { class: "btn btn-sm", type: "button" }, "Replace");
      const removeBtn = h("button", { class: "btn btn-ghost btn-sm btn-danger", type: "button" }, "Remove");
      replaceBtn.addEventListener("click", () => draw(account, { replacing: true }));
      removeBtn.addEventListener("click", () => {
        if (!confirm("Remove the saved OpenRouter key?\n\nComputer Use stops working until you add one again.")) return;
        request("/api/account/openrouter", { method: "DELETE" }, [replaceBtn, removeBtn]);
      });
      section.append(
        h(
          "div",
          { class: "field" },
          h("div", { class: "field-label" }, "OpenRouter API key"),
          h(
            "div",
            { class: "key-row" },
            h("code", { class: "key-mask" }, `sk-or-…${key.last4}`),
            h("span", { class: "muted" }, `Saved ${new Date(key.savedAt).toLocaleDateString()}`),
            h("span", { class: "spacer" }),
            replaceBtn,
            removeBtn,
          ),
        ),
      );
      if (!key.limited) {
        section.append(
          h(
            "p",
            { class: "note note-warn" },
            "This key has no credit limit, so a task that runs away can spend your whole OpenRouter balance. ",
            h("a", { href: "https://openrouter.ai/settings/keys", target: "_blank", rel: "noopener noreferrer" }, "Set a limit on OpenRouter"),
            ".",
          ),
        );
      }
    } else {
      const input = h("input", {
        class: "input",
        id: "openrouter-key",
        type: "password",
        autocomplete: "off",
        spellcheck: false,
        placeholder: "sk-or-…",
        required: true,
      });
      const saveBtn = h("button", { class: "btn btn-primary", type: "submit" }, "Save key");
      const cancelBtn = key ? h("button", { class: "btn btn-ghost", type: "button" }, "Cancel") : null;
      cancelBtn?.addEventListener("click", () => draw(account));
      const form = h(
        "form",
        { class: "field" },
        h("label", { class: "field-label", for: "openrouter-key" }, key ? "New OpenRouter API key" : "OpenRouter API key"),
        h("div", { class: "key-row" }, input, saveBtn, cancelBtn),
        h(
          "p",
          { class: "hint" },
          "Create one at ",
          h("a", { href: "https://openrouter.ai/settings/keys", target: "_blank", rel: "noopener noreferrer" }, "openrouter.ai/settings/keys"),
          " and give it a credit limit. doremote stores it encrypted and decrypts it only to make requests for you.",
        ),
      );
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const value = input.value.trim();
        if (!value) return;
        request("/api/account/openrouter", { method: "PUT", body: { key: value } }, [input, saveBtn]);
      });
      section.append(form);
      if (replacing) queueMicrotask(() => input.focus());
    }

    const modelSelect = h(
      "select",
      { class: "input", id: "agent-model" },
      account.models.map((m) => h("option", { value: m.id }, m.label)),
    );
    modelSelect.value = account.model;
    modelSelect.addEventListener("change", () => request("/api/account", { method: "PATCH", body: { model: modelSelect.value } }, [modelSelect]));
    section.append(
      h(
        "div",
        { class: "field" },
        h("label", { class: "field-label", for: "agent-model" }, "Model"),
        modelSelect,
        h("p", { class: "hint" }, "You can also switch models from the chat panel to compare them on the same task."),
      ),
    );

    body.replaceChildren(profile, section);
  }

  api("/api/account")
    .then((account) => {
      if (!disposed) draw(account);
    })
    .catch((err) => {
      if (err instanceof AuthError) return showSignedOut();
      if (disposed) return;
      body.replaceChildren();
      showError(`Couldn't load your account: ${err.message}`);
    });
}
