// Renders the subset of Markdown a chat answer uses into DOM nodes: headings, paragraphs, lists,
// tables, fenced code, and inline bold/italic/code/links. Builds nodes directly, never HTML text,
// so model output cannot inject markup.

import { h } from "./dom.js";

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))|(https?:\/\/[^\s<>)\]]+)/g;

function link(href, text) {
  return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
}

function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const token = m[0];
    if (m[1]) out.push(h("code", {}, token.slice(1, -1)));
    else if (m[2]) out.push(h("strong", {}, inline(token.slice(2, -2))));
    else if (m[3]) out.push(h("em", {}, inline(token.slice(1, -1))));
    else if (m[4]) out.push(link(m[5], inline(token.slice(1, token.indexOf("]")))));
    else out.push(link(token.replace(/[.,;:!?]+$/, ""), token));
    last = m.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function tableCells(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
}

const LIST_ITEM = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export function renderMarkdown(source) {
  const root = document.createDocumentFragment();
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++;
      root.append(h("pre", {}, h("code", {}, code.join("\n"))));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      // Answers sit under the drawer's own heading, so theirs start one level down.
      root.append(h(`h${Math.min(6, heading[1].length + 2)}`, {}, inline(heading[2].replace(/\s+#+\s*$/, ""))));
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const head = tableCells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(tableCells(lines[i++]));
      root.append(
        h(
          "div",
          { class: "md-table" },
          h(
            "table",
            {},
            h("thead", {}, h("tr", {}, head.map((cell) => h("th", {}, inline(cell))))),
            h("tbody", {}, rows.map((row) => h("tr", {}, head.map((_, c) => h("td", {}, inline(row[c] ?? "")))))),
          ),
        ),
      );
      continue;
    }
    const first = LIST_ITEM.exec(line);
    if (first) {
      const list = h(first[1] ? "ol" : "ul", {});
      while (i < lines.length) {
        const item = LIST_ITEM.exec(lines[i]);
        if (item) {
          list.append(h("li", {}, inline(item[2])));
        } else if (lines[i].trim() && /^\s+/.test(lines[i]) && list.lastChild) {
          // An indented line continues the item above it.
          list.lastChild.append(" ", ...inline(lines[i].trim()));
        } else {
          break;
        }
        i++;
      }
      root.append(list);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      root.append(h("hr", {}));
      i++;
      continue;
    }
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,6}\s/.test(lines[i]) &&
      !LIST_ITEM.test(lines[i])
    ) {
      para.push(lines[i++].replace(/^\s*>\s?/, "").trim());
    }
    const p = h("p", {});
    para.forEach((text, index) => {
      if (index > 0) p.append(h("br", {}));
      p.append(...inline(text));
    });
    root.append(p);
  }
  return root;
}
