/**
 * Where the floating button and its chat sit. Pure functions, so the rules are unit-tested:
 * the button is saved as fractions of the free space (it keeps its relative spot after a resize or
 * rotation) and is always clamped inside the visible viewport, above the phone's bottom bar and
 * keyboard. The chat opens toward the side with room; under 640 px wide it is a compact overlay
 * sized to the visual viewport, so the keyboard never covers the message field.
 */
export const BUTTON = 56;
const MARGIN = 8;
const PANEL_W = 380;
const PANEL_H = 560;
const COMPACT_MAX_H = 640;

export interface Viewport { w: number; h: number; vvTop: number; vvH: number; bottomInset: number }
export interface Pos { fx: number; fy: number }
export interface Point { x: number; y: number }
export interface Box { x: number; y: number; w: number; h: number }

/** Right edge, low on the screen: out of the way of page content and the header. */
export const DEFAULT_POS: Pos = { fx: 1, fy: 0.86 };

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
export const isCompact = (vp: Viewport) => vp.w < 640;

function visible(vp: Viewport) {
  const top = Math.max(0, vp.vvTop);
  const bottom = Math.min(vp.h - vp.bottomInset, vp.vvTop + vp.vvH);
  return { top, bottom: Math.max(top + BUTTON + 2 * MARGIN, bottom) };
}

function bounds(vp: Viewport) {
  const v = visible(vp);
  return { minX: MARGIN, maxX: Math.max(MARGIN, vp.w - BUTTON - MARGIN), minY: v.top + MARGIN, maxY: Math.max(v.top + MARGIN, v.bottom - BUTTON - MARGIN) };
}

export function clampButton(p: Pos, vp: Viewport): Point {
  const b = bounds(vp);
  return { x: Math.round(b.minX + clamp01(p.fx) * (b.maxX - b.minX)), y: Math.round(b.minY + clamp01(p.fy) * (b.maxY - b.minY)) };
}

export function toFraction(pt: Point, vp: Viewport): Pos {
  const b = bounds(vp);
  return { fx: b.maxX > b.minX ? clamp01((pt.x - b.minX) / (b.maxX - b.minX)) : 1, fy: b.maxY > b.minY ? clamp01((pt.y - b.minY) / (b.maxY - b.minY)) : 1 };
}

export function moveBy(p: Pos, dx: number, dy: number, vp: Viewport): Pos {
  const at = clampButton(p, vp);
  return toFraction({ x: at.x + dx, y: at.y + dy }, vp);
}

/** The chat's box, anchored to the button and opening toward the available space. */
export function anchorPanel(btn: Point, vp: Viewport): Box {
  const v = visible(vp);
  if (isCompact(vp)) {
    const h = Math.min(COMPACT_MAX_H, v.bottom - v.top - 2 * MARGIN);
    return { x: MARGIN, y: v.top + MARGIN, w: vp.w - 2 * MARGIN, h };
  }
  const w = Math.min(PANEL_W, vp.w - 2 * MARGIN);
  const h = Math.min(PANEL_H, v.bottom - v.top - 2 * MARGIN);
  const opensLeft = btn.x + BUTTON / 2 >= vp.w / 2;
  let x = opensLeft ? btn.x + BUTTON - w : btn.x;
  const below = v.bottom - MARGIN - (btn.y + BUTTON + MARGIN);
  const above = btn.y - MARGIN - (v.top + MARGIN);
  let y: number;
  if (above >= h && (btn.y + BUTTON / 2 >= (v.top + v.bottom) / 2 || below < h)) y = btn.y - MARGIN - h;
  else if (below >= h) y = btn.y + BUTTON + MARGIN;
  else {
    // not enough room above or below: open beside the button, on the side with more room
    x = opensLeft ? btn.x - MARGIN - w : btn.x + BUTTON + MARGIN;
    y = btn.y + BUTTON / 2 - h / 2;
  }
  x = Math.min(Math.max(MARGIN, x), vp.w - MARGIN - w);
  y = Math.min(Math.max(v.top + MARGIN, y), v.bottom - MARGIN - h);
  return { x: Math.round(x), y: Math.round(y), w, h };
}
