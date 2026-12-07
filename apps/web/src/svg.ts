import { decorate } from "./icons.ts";
import { t } from "./lang.ts";
import { registerLioSelect, setSelectLabels } from "../../../packages/ui/src/select.ts";
import { propsOf, type PartDef } from "@lioslab/sdk";

registerLioSelect();
setSelectLabels({
  search: t("Search…"),
  empty: t("No matches"),
  clear: t("Clear search"),
});

// Part drawings come from part definitions, which may come from anyone, so
// markup is rebuilt from an allow list instead of being inserted as is.

const NS = "http://www.w3.org/2000/svg";
const TAGS = new Set([
  "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "image", "defs",
  "linearGradient", "radialGradient", "stop", "clipPath",
]);
const ATTRS = /^(id|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|d|points|width|height|fill|fill-opacity|fill-rule|stroke|stroke-width|stroke-opacity|stroke-linecap|stroke-linejoin|stroke-dasharray|opacity|transform|font-size|font-family|font-weight|text-anchor|dominant-baseline|offset|stop-color|stop-opacity|gradientUnits|gradientTransform|clip-path|preserveAspectRatio|image-rendering|pointer-events|data-control|style|viewBox|visibility|display)$/;

function safeValue(name: string, value: string): boolean {
  if (name === "style") return /^\s*image-rendering:\s*pixelated;?\s*$/.test(value);
  // Only references within the drawing.
  // A backslash could spell the words below in another way.
  return !value.includes("\\") && !/url\((?!\s*['"]?#)/i.test(value) && !/javascript:|expression\(/i.test(value);
}

function copy(src: Element, scope: string): SVGElement | null {
  if (!TAGS.has(src.localName)) return null;
  const el = document.createElementNS(NS, src.localName) as SVGElement;
  for (const a of src.attributes) {
    if (!ATTRS.test(a.name) || !safeValue(a.name, a.value)) continue;
    if (a.name === "id") {
      el.setAttribute("data-id", a.value);
      el.id = `${scope}-${a.value}`;
    } else el.setAttribute(a.name, a.value.replace(/url\(\s*['"]?#([^)'"]+)['"]?\s*\)/g, `url(#${scope}-$1)`));
  }
  for (const child of src.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) el.append(child.textContent ?? "");
    else if (child.nodeType === Node.ELEMENT_NODE) {
      const c = copy(child as Element, scope);
      if (c) el.append(c);
    }
  }
  return el;
}

const escape = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Build a drawing. Throws when the markup is not well formed. */
export function draw(markup: string, props: Record<string, unknown>, scope: string): SVGGElement {
  const text = markup.replace(/\{\{(\w+)\}\}/g, (_, k) => escape(props[k] ?? ""));
  const doc = new DOMParser().parseFromString(`<svg xmlns="${NS}">${text}</svg>`, "image/svg+xml");
  const err = doc.querySelector("parsererror");
  if (err) throw new Error(err.textContent?.split("\n")[0] ?? "invalid SVG");
  const g = document.createElementNS(NS, "g");
  for (const child of doc.documentElement.children) {
    const c = copy(child, scope);
    if (c) g.append(c);
  }
  return g;
}

/** A part with the parts inside it; `arts` gets each drawing by its path, as in "part/led1". */
export function drawWhole(def: PartDef, props: Record<string, unknown>, id: string, find: (type: string) => PartDef | undefined, arts = new Map<string, SVGGElement>(), scope = id): SVGGElement {
  const g = draw(def.svg, props, scope);
  arts.set(id, g);
  // A chip is drawn closed; what is inside shows when it is opened.
  if (!def.circuit || def.package || id.split("/").length > 8) return g;
  const look = (type: string) => find(type) ?? def.circuit!.defs?.find((d) => d.type === type);
  const all = svg("g", {}, g);
  for (const p of def.circuit.parts) {
    const d = look(p.type);
    if (!d) continue;
    const inner = drawWhole(d, propsOf(d, p), `${id}/${p.id}`, look, arts, `${scope}-${p.id}`);
    all.append(svg("g", { transform: placement(p, d) }, inner));
  }
  return all;
}

export function placement(p: { x: number; y: number; rotate?: number }, def: { width: number; height: number }): string {
  return `translate(${p.x} ${p.y})${p.rotate ? ` rotate(${p.rotate} ${def.width / 2} ${def.height / 2})` : ""}`;
}

const shownCache = new WeakMap<SVGGElement, Map<string, Element | null>>();

/** Apply one `show` value, caching `data-id` lookups and skipping redundant DOM writes. */
export function setShown(root: SVGGElement, key: string, value: string | number): void {
  const dot = key.indexOf(".");
  // Without a dot it is a state for tests, not part of the drawing.
  if (dot < 0) return;
  const id = key.slice(0, dot);
  let byId = shownCache.get(root);
  if (!byId) {
    byId = new Map();
    shownCache.set(root, byId);
  }
  let el = byId.get(id);
  if (el === undefined) {
    el = root.querySelector(`[data-id="${CSS.escape(id)}"]`);
    byId.set(id, el);
  }
  if (!el) return;
  const attr = key.slice(dot + 1);
  const v = String(value);
  if (attr === "text") {
    if (el.textContent !== v) el.textContent = v;
  } else if (ATTRS.test(attr) && attr !== "id" && attr !== "style" && safeValue(attr, v)) {
    if (el.getAttribute(attr) !== v) el.setAttribute(attr, v);
  }
}

const canvas = document.createElement("canvas");
const pixelCtx = canvas.getContext("2d")!;
const outCanvas = document.createElement("canvas");
const outCtx = outCanvas.getContext("2d")!;
let pixelImg: ImageData | null = null;
const pixelElCache = new WeakMap<SVGGElement, Map<string, Element | null>>();
const pixelHashCache = new WeakMap<Element, number>();

function hashPixels(w: number, h: number, rgba: Uint8ClampedArray): number {
  let hash = (2166136261 ^ w ^ (h << 16)) >>> 0;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
  for (let i = 0; i < u32.length; i++) {
    hash = Math.imul(hash ^ u32[i], 16777619) >>> 0;
  }
  return hash;
}

export function setPixels(root: SVGGElement, id: string, width: number, height: number, rgba: Uint8ClampedArray): void {
  if (width * height * 4 !== rgba.length || width < 1 || height < 1) return;
  let byId = pixelElCache.get(root);
  if (!byId) {
    byId = new Map();
    pixelElCache.set(root, byId);
  }
  let el = byId.get(id);
  if (el === undefined) {
    el = root.querySelector(`image[data-id="${CSS.escape(id)}"]`);
    byId.set(id, el);
  }
  if (!el) return;
  const h = hashPixels(width, height, rgba);
  if (pixelHashCache.get(el) === h) return;
  pixelHashCache.set(el, h);
  if (canvas.width !== width || canvas.height !== height || !pixelImg) {
    canvas.width = width;
    canvas.height = height;
    pixelImg = pixelCtx.createImageData(width, height);
  }
  pixelImg.data.set(rgba);
  pixelCtx.putImageData(pixelImg, 0, 0);
  if (el.getAttribute("preserveAspectRatio") !== "none") el.setAttribute("preserveAspectRatio", "none");
  if (el.getAttribute("image-rendering") !== "pixelated") el.setAttribute("image-rendering", "pixelated");
  // Integer 2× nearest-neighbor upscale keeps 128–320px OLED/TFT pixels crisp under zoomed SVG transforms.
  const scale = width > 1 && height > 1 && width <= 320 && height <= 320 ? 2 : 1;
  if (scale > 1) {
    const ow = width * scale, oh = height * scale;
    if (outCanvas.width !== ow || outCanvas.height !== oh) {
      outCanvas.width = ow;
      outCanvas.height = oh;
    }
    outCtx.imageSmoothingEnabled = false;
    outCtx.drawImage(canvas, 0, 0, ow, oh);
    el.setAttribute("href", outCanvas.toDataURL());
  } else {
    el.setAttribute("href", canvas.toDataURL());
  }
}

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: (Node | string)[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag) as SVGElementTagNameMap[K];
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...children);
  return el;
}

const SPOKEN = new Set(["title", "placeholder", "aria-label", "ariaLabel"]);

type Child = Node | string | null | false | undefined;

/** An element; its words are said in the language of the page. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = (tag === "select" && typeof customElements !== "undefined"
    ? document.createElement("lio-select")
    : document.createElement(tag)) as HTMLElementTagNameMap[K];
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k in el && k !== "list") {
      (el as unknown as Record<string, unknown>)[k] = SPOKEN.has(k) ? t(String(v)) : v;
      if (tag === "option" && k === "selected" && v === true) el.setAttribute("selected", "");
    } else el.setAttribute(k, SPOKEN.has(k) ? t(String(v)) : String(v));
  }
  el.append(...children.filter((c): c is Node | string => c !== null && c !== false && c !== undefined));
  // The words of a button choose its icon, so before they are in another language.
  if (tag === "button") decorate(el);
  for (const c of el.childNodes) if (c.nodeType === Node.TEXT_NODE && c.nodeValue) c.nodeValue = t(c.nodeValue);
  return el;
}
