// The Computer Use drawer: a chat with the agent that operates the connected machine. The agent
// itself runs in the relay; this module only renders its conversation and sends requests.

import { h, icon } from "./dom.js";
import { renderMarkdown } from "./markdown.js";

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One line describing a tool call, e.g. "Click 388, 941". */
function describeCall(call) {
  let a;
  try {
    a = JSON.parse(call.args || "{}");
  } catch {
    return "Unreadable action";
  }
  const at = `${a.x}, ${a.y}`;
  switch (a.action) {
    case "open_url":
      return `Open ${clip(String(a.url ?? ""), 80)}`;
    case "click":
      return `Click ${at}`;
    case "double_click":
      return `Double-click ${at}`;
    case "right_click":
      return `Right-click ${at}`;
    case "move":
      return `Move to ${at}`;
    case "drag":
      return `Drag ${at} to ${a.to_x}, ${a.to_y}`;
    case "scroll":
      return `Scroll ${a.direction ?? "down"} ${a.amount ?? 3}`;
    case "type":
      return `Type “${clip(String(a.text ?? "").replace(/\n/g, "⏎"), 80)}”`;
    case "key":
      return `Press ${a.keys ?? a.key ?? "(no key given)"}`;
    case "wait":
      return `Wait ${((a.ms ?? 1000) / 1000).toFixed(1)} s`;
    default:
      return String(a.action ?? "Unknown action");
  }
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}

