// Markdown, the part of it that people write. HTML in it is shown as text.

import { html, nothing } from "lit-html";
import type { View } from "./kit.ts";
import { codeBlock, type Lang } from "./code.ts";

const safe = (url: string) => /^(https:\/\/|\/(?!\/)|mailto:)[^\s"<>]*$/.test(url);

function inline(text: string): View[] {
  const out: View[] = [];
  const re = /`([^`\n]+)`|\*\*([^*\n]+(?:\*[^*\n]+)*)\*\*|\*([^*\n]+)\*|!\[([^\]\n]*)\]\(([^)\s]+)\)|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  let at = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    if (m.index > at) out.push(text.slice(at, m.index));
    at = re.lastIndex;
    if (m[1] !== undefined) out.push(html`<code>${m[1]}</code>`);
    else if (m[2] !== undefined) out.push(html`<strong>${inline(m[2])}</strong>`);
    else if (m[3] !== undefined) out.push(html`<em>${inline(m[3])}</em>`);
    else if (m[5] !== undefined) out.push(safe(m[5]) && !m[5].startsWith("mailto:") ? html`<img src=${m[5]} alt=${m[4]} loading="lazy" referrerpolicy="no-referrer" />` : m[4]);
    else if (safe(m[7])) out.push(html`<a href=${m[7]} rel="nofollow noreferrer noopener" target=${m[7].startsWith("/") ? nothing : "_blank"}>${inline(m[6])}</a>`);
    else out.push(m[6]);
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

export function markdown(src: string, o: { small?: boolean; c?: string } = {}) {
  const blocks: View[] = [];
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const take = (test: (l: string) => boolean): string[] => {
    const got: string[] = [];
    while (lines.length && test(lines[0])) got.push(lines.shift()!);
    return got;
  };
  while (lines.length) {
    const l = lines[0];
    if (!l.trim()) {
      lines.shift();
      continue;
    }
    const fence = /^```(\w*)/.exec(l);
    if (fence) {
      lines.shift();
      const code = take((x) => !x.startsWith("```"));
      lines.shift();
      const lang = (["cpp", "json", "sh", "diff", "text"] as const).find((x) => x === fence[1]) as Lang | undefined;
      blocks.push(html`<div style="margin: 0 0 12px">${codeBlock(code.join("\n"), { lang: lang ?? "cpp" })}</div>`);
    } else if (/^#{1,4} /.test(l)) {
      const t = lines.shift()!.replace(/^#+ /, "");
      blocks.push(html`<h2 style="margin: 12px 0 8px; font-size: 18px; font-weight: 600; letter-spacing: -0.01em">${inline(t)}</h2>`);
    } else if (/^\s*[-*] /.test(l)) blocks.push(html`<ul>${take((x) => /^\s*[-*] /.test(x)).map((x) => html`<li>${inline(x.replace(/^\s*[-*] /, ""))}</li>`)}</ul>`);
    else if (/^\s*\d+[.)] /.test(l)) blocks.push(html`<ol>${take((x) => /^\s*\d+[.)] /.test(x)).map((x) => html`<li>${inline(x.replace(/^\s*\d+[.)] /, ""))}</li>`)}</ol>`);
    else if (l.startsWith("> ")) blocks.push(html`<blockquote>${inline(take((x) => x.startsWith(">")).map((x) => x.replace(/^> ?/, "")).join(" "))}</blockquote>`);
    else {
      const t = take((x) => !!x.trim() && !/^(```|#{1,4} |\s*[-*] |\s*\d+[.)] |> )/.test(x));
      blocks.push(html`<p>${inline((t.length ? t : [lines.shift()!]).join("\n"))}</p>`);
    }
  }
  return html`<div class="prose ${o.small ? "small" : ""}" style=${o.c ? `color: ${o.c}` : ""}>${blocks}</div>`;
}
