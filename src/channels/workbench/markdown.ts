type MarkdownRenderer = (source: string) => string;

// One self-contained function so the workbench page can embed
// `.toString()` under CSP `script-src 'self'` with no CDN.
export const renderWorkbenchMarkdown: MarkdownRenderer = function renderWorkbenchMarkdown(source: string) {
  function esc(value: string) {
    return String(value == null ? "" : value)
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  }
  function isWord(ch: string) {
    return ch !== "" && /[A-Za-z0-9]/.test(ch);
  }
  function safeHref(href: string) {
    const trimmed = String(href || "").trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return "";
  }
  function trimUrl(url: string) {
    return url.replace(/[),.;:!?]+$/g, "");
  }
  function findClosing(raw: string, from: number, delim: string) {
    let i = from;
    while (i < raw.length) {
      if (raw.charAt(i) === "\\" && i + 1 < raw.length) {
        i += 2;
        continue;
      }
      if (raw.startsWith(delim, i)) return i;
      i += 1;
    }
    return -1;
  }
  function findClosingTicks(raw: string, from: number, ticks: string) {
    let i = from;
    while (i < raw.length) {
      if (raw.startsWith(ticks, i)) {
        const next = raw.charAt(i + ticks.length);
        if (next !== "`") return i;
      }
      i += 1;
    }
    return -1;
  }
  function renderInline(raw: string): string {
    let out = "";
    let i = 0;
    while (i < raw.length) {
      const ch = raw.charAt(i);
      if (ch === "\\" && i + 1 < raw.length) {
        out += esc(raw.charAt(i + 1));
        i += 2;
        continue;
      }
      if (ch === "`") {
        let ticks = 1;
        while (raw.charAt(i + ticks) === "`") ticks += 1;
        const mark = raw.slice(i, i + ticks);
        const close = findClosingTicks(raw, i + ticks, mark);
        if (close !== -1) {
          out += "<code>" + esc(raw.slice(i + ticks, close)) + "</code>";
          i = close + ticks;
          continue;
        }
      }
      if (raw.startsWith("![", i)) {
        const altEnd = findClosing(raw, i + 2, "]");
        if (altEnd !== -1 && raw.charAt(altEnd + 1) === "(") {
          const urlEnd = findClosing(raw, altEnd + 2, ")");
          if (urlEnd !== -1) {
            const alt = raw.slice(i + 2, altEnd);
            const href = safeHref(raw.slice(altEnd + 2, urlEnd).trim().split(/\s+/)[0] || "");
            const label = esc(alt || href || "image");
            out += href
              ? '<a href="' + esc(href) + '" target="_blank" rel="noreferrer">' + label + "</a>"
              : label;
            i = urlEnd + 1;
            continue;
          }
        }
      }
      if (ch === "[") {
        const labelEnd = findClosing(raw, i + 1, "]");
        if (labelEnd !== -1 && raw.charAt(labelEnd + 1) === "(") {
          const urlEnd = findClosing(raw, labelEnd + 2, ")");
          if (urlEnd !== -1) {
            const href = safeHref(raw.slice(labelEnd + 2, urlEnd).trim().split(/\s+/)[0] || "");
            const inner = renderInline(raw.slice(i + 1, labelEnd));
            out += href
              ? '<a href="' + esc(href) + '" target="_blank" rel="noreferrer">' + inner + "</a>"
              : inner;
            i = urlEnd + 1;
            continue;
          }
        }
      }
      if (ch === "<" && /^https?:\/\//i.test(raw.slice(i + 1))) {
        const close = raw.indexOf(">", i + 1);
        if (close !== -1) {
          const href = safeHref(raw.slice(i + 1, close));
          if (href) {
            out += '<a href="' + esc(href) + '" target="_blank" rel="noreferrer">' + esc(href) + "</a>";
            i = close + 1;
            continue;
          }
        }
      }
      if (raw.startsWith("https://", i) || raw.startsWith("http://", i)) {
        let j = i;
        while (j < raw.length && !/[\s<>"'`]/.test(raw.charAt(j))) j += 1;
        const grabbed = raw.slice(i, j);
        const href = safeHref(trimUrl(grabbed));
        if (href) {
          out += '<a href="' + esc(href) + '" target="_blank" rel="noreferrer">' + esc(href) + "</a>";
          i += href.length;
          continue;
        }
      }
      const delims = ["***", "___", "**", "__", "~~", "*", "_"];
      let matched = false;
      for (let d = 0; d < delims.length; d += 1) {
        const delim = delims[d] || "";
        if (!raw.startsWith(delim, i)) continue;
        if (delim === "_" || delim === "__" || delim === "___") {
          if (isWord(i === 0 ? "" : raw.charAt(i - 1))) continue;
        }
        const close = findClosing(raw, i + delim.length, delim);
        if (close === -1 || close === i + delim.length) continue;
        if (delim === "_" || delim === "__" || delim === "___") {
          if (isWord(raw.charAt(close + delim.length))) continue;
        }
        const inner = renderInline(raw.slice(i + delim.length, close));
        if (delim === "~~") out += "<del>" + inner + "</del>";
        else if (delim.length === 3) out += "<strong><em>" + inner + "</em></strong>";
        else if (delim.length === 2) out += "<strong>" + inner + "</strong>";
        else out += "<em>" + inner + "</em>";
        i = close + delim.length;
        matched = true;
        break;
      }
      if (matched) continue;
      out += esc(ch);
      i += 1;
    }
    return out;
  }
  function isFenceOpen(line: string) {
    return /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  }
  function isFenceClose(line: string, mark: string) {
    return new RegExp("^ {0,3}" + mark + "+\\s*$").test(line);
  }
  function isHeading(line: string) {
    return /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
  }
  function isHr(line: string) {
    return /^ {0,3}((?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
  }
  function isQuote(line: string) {
    return /^ {0,3}>/.test(line);
  }
  function isList(line: string) {
    return /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/.test(line);
  }
  function isTableSep(line: string) {
    return /^ {0,3}\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
  }
  function splitRow(line: string) {
    let text = line.trim();
    if (text.startsWith("|")) text = text.slice(1);
    if (text.endsWith("|")) text = text.slice(0, -1);
    return text.split("|").map(function(cell: string) { return cell.trim(); });
  }
  function alignOf(cell: string) {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  }
  function looksLikeTable(lines: string[], index: number) {
    const line = lines[index] || "";
    const next = lines[index + 1] || "";
    if (line.indexOf("|") === -1) return false;
    return isTableSep(next);
  }
  function isBlockStart(lines: string[], index: number) {
    const line = lines[index] || "";
    if (line.trim() === "") return true;
    if (isFenceOpen(line) || isHeading(line) || isHr(line) || isQuote(line) || isList(line)) return true;
    return looksLikeTable(lines, index);
  }
  function parseTable(lines: string[], start: number) {
    const header = splitRow(lines[start] || "");
    const aligns = splitRow(lines[start + 1] || "").map(alignOf);
    const body = [];
    let i = start + 2;
    while (i < lines.length) {
      const line = lines[i] || "";
      if (line.trim() === "" || line.indexOf("|") === -1) break;
      if (isFenceOpen(line) || isHeading(line) || isHr(line) || isList(line)) break;
      body.push(splitRow(line));
      i += 1;
    }
    function cellTag(tag: string, value: string, col: number) {
      const align = aligns[col] || "";
      const attr = align ? ' style="text-align:' + align + '"' : "";
      return "<" + tag + attr + ">" + renderInline(value) + "</" + tag + ">";
    }
    let html = "<table><thead><tr>";
    for (let c = 0; c < header.length; c += 1) html += cellTag("th", header[c] || "", c);
    html += "</tr></thead>";
    if (body.length) {
      html += "<tbody>";
      for (let r = 0; r < body.length; r += 1) {
        const row = body[r] || [];
        html += "<tr>";
        for (let c = 0; c < header.length; c += 1) html += cellTag("td", row[c] || "", c);
        html += "</tr>";
      }
      html += "</tbody>";
    }
    html += "</table>";
    return { html: html, next: i };
  }
  function parseList(lines: string[], start: number) {
    const ordered = /^ {0,3}\d+[.)][ \t]+/.test(lines[start] || "");
    const itemRe = ordered ? /^ {0,3}\d+[.)][ \t]+/ : /^ {0,3}[-*+][ \t]+/;
    const items = [];
    let i = start;
    while (i < lines.length) {
      const line = lines[i] || "";
      const match = itemRe.exec(line);
      if (!match) {
        if (line.trim() === "" && i + 1 < lines.length && itemRe.test(lines[i + 1] || "")) {
          i += 1;
          continue;
        }
        break;
      }
      let item = line.slice(match[0].length);
      i += 1;
      while (i < lines.length) {
        const cont = lines[i] || "";
        if (itemRe.test(cont) || (isBlockStart(lines, i) && cont.trim() !== "")) break;
        if (cont.trim() === "") {
          if (i + 1 < lines.length && /^ {2,}\S/.test(lines[i + 1] || "")) {
            item += "\n";
            i += 1;
            continue;
          }
          break;
        }
        if (/^ {2,}/.test(cont)) {
          item += "\n" + cont.replace(/^ {1,4}/, "");
          i += 1;
          continue;
        }
        break;
      }
      const task = /^\[([ xX])\][ \t]+([\s\S]*)$/.exec(item);
      if (task) {
        const checked = (task[1] || "") !== " " ? " checked" : "";
        items.push(
          '<li class="task"><input type="checkbox" disabled' + checked + "> " +
          renderInline(task[2] || "").replaceAll("\n", "<br>") + "</li>",
        );
      } else {
        items.push("<li>" + renderInline(item).replaceAll("\n", "<br>") + "</li>");
      }
    }
    const tag = ordered ? "ol" : "ul";
    return { html: "<" + tag + ">" + items.join("") + "</" + tag + ">", next: i };
  }
  function renderBlocks(text: string): string {
    const lines = text.split("\n");
    const html = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] || "";
      if (line.trim() === "") {
        i += 1;
        continue;
      }
      const fence = isFenceOpen(line);
      if (fence) {
        const mark = (fence[1] || "`").charAt(0);
        const markLen = (fence[1] || "```").length;
        const info = (fence[2] || "").trim().split(/\s+/)[0] || "";
        const lang = /^[A-Za-z0-9_-]+$/.test(info) ? info : "";
        const body = [];
        i += 1;
        while (i < lines.length && !isFenceClose(lines[i] || "", mark.repeat(markLen))) {
          body.push(lines[i] || "");
          i += 1;
        }
        if (i < lines.length) i += 1;
        html.push(
          "<pre><code" + (lang ? ' class="language-' + esc(lang) + '"' : "") + ">" +
          esc(body.join("\n")) + "</code></pre>",
        );
        continue;
      }
      const heading = isHeading(line);
      if (heading) {
        const level = (heading[1] || "#").length;
        html.push("<h" + level + ">" + renderInline(heading[2] || "") + "</h" + level + ">");
        i += 1;
        continue;
      }
      if (isHr(line)) {
        html.push("<hr>");
        i += 1;
        continue;
      }
      if (looksLikeTable(lines, i)) {
        const table = parseTable(lines, i);
        html.push(table.html);
        i = table.next;
        continue;
      }
      if (isQuote(line)) {
        const quoted = [];
        while (i < lines.length && isQuote(lines[i] || "")) {
          quoted.push((lines[i] || "").replace(/^ {0,3}>[ \t]?/, ""));
          i += 1;
        }
        html.push("<blockquote>" + renderBlocks(quoted.join("\n")) + "</blockquote>");
        continue;
      }
      if (isList(line)) {
        const list = parseList(lines, i);
        html.push(list.html);
        i = list.next;
        continue;
      }
      const para = [];
      while (i < lines.length && !isBlockStart(lines, i)) {
        para.push(lines[i] || "");
        i += 1;
      }
      if (!para.length) {
        para.push(line);
        i += 1;
      }
      html.push("<p>" + renderInline(para.join("\n")).replaceAll("\n", "<br>") + "</p>");
    }
    return html.join("");
  }
  const text = String(source == null ? "" : source).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (!text) return "";
  return renderBlocks(text);
};

export function workbenchMarkdownBrowserSource(): string {
  const source = renderWorkbenchMarkdown.toString();
  if (source.includes(": string") || source.includes(" as ") || source.includes("MarkdownRenderer")) {
    throw new Error("renderWorkbenchMarkdown.toString() leaked TypeScript syntax");
  }
  // The bundle may rename the declared function (e.g. renderWorkbenchMarkdown2),
  // so bind the stringified body to a canonical name instead of trusting its own.
  return "const renderWorkbenchMarkdown = " + source + ";\nfunction renderMarkdown(text) { return renderWorkbenchMarkdown(text); }\n";
}
