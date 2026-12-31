import { ServerElement, normalizeFontFamily } from '../types.js';
import { getFontEntry, getLineHeightInPx } from './render/fonts.js';
import { measureTextWidth } from './render/text-metrics.js';

// Expand the server's agent-friendly element format into real Excalidraw
// elements: strip server metadata, add Excalidraw defaults, generate bound
// text elements for `label`/`text` on shapes and arrows, and resolve arrow
// bindings — so exported scenes render fully in third-party consumers
// (excalidraw.com, the Obsidian Excalidraw plugin) without a browser tab.
//
// Extracted from share-url.ts (cleanElementsForShare), which shares this
// exact conversion for the encrypted excalidraw.com upload.

export interface ExpandOptions {
  // Derive seeds, versionNonces, and `updated` timestamps from element ids
  // and updatedAt instead of Math.random()/Date.now(), so repeated exports
  // of an unchanged scene are byte-identical (keeps committed .excalidraw
  // files diff-clean).
  deterministic?: boolean;
}

// Canonical key order for exported elements: identity/geometry first, the
// rest alphabetical — so a no-op import→export cycle is byte-identical and
// committed .excalidraw files produce minimal git diffs.
const KEY_ORDER = ['id', 'type', 'x', 'y', 'width', 'height'];
export function canonicalizeKeys(v: any): any {
  if (Array.isArray(v)) return v.map(canonicalizeKeys);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => {
      const ia = KEY_ORDER.indexOf(a); const ib = KEY_ORDER.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? KEY_ORDER.length : ia) - (ib === -1 ? KEY_ORDER.length : ib);
      return a < b ? -1 : 1;
    });
    const out: Record<string, any> = {};
    for (const k of keys) out[k] = canonicalizeKeys(v[k]);
    return out;
  }
  return v;
}

// Excalidraw orders elements by fractional-index keys that must be valid and
// ascending as strings: an integer part whose head letter sets its length
// ('a' + 1 base-62 digit, 'b' + 2, 'c' + 3, ...). A decimal counter ("a10",
// "a80") fails both rules, and Excalidraw rejects the scene on load.
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export function orderKey(n: number): string {
  let digits = 1;
  let capacity = 62;
  while (n >= capacity) {
    n -= capacity;
    digits++;
    capacity *= 62;
  }
  let key = '';
  for (let i = 0; i < digits; i++) {
    key = BASE62[n % 62] + key;
    n = Math.floor(n / 62);
  }
  return String.fromCharCode('a'.charCodeAt(0) + digits - 1) + key;
}

// FNV-1a 32-bit hash — stable positive int from a string
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Shapes created without dimensions get the same 100x100 default the live
// tab's skeleton converter applies, so files and headless renders agree
// with what the canvas shows instead of collapsing to a 0x0 element.
const DEFAULT_DIMENSION = 100;

// Bound labels are centered in a shape or at the midpoint of an arrow.
export function labelAnchor(el: ServerElement): [number, number] {
  const isArrow = el.type === 'arrow' || el.type === 'line';
  const last = isArrow && Array.isArray(el.points) ? el.points.at(-1) : undefined;
  const dx = Array.isArray(last) ? last[0] : last?.x;
  const dy = Array.isArray(last) ? last[1] : last?.y;
  return [el.x + (dx ?? el.width ?? DEFAULT_DIMENSION) / 2,
    el.y + (dy ?? el.height ?? (isArrow ? 0 : DEFAULT_DIMENSION)) / 2];
}

// Use the same box for a newly exported label and an edit to an imported one.
// Keep the usual single-line space, expanding for wider glyphs and extra lines.
export function boundTextSize(container: ServerElement, text: string, label?: ServerElement) {
  const isArrow = container.type === 'arrow' || container.type === 'line';
  const fontSize = label?.fontSize ?? (isArrow ? 14 : (container.fontSize ?? 16));
  const family = getFontEntry(label?.fontFamily ?? container.fontFamily ?? 1).family;
  const lines = text.split(/\r?\n/);
  let width = isArrow ? 60 : (container.width ?? DEFAULT_DIMENSION) - 20;
  for (const line of lines) {
    width = Math.max(width, measureTextWidth(line, `${fontSize}px ${family}`), isArrow ? line.length * 10 : 0);
  }
  const lineHeight = getLineHeightInPx(fontSize, label?.lineHeight ?? 1.25);
  const height = Math.max(isArrow ? 24 : (container.height ?? DEFAULT_DIMENSION) / 2, lines.length * lineHeight);
  return { width: Math.ceil(width), height: Math.ceil(height) };
}

