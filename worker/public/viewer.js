// The remote session view: decodes the H.264 stream onto a canvas and sends mouse, touch,
// keyboard and clipboard to the machine.

import { createAgentDrawer } from "./agent.js";
import { AuthError, api, capitalize, h, icon, prefs, setStatusBadge, statusBadge } from "./dom.js";
import { createKeyMapper, localKeyboard, mappingFor } from "./keymap.js";

const SVG_NS = "http://www.w3.org/2000/svg";
/** Clipboard texts above this are not synced (the connector's limit is 256 KiB of UTF-8). */
const MAX_CLIP_CHARS = 80_000;

// Touch gestures.
const TAP_MS = 300; // a touch shorter than this that did not travel is a tap
const TAP_TRAVEL = 8; // CSS px a touch may wander and still be a tap
const LONG_PRESS_MS = 550;
const DOUBLE_TAP_MS = 300; // touching again this soon after a tap starts a drag (trackpad mode)
const TRACKPAD_GAIN = 1.2;
const TOUCH_SCROLL_GAIN = 2.5; // wheel pixels per CSS px of two-finger travel

function closeMessage(code, reason) {
  switch (code) {
    case 4401:
      return "Not authorized. Sign in again or re-pair the machine.";
    case 4404:
      return reason ? `${capitalize(reason)}.` : "The machine is offline.";
    case 4409:
      return "This session was opened in another window.";
    case 1000:
      return reason ? `${capitalize(reason)}.` : "Session ended.";
    case 1006:
      return "Connection lost.";
    default:
      return reason ? `${capitalize(reason)} (code ${code}).` : `Disconnected (code ${code}).`;
  }
}

/**
 * WebCodecs codec string ("avc1.PPCCLL") from the SPS in an Annex B access unit, or "" if the
 * access unit carries no SPS.
 */
function h264Codec(au) {
  const hex = (b) => b.toString(16).padStart(2, "0");
  for (let i = 0; i + 6 < au.length; i++) {
    // NAL units follow a 00 00 01 start code (a 4-byte 00 00 00 01 ends with the same 3 bytes).
    if (au[i] !== 0 || au[i + 1] !== 0 || au[i + 2] !== 1) continue;
    if ((au[i + 3] & 0x1f) === 7) return `avc1.${hex(au[i + 4])}${hex(au[i + 5])}${hex(au[i + 6])}`;
    i += 2;
  }
  return "";
}

function pointerArrow() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 20");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("touch-cursor");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M1 1v15l4-3.6 2.7 6.1 2.3-1-2.7-6H13z");
  path.setAttribute("fill", "#fff");
  path.setAttribute("stroke", "#000");
  path.setAttribute("stroke-width", "1.2");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

/** A toolbar button whose label collapses to its icon on narrow screens. */
function toolButton(iconName, label, extra = {}) {
  return h(
    "button",
    { class: "btn btn-ghost btn-sm tool", type: "button", title: label, ...extra },
    icon(iconName),
    h("span", { class: "tool-label" }, label),
  );
}

/**
 * Renders the session for `machineId` into `mount` and returns a function that tears it down.
 *
 * @param isSignedIn      whether the portal still believes the session cookie is valid
 * @param onAuthExpired   the relay rejected the cookie
 * @param reroute         re-run the router (used to get back to sign-in)
 */