function money(cost) {
  if (!cost) return "";
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/**
 * @param send        sends one message object over the session socket
 * @param onRunning   told whenever the agent starts or stops acting on the machine
 * @param onClose     the drawer's own close button was used
 */
export function createAgentDrawer({ send, onRunning, onClose }) {
  let state = null; // last agent.state
  let running = false;
  let live = false;

  const modelSelect = h("select", { class: "input input-sm", "aria-label": "Model" });
  const resetBtn = h("button", { class: "btn btn-ghost btn-sm", type: "button", title: "Start a new conversation" }, "New chat");
  const closeBtn = h("button", { class: "btn btn-ghost btn-icon", type: "button", "aria-label": "Close Computer Use" }, icon("close"));

  const notice = h("div", { class: "drawer-notice", hidden: true });
  const log = h("div", { class: "drawer-log", role: "log", "aria-label": "Conversation" });

  const statusText = h("span", { class: "drawer-status-text" });
  const stopBtn = h("button", { class: "btn btn-sm", type: "button" }, icon("stop", 14), "Stop");
  const status = h("div", { class: "drawer-status", hidden: true }, h("span", { class: "spinner spinner-sm" }), statusText, stopBtn);

  const input = h("textarea", {
    class: "input drawer-input",
    rows: "2",
    maxlength: "4000",
    placeholder: "What should be done on this computer?",
    "aria-label": "Message",
  });
  const sendBtn = h("button", { class: "btn btn-primary", type: "submit", "aria-label": "Send" }, icon("send"));
  const form = h("form", { class: "drawer-form" }, input, sendBtn);

  const el = h(
    "aside",
    { class: "drawer", "aria-label": "Computer Use" },
    h("div", { class: "drawer-head" }, h("h2", {}, "Computer Use"), h("span", { class: "spacer" }), modelSelect, resetBtn, closeBtn),
    notice,
    log,
    status,
    form,
  );

  // The log follows new entries while the reader is at its end, including when the status row
  // appearing or the drawer resizing changes its height.
  let pinned = true;

  function scrollToEnd() {
    log.scrollTop = log.scrollHeight;
    pinned = true;
  }

  log.addEventListener("scroll", () => (pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40));
  new ResizeObserver(() => {
    if (pinned) scrollToEnd();
  }).observe(log);

  function renderEntry(entry) {
    switch (entry.k) {
      case "user":
        return h("div", { class: "msg msg-user" }, entry.text);
      case "assistant": {
        if (entry.calls.length === 0) {
          const body = h("div", { class: "msg msg-answer markdown" });
          body.append(renderMarkdown(entry.text || "(no answer)"));
          return body;
        }
        return h(
          "div",
          { class: "msg msg-steps" },
          entry.text ? h("p", { class: "step-note" }, entry.text) : null,
          h(
            "ol",
            { class: "steps" },
            entry.calls.map((call, index) =>
              h(
                "li",
                { class: "step" },
                h("span", { class: "step-text" }, describeCall(call)),
                // The model's thinking time belongs to the turn, so it shows once, on its first action.
                index === 0 ? h("span", { class: "step-time" }, seconds(entry.ms)) : null,
              ),
            ),
          ),
        );
      }
      case "meta": {
        const model = state?.models?.find((m) => m.id === entry.model)?.label ?? entry.model;
        return h(
          "div",
          { class: "msg msg-meta" },
          entry.note ? h("p", { class: "meta-note" }, entry.note) : null,
          h(
            "dl",
            { class: "meta-facts" },
            h("div", {}, h("dt", {}, "Steps"), h("dd", {}, String(entry.steps))),
            h("div", {}, h("dt", {}, "Time"), h("dd", {}, seconds(entry.ms))),
            entry.cost ? h("div", {}, h("dt", {}, "Cost"), h("dd", {}, money(entry.cost))) : null,
            h("div", {}, h("dt", {}, "Model"), h("dd", {}, model)),
          ),
        );
      }
      case "error":
        return h("div", { class: "msg msg-error", role: "alert" }, entry.text);
      default:
        return null;
    }
  }

  function append(entry) {
    const node = renderEntry(entry);
    if (!node) return;
    const follow = pinned || entry.k === "user";
    log.append(node);
    if (!follow) return;
    // An answer longer than the log is read from its first line, not its last.
    if (node.classList.contains("msg-answer") && node.offsetHeight > log.clientHeight) {
      log.scrollTop = node.offsetTop - log.offsetTop - 12;
      pinned = false;
    } else {
      scrollToEnd();
    }
  }

  function setRunning(value, text = "") {
    running = value;
    status.hidden = !value;
    statusText.textContent = text;
    sync();
    onRunning(value);
  }

  /** Enables the controls that make sense in the current state and explains what is missing. */
  function sync() {
    let message = null;
    if (!live) message = "Computer Use is available once the session is live.";
    else if (!state) message = "Loading…";
    else if (!state.available) message = "Computer Use isn't set up on this server.";
    else if (!state.configured) {
      message = h("span", {}, "Computer Use runs on your OpenRouter account. ", h("a", { href: "#/account" }, "Add a key on the Account page"), ".");
    } else if (!state.supported) {
      message = "The doremote app on this computer is too old for Computer Use. It updates itself within the hour.";
    }
    notice.hidden = message === null;
    notice.replaceChildren(message ?? "");
    const usable = message === null;
    input.disabled = !usable;
    sendBtn.disabled = !usable || running;
    modelSelect.disabled = !usable || running;
    resetBtn.disabled = !usable || log.childElementCount === 0;
  }

  function applyState(next) {
    state = next;
    modelSelect.replaceChildren(...next.models.map((m) => h("option", { value: m.id }, m.label)));
    modelSelect.value = next.model;
    log.replaceChildren();
    for (const entry of next.entries) append(entry);
    scrollToEnd();
    setRunning(Boolean(next.running), next.running ? "Working" : "");
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || running || input.disabled) return;
    send({ t: "agent.prompt", text });
    input.value = "";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  stopBtn.addEventListener("click", () => send({ t: "agent.stop" }));
  resetBtn.addEventListener("click", () => send({ t: "agent.reset" }));
  modelSelect.addEventListener("change", () => send({ t: "agent.model", model: modelSelect.value }));
  closeBtn.addEventListener("click", onClose);

  sync();

  return {
    el,
    /** Handles one `agent.*` message from the relay. */
    handle(msg) {
      switch (msg.t) {
        case "agent.state":
          applyState(msg);
          break;
        case "agent.entry":
          append(msg.entry);
          sync();
          break;
        case "agent.status":
          setRunning(Boolean(msg.running), msg.text ?? "");
          break;
      }
    },
    /** The session went live (true) or away (false). */
    setLive(value) {
      live = value;
      if (value) send({ t: "agent.hello" });
      else {
        state = null;
        setRunning(false);
      }
      sync();
    },
    focus() {
      if (!input.disabled) input.focus();
    },
  };
}