export function expandElementsForExport(
  sourceElements: ServerElement[],
  options: ExpandOptions = {}
): Record<string, any>[] {
  const { deterministic = false } = options;
  const seedFor = (key: string): number =>
    deterministic ? (fnv1a(key) % 2147483646) + 1 : Math.floor(Math.random() * 2147483647);
  const updatedFor = (el: any): number => {
    if (!deterministic) return Date.now();
    // Prefer a preserved `updated` (re-imported scene) over the server's
    // updatedAt, so no-op import→export cycles are byte-identical.
    if (typeof el.updated === 'number') return el.updated;
    const parsed = Date.parse(el.updatedAt ?? el.createdAt ?? '');
    return Number.isNaN(parsed) ? 1 : parsed;
  };

  const cleanedExportElements: Record<string, any>[] = [];
  const boundTextElements: Record<string, any>[] = [];

  const hasOwnGeometry = (type: string) =>
    type === 'arrow' || type === 'line' || type === 'freedraw' || type === 'text';

  function makeBaseElement(el: any, rest: any): Record<string, any> {
    const width = rest.width ?? (hasOwnGeometry(el.type) ? undefined : DEFAULT_DIMENSION);
    const height = rest.height ?? (hasOwnGeometry(el.type) ? undefined : DEFAULT_DIMENSION);
    return {
      ...rest,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      angle: rest.angle ?? 0,
      strokeColor: rest.strokeColor ?? '#1e1e1e',
      backgroundColor: rest.backgroundColor ?? 'transparent',
      fillStyle: rest.fillStyle ?? 'solid',
      strokeWidth: rest.strokeWidth ?? 2,
      strokeStyle: rest.strokeStyle ?? 'solid',
      roughness: rest.roughness ?? 1,
      opacity: rest.opacity ?? 100,
      groupIds: rest.groupIds ?? [],
      frameId: rest.frameId ?? null,
      roundness: rest.roundness ?? (
        el.type === 'rectangle' || el.type === 'diamond' || el.type === 'ellipse'
          ? { type: 3 } : null
      ),
      seed: rest.seed ?? seedFor(`${el.id}:seed`),
      version: rest.version ?? 1,
      versionNonce: rest.versionNonce ?? seedFor(`${el.id}:nonce`),
      isDeleted: false,
      boundElements: rest.boundElements ?? null,
      updated: updatedFor(el),
      link: rest.link ?? null,
      locked: rest.locked ?? false
    };
  }

  for (const el of sourceElements) {
    // Strip server-only fields
    const {
      createdAt, updatedAt, syncedAt, source: _src,
      syncTimestamp, label, start, end, text,
      version: _ver,
      ...rest
    } = el as any;

    const base = makeBaseElement(el, rest);

    // Standalone text elements: keep text directly
    if (el.type === 'text') {
      base.text = text ?? '';
      base.originalText = text ?? '';
      base.fontSize = rest.fontSize ?? 20;
      // Agent-created text often has no dimensions (server stores null);
      // third-party consumers clip width-less text, so estimate like the
      // design guide does (~0.6×fontSize per char, 1.25 line height).
      // Treat 0 as unmeasured, not just null/undefined: pre-2.0.0 headless
      // creation stored width/height 0, and re-imported scenes carry it back
      // into the store — zero-size text renders invisible in consumers that
      // trust stored dimensions.
      if (!base.width || !base.height) {
        const lines = String(base.text).split('\n');
        const longestLine = Math.max(1, ...lines.map((l: string) => l.length));
        base.width = base.width || Math.ceil(longestLine * base.fontSize * 0.6);
        base.height = base.height || Math.ceil(lines.length * base.fontSize * 1.25);
      }
      base.fontFamily = normalizeFontFamily(rest.fontFamily) ?? 1;
      // Excalidraw's own defaults for free text, which the live canvas uses:
      // 'center' would centre the text on its estimated box once reopened.
      base.textAlign = rest.textAlign ?? 'left';
      base.verticalAlign = rest.verticalAlign ?? 'top';
      base.autoResize = rest.autoResize ?? true;
      base.lineHeight = rest.lineHeight ?? 1.25;
      base.containerId = rest.containerId ?? null;
      cleanedExportElements.push(base);
      continue;
    }

    // Arrows: preserve browser-synced bindings; for agent-created arrows the
    // server keeps start/end refs with null bindings (points are kept correct
    // by rerouteBoundArrows), so synthesize live bindings from the refs —
    // otherwise arrows don't stick to shapes when moved in Excalidraw.
    if (el.type === 'arrow' || el.type === 'line') {
      base.points = rest.points ?? [[0, 0], [rest.width ?? 100, rest.height ?? 0]];
      base.lastCommittedPoint = null;
      if (rest.startBinding) {
        base.startBinding = { ...rest.startBinding, fixedPoint: rest.startBinding.fixedPoint ?? null };
      } else if (start?.id) {
        base.startBinding = { elementId: start.id, focus: 0, gap: 4, fixedPoint: null };
      } else {
        base.startBinding = null;
      }
      if (rest.endBinding) {
        base.endBinding = { ...rest.endBinding, fixedPoint: rest.endBinding.fixedPoint ?? null };
      } else if (end?.id) {
        base.endBinding = { elementId: end.id, focus: 0, gap: 4, fixedPoint: null };
      } else {
        base.endBinding = null;
      }
      base.startArrowhead = rest.startArrowhead ?? null;
      base.endArrowhead = rest.endArrowhead ?? (el.type === 'arrow' ? 'arrow' : null);
      base.elbowed = rest.elbowed ?? false;
    }

    // Generate a bound text element for `label`/`text` on shapes and arrows —
    // unless the element already carries a bound text reference (a scene
    // synced from a browser tab, or a re-imported expanded export).
    const labelText = label?.text || text;
    const hasBoundText = Array.isArray(base.boundElements) &&
      base.boundElements.some((b: any) => b?.type === 'text');
    if (labelText && !hasBoundText) {
      const textId = `${base.id}-label`;
      // Add binding reference to parent
      base.boundElements = [
        ...(Array.isArray(base.boundElements) ? base.boundElements : []),
        { type: 'text', id: textId }
      ];

      // Compute text position: centered in shape, or at arrow midpoint
      const isArrow = el.type === 'arrow' || el.type === 'line';
      const { width: textW, height: textH } = boundTextSize(el, labelText);
      const [midX, midY] = labelAnchor(el);

      boundTextElements.push({
        id: textId,
        type: 'text',
        x: midX - textW / 2,
        y: midY - textH / 2,
        width: textW,
        height: textH,
        angle: 0,
        strokeColor: isArrow ? '#1e1e1e' : base.strokeColor,
        backgroundColor: 'transparent',
        fillStyle: 'solid',
        strokeWidth: 1,
        strokeStyle: 'solid',
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: seedFor(`${textId}:seed`),
        version: 1,
        versionNonce: seedFor(`${textId}:nonce`),
        isDeleted: false,
        boundElements: null,
        updated: updatedFor(el),
        link: null,
        locked: false,
        text: labelText,
        originalText: labelText,
        fontSize: isArrow ? 14 : (rest.fontSize ?? 16),
        fontFamily: normalizeFontFamily(rest.fontFamily) ?? 1,
        textAlign: 'center',
        verticalAlign: 'middle',
        autoResize: true,
        lineHeight: 1.25,
        containerId: base.id
      });
    }

    cleanedExportElements.push(base);
  }

  // Patch shapes' boundElements to include connected arrows
  const shapeBoundArrows = new Map<string, { type: string; id: string }[]>();
  for (const el of cleanedExportElements) {
    if (el.startBinding?.elementId) {
      const arr = shapeBoundArrows.get(el.startBinding.elementId) || [];
      arr.push({ type: 'arrow', id: el.id });
      shapeBoundArrows.set(el.startBinding.elementId, arr);
    }
    if (el.endBinding?.elementId) {
      const arr = shapeBoundArrows.get(el.endBinding.elementId) || [];
      arr.push({ type: 'arrow', id: el.id });
      shapeBoundArrows.set(el.endBinding.elementId, arr);
    }
  }
  for (const el of cleanedExportElements) {
    const arrowBindings = shapeBoundArrows.get(el.id);
    if (arrowBindings) {
      // Skip refs the element already carries (re-exported expanded scenes),
      // otherwise every export cycle appends duplicate boundElements entries.
      const existing = new Set(
        (Array.isArray(el.boundElements) ? el.boundElements : []).map((b: any) => b?.id)
      );
      const additions = arrowBindings.filter(b => !existing.has(b.id));
      if (additions.length > 0) {
        el.boundElements = [
          ...(Array.isArray(el.boundElements) ? el.boundElements : []),
          ...additions
        ];
      }
    }
  }

  // Append all bound text elements after their parents
  cleanedExportElements.push(...boundTextElements);

  // Keys follow the final array order, so the file's z-order matches what the
  // canvas drew. Incoming keys are replaced: a mix of kept and new keys could
  // fall out of order.
  cleanedExportElements.forEach((el, i) => { el.index = orderKey(i); });

  return deterministic ? canonicalizeKeys(cleanedExportElements) : cleanedExportElements;
}