export function renderViewer(machineId, { mount, isSignedIn, onAuthExpired, reroute }) {
  const controller = new AbortController();
  const { signal } = controller;
  const localKb = localKeyboard();

  const statusEl = statusBadge("pending", "Connecting");
  const fpsEl = h("span", { class: "stat" });
  const rateEl = h("span", { class: "stat" });
  const resEl = h("span", { class: "stat" });
  const titleEl = h("span", { class: "viewer-title" }, "Remote machine");
  const backBtn = h("a", { class: "btn btn-ghost btn-sm tool", href: "#/", title: "Machines" }, icon("back"), h("span", { class: "tool-label" }, "Machines"));
  const mapBtn = toolButton("keyboard", "Shortcuts", { hidden: true, "aria-pressed": "false" });
  const touchBtn = toolButton("trackpad", "Trackpad", { hidden: true });
  const agentBusy = h("span", { class: "spinner spinner-sm", hidden: true });
  const agentBtn = toolButton("chat", "Computer Use", { "aria-pressed": "false" });
  agentBtn.append(agentBusy);
  const fullscreenBtn = toolButton("fullscreen", "Fullscreen");
  const disconnectBtn = h(
    "button",
    { class: "btn btn-sm btn-danger-outline tool", type: "button", title: "Disconnect" },
    icon("power"),
    h("span", { class: "tool-label" }, "Disconnect"),
  );

  const canvas = h("canvas", { class: "screen", tabindex: "0", width: 0, height: 0, "aria-label": "Remote screen" });
  const ctx = canvas.getContext("2d", { alpha: false });
  const cursorEl = pointerArrow();
  cursorEl.style.display = "none";

  const overlayTitle = h("div", { class: "overlay-title" }, "Connecting");
  const overlayDetail = h("div", { class: "overlay-detail muted" });
  const reconnectBtn = h("button", { class: "btn btn-primary", type: "button", hidden: true }, "Reconnect");
  const overlayBack = h("a", { class: "btn", href: "#/", hidden: true }, "Back to machines");
  const overlaySpinner = h("div", { class: "spinner" });
  const overlay = h(
    "div",
    { class: "overlay" },
    h("div", { class: "overlay-card" }, overlaySpinner, overlayTitle, overlayDetail, h("div", { class: "overlay-actions" }, reconnectBtn, overlayBack)),
  );

  let ws = null;
  let live = false;
  let lastError = "";
  let frames = 0;
  let bytes = 0;
  let remoteOS = "";
  let caps = [];
  let agentRunning = false;

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  const drawer = createAgentDrawer({
    send,
    onRunning(value) {
      agentRunning = value;
      agentBusy.hidden = !value;
    },
    onClose: () => setDrawer(false),
  });
  drawer.el.hidden = true;

  const stage = h("div", { class: "stage" }, canvas, cursorEl, overlay);
  const root = h(
    "div",
    { class: "viewer" },
    h(
      "div",
      { class: "toolbar" },
      backBtn,
      titleEl,
      statusEl,
      h("span", { class: "spacer" }),
      resEl,
      fpsEl,
      rateEl,
      mapBtn,
      touchBtn,
      agentBtn,
      fullscreenBtn,
      disconnectBtn,
    ),
    h("div", { class: "viewer-body" }, stage, drawer.el),
  );
  mount.replaceChildren(root);
  const video = createVideoSink();

  // The machine's name and OS (best effort; the connector's `ready` also reports the OS).
  api("/api/machines")
    .then((machines) => {
      const m = machines.find((x) => x.id === machineId);
      if (!m) return;
      titleEl.textContent = m.name || "Unnamed machine";
      document.title = `${m.name || "Remote machine"} | doremote`;
      if (!remoteOS) {
        remoteOS = m.os;
        applyMapping();
      }
    })
    .catch((err) => {
      if (err instanceof AuthError) onAuthExpired();
    });

  function setStatus(kind, text) {
    setStatusBadge(statusEl, kind, text);
  }

  function showOverlay(title, detail, { spinner = false, actions = false } = {}) {
    overlay.hidden = false;
    overlayTitle.textContent = title;
    overlayDetail.textContent = detail ?? "";
    overlaySpinner.hidden = !spinner;
    reconnectBtn.hidden = !actions;
    overlayBack.hidden = !actions;
  }

  function fail(title, message) {
    lastError = message;
    setStatus("error", "Error");
    showOverlay(title, message, { actions: true });
  }

  // ---- connection --------------------------------------------------------

  function connect() {
    live = false;
    lastError = "";
    caps = [];
    video.reset();
    resetInput();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${location.host}/api/machines/${encodeURIComponent(machineId)}/view`);
    socket.binaryType = "arraybuffer";
    ws = socket;
    setStatus("pending", "Connecting");
    showOverlay("Connecting", "", { spinner: true });

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      setStatus("pending", "Waiting for machine");
      showOverlay("Waiting for machine", "", { spinner: true });
    });
    socket.addEventListener("message", (ev) => {
      if (ws !== socket) return;
      if (typeof ev.data === "string") handleText(ev.data);
      else handleFrame(ev.data);
    });
    socket.addEventListener("close", (ev) => {
      if (ws !== socket) return;
      ws = null;
      live = false;
      video.reset();
      resetInput();
      drawer.setLive(false);
      const message = lastError || closeMessage(ev.code, ev.reason);
      setStatus(lastError || ev.code !== 1000 ? "error" : "offline", lastError ? "Error" : "Disconnected");
      showOverlay(lastError ? "Session failed" : "Disconnected", message, { actions: true });
      // The session cookie may have expired: re-check on the next action.
      if (ev.code === 4401) onAuthExpired();
    });
  }

  function handleText(data) {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    switch (msg.t) {
      case "status": {
        const text = msg.message === "starting" ? "Starting session" : capitalize(String(msg.message ?? ""));
        setStatus("pending", text);
        if (!live) showOverlay(text, "", { spinner: true });
        break;
      }
      case "ready": {
        if (msg.codec !== "h264") {
          // Connectors before the H.264 stream send JPEG tiles this viewer can't draw.
          fail(
            "Update needed",
            "The doremote app on this computer is out of date. It checks for updates hourly; choose Check for updates in its menu to update now.",
          );
          ws?.close(1000, "connector out of date");
          break;
        }
        caps = Array.isArray(msg.caps) ? msg.caps : [];
        if (typeof msg.os === "string" && msg.os !== remoteOS) {
          remoteOS = msg.os;
          applyMapping();
        }
        const w = Number(msg.width);
        const hgt = Number(msg.height);
        if (w > 0 && hgt > 0) setCanvasSize(w, hgt);
        setStatus("pending", "Waiting for first frame");
        if (!live) showOverlay("Waiting for first frame", "", { spinner: true });
        break;
      }
      case "error":
        fail("Session failed", String(msg.message ?? "Unknown error"));
        break;
      case "clip":
        if (typeof msg.text === "string") receiveClipboard(msg.text);
        break;
      default:
        if (typeof msg.t === "string" && msg.t.startsWith("agent.")) drawer.handle(msg);
    }
  }

  function setCanvasSize(w, hgt) {
    if (canvas.width === w && canvas.height === hgt) return;
    canvas.width = w;
    canvas.height = hgt;
    resEl.textContent = `${w} × ${hgt}`;
    cursor.x = Math.min(cursor.x, w - 1);
    cursor.y = Math.min(cursor.y, hgt - 1);
    placeCursor();
  }

  function goLive() {
    live = true;
    overlay.hidden = true;
    setStatus("live", "Live");
    canvas.focus({ preventScroll: true });
    drawer.setLive(true);
    syncLocalClipboard();
  }

  /**
   * Decodes the H.264 stream with WebCodecs and draws each picture as soon as it is decoded.
   * Frame message (little-endian): u8 kind (1 = H.264), u8 flags (bit 0 keyframe), u16 width,
   * u16 height, then one Annex B access unit. Every frame is acknowledged exactly once, in
   * order, when it was drawn or dropped: the connector only sends a few frames ahead of acks
   * and paces its bitrate by how quickly they come back.
   */
  function createVideoSink() {
    let decoder = null;
    let codec = "";
    let width = 0;
    let height = 0;
    let needKey = true;
    let pending = 0; // chunks handed to the decoder whose picture hasn't come out yet
    let timestamp = 0;
    let stallTimer = 0;

    function ack(n = 1) {
      for (let i = 0; i < n; i++) if (ws && ws.readyState === WebSocket.OPEN) ws.send('{"t":"ack"}');
    }

    function drop() {
      clearTimeout(stallTimer);
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = null;
      codec = "";
      ack(pending);
      pending = 0;
    }

    /** Throws the decoder away and asks the connector for a fresh keyframe. */
    function recover(reason) {
      console.warn("video decoder reset:", reason);
      drop();
      needKey = true;
      send({ t: "keyframe" });
    }

    function draw(frame) {
      pending = Math.max(0, pending - 1);
      clearTimeout(stallTimer);
      if (pending > 0) stallTimer = setTimeout(() => recover("decoder stalled"), 2000);
      try {
        setCanvasSize(frame.displayWidth, frame.displayHeight);
        ctx.drawImage(frame, 0, 0);
      } finally {
        frame.close();
      }
      frames++;
      ack();
      if (!live && ws) goLive();
    }

    function decoderError(err) {
      if (err.name === "NotSupportedError") unsupported(`${codec}: ${err.message}`);
      else recover(err.message);
    }

    /** The browser can't decode this stream at all: retrying would only loop. */
    function unsupported(detail) {
      drop();
      fail("Session failed", `This browser can't decode the stream (H.264 ${detail}).`);
      ws?.close(1000, "unsupported codec");
    }

    function push(buf) {
      const view = new DataView(buf);
      if (buf.byteLength < 6 || view.getUint8(0) !== 1) {
        ack();
        return;
      }
      const key = (view.getUint8(1) & 1) !== 0;
      const w = view.getUint16(2, true);
      const hgt = view.getUint16(4, true);
      const data = new Uint8Array(buf, 6);
      if (needKey && !key) {
        ack(); // undecodable without the keyframe that was lost; one is on its way
        return;
      }
      if (key) {
        const next = h264Codec(data);
        if (next && (!decoder || next !== codec || w !== width || hgt !== height)) {
          try {
            decoder ??= new VideoDecoder({ output: draw, error: decoderError });
            decoder.configure({ codec: next, codedWidth: w, codedHeight: hgt, optimizeForLatency: true });
          } catch (err) {
            ack();
            unsupported(`${next}: ${err.message}`);
            return;
          }
          codec = next;
          width = w;
          height = hgt;
        }
        if (!decoder) {
          ack();
          recover("keyframe without SPS");
          return;
        }
        needKey = false;
      }
      if (!decoder) {
        ack();
        return;
      }
      try {
        decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data }));
      } catch (err) {
        ack();
        recover(err.message);
        return;
      }
      timestamp += 16_667;
      pending++;
      if (pending === 1) {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => recover("decoder stalled"), 2000);
      }
    }

    return {
      push,
      /** Forgets all state, without acks: the socket the frames came from is gone or new. */
      reset() {
        pending = 0;
        drop();
        needKey = true;
        timestamp = 0;
      },
    };
  }

  function handleFrame(buf) {
    bytes += buf.byteLength;
    if (typeof VideoDecoder === "undefined") {
      if (!lastError) {
        fail(
          "Unsupported browser",
          "This browser can't decode the stream: it needs WebCodecs (Chrome/Edge 94+, Safari 16.4+, Firefox 130+).",
        );
      }
      return;
    }
    video.push(buf);
  }

  const statsTimer = setInterval(() => {
    fpsEl.textContent = live ? `${frames} fps` : "";
    rateEl.textContent = live ? `${((bytes * 8) / 1e6).toFixed(1)} Mbps` : "";
    frames = 0;
    bytes = 0;
  }, 1000);

  // ---- pointer geometry --------------------------------------------------

  /** Where the display is drawn inside the canvas element (object-fit: contain letterboxing). */
  function layout() {
    const w = canvas.width;
    const hgt = canvas.height;
    const rect = canvas.getBoundingClientRect();
    if (!w || !hgt || !rect.width || !rect.height) return null;
    const scale = Math.min(rect.width / w, rect.height / hgt);
    return { scale, left: rect.left + (rect.width - w * scale) / 2, top: rect.top + (rect.height - hgt * scale) / 2, w, hgt };
  }

  /** Maps client coordinates to display pixels. */
  function toDisplay(clientX, clientY) {
    const l = layout();
    if (!l) return null;
    const rx = Math.floor((clientX - l.left) / l.scale);
    const ry = Math.floor((clientY - l.top) / l.scale);
    return {
      x: Math.min(l.w - 1, Math.max(0, rx)),
      y: Math.min(l.hgt - 1, Math.max(0, ry)),
      inside: rx >= 0 && ry >= 0 && rx < l.w && ry < l.hgt,
    };
  }

  let pendingMove = null;
  let lastMove = null;
  let wheelDx = 0;
  let wheelDy = 0;
  let rafId = 0;
  const pressed = new Set(); // mouse buttons held

  function schedule() {
    if (!rafId) rafId = requestAnimationFrame(flush);
  }

  function flushMove() {
    if (!pendingMove) return;
    const p = pendingMove;
    pendingMove = null;
    if (lastMove && lastMove.x === p.x && lastMove.y === p.y) return;
    lastMove = p;
    send({ t: "move", x: p.x, y: p.y });
  }

  function flush() {
    rafId = 0;
    if (!live) {
      pendingMove = null;
      wheelDx = wheelDy = 0;
      return;
    }
    // While the agent drives the pointer, hovering over the screen must not pull it away.
    if (agentRunning && pressed.size === 0 && !touch.holding()) pendingMove = null;
    flushMove();
    if (wheelDx || wheelDy) {
      send({ t: "wheel", dx: Math.round(wheelDx * 100) / 100, dy: Math.round(wheelDy * 100) / 100 });
      wheelDx = wheelDy = 0;
    }
  }

  function button(b, down, p) {
    pendingMove = { x: p.x, y: p.y };
    flushMove();
    // A modifier the shortcut mapper is holding back has to be down for a modified click.
    if (down) for (const [code, isDown] of mapper.flush()) send({ t: "key", code, down: isDown });
    send({ t: "button", b, down, x: p.x, y: p.y });
  }

  function click(b, p) {
    button(b, true, p);
    button(b, false, p);
  }

  // ---- mouse and pen -----------------------------------------------------

  canvas.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "touch") return touch.move(e);
      const p = toDisplay(e.clientX, e.clientY);
      if (!p || (!p.inside && pressed.size === 0)) return;
      pendingMove = { x: p.x, y: p.y };
      schedule();
    },
    { signal },
  );

  canvas.addEventListener(
    "pointerdown",
    (e) => {
      e.preventDefault();
      canvas.focus({ preventScroll: true });
      flushLocalClipboard();
      if (!live) return;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // Pointer already released.
      }
      if (e.pointerType === "touch") return touch.down(e);
      if (e.button < 0 || e.button > 2) return;
      const p = toDisplay(e.clientX, e.clientY);
      if (!p || !p.inside) return;
      pressed.add(e.button);
      button(e.button, true, p);
    },
    { signal },
  );

  canvas.addEventListener(
    "pointerup",
    (e) => {
      if (e.pointerType === "touch") return touch.up(e);
      if (!pressed.has(e.button)) return;
      e.preventDefault();
      pressed.delete(e.button);
      button(e.button, false, toDisplay(e.clientX, e.clientY) ?? lastMove ?? { x: 0, y: 0 });
    },
    { signal },
  );

  canvas.addEventListener(
    "pointercancel",
    (e) => {
      if (e.pointerType === "touch") return touch.cancel(e);
      const p = lastMove ?? { x: 0, y: 0 };
      for (const b of pressed) send({ t: "button", b, down: false, x: p.x, y: p.y });
      pressed.clear();
    },
    { signal },
  );

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (!live) return;
      const p = toDisplay(e.clientX, e.clientY);
      if (p && p.inside) pendingMove = { x: p.x, y: p.y };
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight || 800 : 1;
      wheelDx += e.deltaX * unit;
      wheelDy += e.deltaY * unit;
      schedule();
    },
    { passive: false, signal },
  );

  // Suppress browser defaults (context menu, middle-click autoscroll, drag/select).
  stage.addEventListener("contextmenu", (e) => e.preventDefault(), { signal });
  canvas.addEventListener("mousedown", (e) => e.preventDefault(), { signal });
  canvas.addEventListener("auxclick", (e) => e.preventDefault(), { signal });
  canvas.addEventListener("dragstart", (e) => e.preventDefault(), { signal });

  // ---- touch -------------------------------------------------------------
  //
  // Two modes, switched from the toolbar:
  //   trackpad  the screen is a laptop trackpad: sliding a finger moves the pointer, a tap
  //             clicks where the pointer is, tapping and touching again right away drags.
  //   direct    the pointer goes where the finger is: a tap clicks there, sliding drags.
  // In both, two fingers scroll, a two-finger tap or a long press right-clicks.

  /** The trackpad pointer, in display pixels. */
  const cursor = { x: 0, y: 0, placed: false };
  let touchMode = prefs.get("touchMode", "trackpad") === "direct" ? "direct" : "trackpad";

  function placeCursor() {
    const l = layout();
    if (!l || touchMode !== "trackpad" || !cursor.placed) {
      cursorEl.style.display = "none";
      return;
    }
    const box = stage.getBoundingClientRect();
    cursorEl.style.display = "";
    cursorEl.style.left = `${l.left - box.left + cursor.x * l.scale}px`;
    cursorEl.style.top = `${l.top - box.top + cursor.y * l.scale}px`;
  }

  const touch = (() => {
    const points = new Map(); // pointerId → last client position
    let g = null; // the gesture in progress, from first finger down to last finger up
    let lastTapAt = 0;

    function endLongPress() {
      clearTimeout(g?.longPress);
    }

    /** Where the pointer is for this gesture. */
    function target() {
      return touchMode === "trackpad" ? { x: Math.round(cursor.x), y: Math.round(cursor.y) } : g.at;
    }

    function startDrag() {
      g.dragging = true;
      button(0, true, target());
    }

    return {
      /** True while a touch holds the left button down. */
      holding: () => Boolean(g?.dragging),

      down(e) {
        touchBtn.hidden = false;
        points.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (points.size > 1) {
          // A second finger turns the gesture into a scroll (or a two-finger tap).
          if (!g) return;
          g.fingers = Math.max(g.fingers, points.size);
          endLongPress();
          if (g.dragging) {
            g.dragging = false;
            button(0, false, target());
            g.done = true;
          }
          return;
        }
        const now = performance.now();
        const p = toDisplay(e.clientX, e.clientY);
        if (!p) return;
        if (touchMode === "trackpad" && !cursor.placed) {
          cursor.x = p.x;
          cursor.y = p.y;
          cursor.placed = true;
          placeCursor();
        }
        g = { t0: now, travel: 0, fingers: 1, dragging: false, done: false, at: p, longPress: 0 };
        if (touchMode === "direct") {
          pendingMove = { x: p.x, y: p.y };
          schedule();
        } else if (now - lastTapAt < DOUBLE_TAP_MS) {
          startDrag(); // tap, then touch again: hold the button for as long as this touch lasts
        }
        if (!g.dragging) {
          g.longPress = setTimeout(() => {
            if (!g || g.done || g.dragging || g.travel > TAP_TRAVEL || points.size !== 1) return;
            g.done = true;
            click(2, target());
          }, LONG_PRESS_MS);
        }
      },

      move(e) {
        const prev = points.get(e.pointerId);
        if (!prev || !g) return;
        const dx = e.clientX - prev.x;
        const dy = e.clientY - prev.y;
        prev.x = e.clientX;
        prev.y = e.clientY;
        g.travel += Math.hypot(dx, dy);
        if (g.travel > TAP_TRAVEL) endLongPress();
        const l = layout();
        if (!l) return;

        if (points.size > 1) {
          // Content follows the fingers, as on a phone: fingers up scrolls down.
          wheelDx -= (dx * TOUCH_SCROLL_GAIN) / points.size;
          wheelDy -= (dy * TOUCH_SCROLL_GAIN) / points.size;
          schedule();
          return;
        }
        if (g.fingers > 1 || (g.done && !g.dragging)) return;

        if (touchMode === "trackpad") {
          cursor.x = Math.min(l.w - 1, Math.max(0, cursor.x + (dx * TRACKPAD_GAIN) / l.scale));
          cursor.y = Math.min(l.hgt - 1, Math.max(0, cursor.y + (dy * TRACKPAD_GAIN) / l.scale));
          placeCursor();
          pendingMove = target();
        } else {
          const p = toDisplay(e.clientX, e.clientY);
          if (!p) return;
          // Sliding drags from where the finger first touched.
          if (!g.dragging && g.travel > TAP_TRAVEL) startDrag();
          g.at = p;
          pendingMove = { x: p.x, y: p.y };
        }
        schedule();
      },

      up(e) {
        if (!points.delete(e.pointerId) || points.size > 0 || !g) return;
        const gesture = g;
        const at = target();
        endLongPress();
        g = null;
        if (gesture.dragging) {
          button(0, false, at);
          return;
        }
        const tapped = !gesture.done && gesture.travel <= TAP_TRAVEL && performance.now() - gesture.t0 < TAP_MS;
        if (!tapped) return;
        if (gesture.fingers > 1) return click(2, at);
        click(0, at);
        lastTapAt = performance.now();
      },

      cancel(e) {
        points.delete(e.pointerId);
        if (points.size > 0 || !g) return;
        endLongPress();
        if (g.dragging) button(0, false, target());
        g = null;
      },

      reset() {
        endLongPress();
        points.clear();
        g = null;
      },
    };
  })();

  function applyTouchMode() {
    const trackpad = touchMode === "trackpad";
    touchBtn.replaceChildren(icon(trackpad ? "trackpad" : "touch"), h("span", { class: "tool-label" }, trackpad ? "Trackpad" : "Direct touch"));
    touchBtn.title = trackpad
      ? "Trackpad: slide to move the pointer, tap to click, tap then slide to drag. Switch to direct touch."
      : "Direct touch: tap to click where you touch, slide to drag. Switch to trackpad.";
    placeCursor();
  }

  touchBtn.addEventListener(
    "click",
    () => {
      touchMode = touchMode === "trackpad" ? "direct" : "trackpad";
      prefs.set("touchMode", touchMode);
      touch.reset();
      applyTouchMode();
    },
    { signal },
  );
  touchBtn.hidden = !matchMedia("(any-pointer: coarse)").matches;
  applyTouchMode();
  new ResizeObserver(placeCursor).observe(stage);

  // ---- keyboard ----------------------------------------------------------

  let mapEnabled = prefs.get("mapShortcuts", "1") === "1";
  let mapper = createKeyMapper(null);

  function applyMapping() {
    const table = mappingFor(localKb, remoteOS);
    mapBtn.hidden = !table;
    if (table) {
      const toMac = remoteOS === "darwin";
      mapBtn.lastChild.textContent = toMac ? "Mac shortcuts" : "Windows shortcuts";
      mapBtn.title = toMac
        ? "Mac shortcuts: Ctrl+C sends ⌘C, Home and End move within the line. Right Ctrl stays Control."
        : "Windows shortcuts: ⌘C sends Ctrl+C, ⌥← jumps a word.";
      mapBtn.setAttribute("aria-pressed", String(mapEnabled));
    }
    // Keys held under the old mapping would never get their matching release.
    releaseAll();
    mapper = createKeyMapper(mapEnabled ? table : null);
  }

  mapBtn.addEventListener(
    "click",
    () => {
      mapEnabled = !mapEnabled;
      prefs.set("mapShortcuts", mapEnabled ? "1" : "0");
      applyMapping();
      canvas.focus({ preventScroll: true });
    },
    { signal },
  );

  function sendKey(code, down) {
    for (const [mapped, isDown] of mapper.map(code, down)) send({ t: "key", code: mapped, down: isDown });
  }

  // Key events held back while the browser delivers a `paste` (see below), in order.
  let pasteQueue = null;
  let pasteTimer = 0;

  function flushPaste() {
    clearTimeout(pasteTimer);
    const queued = pasteQueue;
    pasteQueue = null;
    for (const [code, down] of queued ?? []) sendKey(code, down);
  }

  function isPasteChord(e) {
    if (e.code !== "KeyV" || e.altKey) return false;
    return localKb === "mac" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  }

  /** Keys typed into the toolbar or the drawer belong to the page, not the machine. */
  function forPage(target) {
    return target instanceof Element && target.closest(".toolbar, .drawer") !== null;
  }

  const onKey = (down) => (e) => {
    if (!live || !e.code || forPage(e.target)) return;
    e.stopPropagation();
    if (down) flushLocalClipboard();
    if (down && !e.repeat && !pasteQueue && caps.includes("clip") && isPasteChord(e)) {
      // Not prevented: the browser now fires `paste` with the local clipboard, which has to
      // reach the machine before this keystroke does. The timer covers browsers that don't.
      pasteQueue = [[e.code, true]];
      pasteTimer = setTimeout(flushPaste, 150);
      return;
    }
    e.preventDefault();
    if (pasteQueue) pasteQueue.push([e.code, down]);
    else sendKey(e.code, down);
  };
  window.addEventListener("keydown", onKey(true), { capture: true, signal });
  window.addEventListener("keyup", onKey(false), { capture: true, signal });

  function releaseAll() {
    pressed.clear();
    clearTimeout(pasteTimer);
    pasteQueue = null;
    mapper.reset();
    send({ t: "release" });
  }

  function resetInput() {
    pressed.clear();
    lastMove = null;
    pendingMove = null;
    clearTimeout(pasteTimer);
    pasteQueue = null;
    mapper.reset();
    touch.reset();
  }

  window.addEventListener("blur", releaseAll, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "hidden") releaseAll();
    },
    { signal },
  );

  // ---- clipboard ---------------------------------------------------------
  //
  // Text copied on the machine arrives as `clip` and is written to the local clipboard. Text
  // copied locally is sent when it is about to be pasted (the `paste` event carries it without
  // a permission prompt) and, where the browser already allows reading, when the window regains
  // focus, so the machine's own Paste menu works too.

  let clipKnown = null; // the text both sides hold
  let clipUnwritten = null; // text from the machine the browser refused to write so far

  async function writeLocalClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      if (clipUnwritten === text) clipUnwritten = null;
    } catch {
      // Needs a user gesture or focus; flushLocalClipboard retries on the next one.
      clipUnwritten = text;
    }
  }

  function receiveClipboard(text) {
    clipKnown = text;
    writeLocalClipboard(text);
  }

  function flushLocalClipboard() {
    if (clipUnwritten !== null) writeLocalClipboard(clipUnwritten);
  }

  function sendClipboard(text) {
    if (!live || !caps.includes("clip") || !text || text === clipKnown || text.length > MAX_CLIP_CHARS) return;
    clipKnown = text;
    send({ t: "clip", text });
  }

  async function syncLocalClipboard() {
    if (!navigator.clipboard?.readText || !navigator.permissions?.query) return;
    try {
      const permission = await navigator.permissions.query({ name: "clipboard-read" });
      if (permission.state === "granted" && document.hasFocus()) sendClipboard(await navigator.clipboard.readText());
    } catch {
      // No such permission in this browser: the paste path still works.
    }
  }

  document.addEventListener(
    "paste",
    (e) => {
      if (!live || forPage(e.target)) return;
      e.preventDefault();
      sendClipboard(e.clipboardData?.getData("text/plain") ?? "");
      flushPaste();
    },
    { capture: true, signal },
  );
  window.addEventListener("focus", syncLocalClipboard, { signal });

  // ---- toolbar -----------------------------------------------------------

  function setDrawer(open, focus = true) {
    drawer.el.hidden = !open;
    root.classList.toggle("drawer-open", open);
    agentBtn.setAttribute("aria-pressed", String(open));
    prefs.set("drawer", open ? "1" : "0");
    if (open && focus) drawer.focus();
    else if (!open) canvas.focus({ preventScroll: true });
    placeCursor();
  }

  agentBtn.addEventListener("click", () => setDrawer(drawer.el.hidden), { signal });
  if (prefs.get("drawer", "0") === "1") setDrawer(true, false);

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      await root.requestFullscreen({ navigationUI: "hide" });
      try {
        await navigator.keyboard?.lock?.();
      } catch {
        // Keyboard Lock unsupported or denied; fullscreen still works.
      }
      canvas.focus({ preventScroll: true });
    } catch (err) {
      console.warn("fullscreen failed", err);
    }
  }

  document.addEventListener(
    "fullscreenchange",
    () => {
      const active = document.fullscreenElement === root;
      fullscreenBtn.lastChild.textContent = active ? "Exit fullscreen" : "Fullscreen";
      fullscreenBtn.title = fullscreenBtn.lastChild.textContent;
      if (!active) navigator.keyboard?.unlock?.();
    },
    { signal },
  );

  fullscreenBtn.addEventListener("click", toggleFullscreen, { signal });
  disconnectBtn.addEventListener("click", () => (location.hash = "#/"), { signal });
  reconnectBtn.addEventListener(
    "click",
    () => {
      if (!isSignedIn()) return reroute();
      connect();
    },
    { signal },
  );

  connect();

  return () => {
    controller.abort();
    clearInterval(statsTimer);
    clearTimeout(pasteTimer);
    if (rafId) cancelAnimationFrame(rafId);
    touch.reset();
    video.reset();
    const socket = ws;
    ws = null;
    if (socket && socket.readyState <= WebSocket.OPEN) {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"t":"release"}');
      socket.close(1000, "viewer closed");
    }
    navigator.keyboard?.unlock?.();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    document.title = "doremote";
  };
}
