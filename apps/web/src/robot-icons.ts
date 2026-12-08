// Crisp 16x16 monochrome SVG stroke icons for the 3D Simulation Panel & Robot Studio.
// Keeps a single consistent weight (1.75px) matching LiosLab's native Operate workbench icons.

export type RobotIconName =
  | "move"
  | "rotate"
  | "scale"
  | "snap"
  | "undo"
  | "redo"
  | "upload"
  | "download"
  | "sparkles"
  | "copy"
  | "check"
  | "code"
  | "studio"
  | "reset"
  | "sliders"
  | "expand"
  | "split"
  | "close"
  | "box"
  | "cylinder"
  | "cube"
  | "spline"
  | "trash"
  | "plus"
  | "display"
  | "link"
  | "joint"
  | "sensor"
  | "shape";

const PATHS: Record<RobotIconName, string> = {
  move: '<path d="M8 2v12M2 8h12M8 2l-2 2M8 2l2 2M8 14l-2-2M8 14l2-2M2 8l2-2M2 8l2 2M14 8l-2-2M14 8l-2 2"/>',
  rotate: '<path d="M13 8a5 5 0 1 1-1.46-3.54L13 6"/><path d="M13 2.5V6H9.5"/>',
  scale: '<path d="M3 13 13 3M8.5 3H13v4.5M7.5 13H3V8.5"/>',
  snap: '<path d="M4 3v5a4 4 0 0 0 8 0V3"/><path d="M4 6h2.5M9.5 6H12"/>',
  undo: '<path d="M4 6h6a3.5 3.5 0 1 1 0 7H7"/><path d="M6.5 3.5 4 6l2.5 2.5"/>',
  redo: '<path d="M12 6H6a3.5 3.5 0 1 0 0 7h3"/><path d="M9.5 3.5 12 6 9.5 8.5"/>',
  upload: '<path d="M8 10V3M5.5 5.5 8 3l2.5 2.5"/><path d="M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2"/>',
  download: '<path d="M8 3v7M5.5 7.5 8 10l2.5-2.5"/><path d="M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2"/>',
  sparkles: '<path d="M8 2.5 9.2 6l3.3 1.2-3.3 1.2L8 12l-1.2-3.6L3.5 7.2 6.8 6Z"/><path d="M12.5 11l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5Z"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5h-.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5"/>',
  check: '<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>',
  code: '<path d="M5.5 4.5 2.5 8l3 3.5M10.5 4.5 13.5 8l-3 3.5M9 3.5 7 12.5"/>',
  studio: '<path d="M8 2 13.5 5v6L8 14 2.5 11V5Z"/><path d="M8 14V8M13.5 5 8 8 2.5 5"/>',
  reset: '<path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2L3 6.5"/><path d="M3 3v3.5h3.5"/>',
  sliders: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="6" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="5" cy="11.5" r="1.4" fill="currentColor"/>',
  expand: '<path d="M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5 9.5 6.5M2.5 13.5l4-4"/>',
  split: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M8 3v10"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  box: '<path d="M3 5.5 8 3l5 2.5v5L8 13l-5-2.5Z"/><path d="M3 5.5 8 8l5-2.5M8 8v5"/>',
  cylinder: '<ellipse cx="8" cy="4.5" rx="4.5" ry="1.8"/><path d="M3.5 4.5v7c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8v-7"/>',
  cube: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>',
  spline: '<path d="M3 12c2.5-7 7.5-7 10 0"/><circle cx="3" cy="12" r="1.2" fill="currentColor"/><circle cx="13" cy="12" r="1.2" fill="currentColor"/>',
  trash: '<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  display: '<rect x="2" y="3.5" width="12" height="8.5" rx="1.5"/><path d="M5.5 13.5h5"/>',
  link: '<path d="M6.5 9.5 9.5 6.5M5 11a2.2 2.2 0 0 1 0-3.1l1.4-1.4a2.2 2.2 0 0 1 3.1 0M11 5a2.2 2.2 0 0 1 0 3.1L9.6 9.5a2.2 2.2 0 0 1-3.1 0"/>',
  joint: '<circle cx="8" cy="8" r="2.5"/><path d="M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3"/>',
  sensor: '<path d="M4.5 5a5 5 0 0 1 7 0M6.2 6.8a2.6 2.6 0 0 1 3.6 0"/><circle cx="8" cy="10.5" r="1.4" fill="currentColor"/>',
  shape: '<path d="M8 2.8 13 12H3Z"/>',
};

/** Create a crisp 14x14 (or custom size) inline SVG icon element that inherits currentColor. */
export function robotIcon(name: RobotIconName, size = 14): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.65");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("r3d-svg-ico");
  svg.innerHTML = PATHS[name];
  return svg;
}
