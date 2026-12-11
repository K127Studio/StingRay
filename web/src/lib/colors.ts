import type { PaletteColor } from "@dem-ui/core/functional";

/**
 * Glue between the Dem UI granular colour pickers (they speak Tailwind classes:
 * `text-[#22d3ee]/80`, `dark:bg-linear-to-br dark:from-cyan-400/100 …`) and the Appearance settings
 * (plain hex, with alpha when an opacity is set). Palette ids are Tailwind names with a real hex,
 * so every choice converts back to a hex.
 */

export const PALETTE: PaletteColor[] = [
  { id: "white", label: "White", swatch: "#ffffff" },
  { id: "zinc-100", label: "Zinc 100", swatch: "#f4f4f5" },
  { id: "zinc-400", label: "Zinc 400", swatch: "#a1a1aa" },
  { id: "zinc-800", label: "Zinc 800", swatch: "#27272a" },
  { id: "zinc-900", label: "Zinc 900", swatch: "#18181b" },
  { id: "neutral-950", label: "Near black", swatch: "#0a0a0a" },
  { id: "black", label: "Black", swatch: "#000000" },
  { id: "indigo-400", label: "Indigo", swatch: "#818cf8" },
  { id: "violet-400", label: "Violet", swatch: "#a78bfa" },
  { id: "fuchsia-400", label: "Fuchsia", swatch: "#e879f9" },
  { id: "pink-400", label: "Pink", swatch: "#f472b6" },
  { id: "rose-400", label: "Rose", swatch: "#fb7185" },
  { id: "red-400", label: "Red", swatch: "#f87171" },
  { id: "orange-400", label: "Orange", swatch: "#fb923c" },
  { id: "amber-400", label: "Amber", swatch: "#fbbf24" },
  { id: "lime-400", label: "Lime", swatch: "#a3e635" },
  { id: "green-400", label: "Green", swatch: "#4ade80" },
  { id: "emerald-400", label: "Emerald", swatch: "#34d399" },
  { id: "teal-400", label: "Teal", swatch: "#2dd4bf" },
  { id: "cyan-400", label: "Cyan", swatch: "#22d3ee" },
  { id: "sky-400", label: "Sky", swatch: "#38bdf8" },
  { id: "blue-500", label: "Blue", swatch: "#3b82f6" },
];

export interface Stop {
  hex: string;
  opacity: number;
}

const paletteHex = (id: string) => PALETTE.find((p) => p.id === id)?.swatch;

/** "#22d3ee" + 80% → "#22d3eecc"; 100% stays 6 digits. */
export function withOpacity(hex: string, opacity: number) {
  const base = expand(hex).slice(0, 7);
  return opacity >= 100 ? base : base + Math.round((opacity / 100) * 255).toString(16).padStart(2, "0");
}
export function expand(hex: string) {
  const h = hex.replace("#", "");
  return "#" + (h.length === 3 ? [...h].map((c) => c + c).join("") : h).toLowerCase();
}
export function splitHex(hex: string): Stop {
  const full = expand(hex);
  return { hex: full.slice(0, 7), opacity: full.length === 9 ? Math.round((parseInt(full.slice(7), 16) / 255) * 100) : 100 };
}

/** Reads `prefix[#hex]/80` or `prefix<palette-id>/80` out of a class list. */
export function readStop(classes: string, prefix: string): Stop | null {
  for (const token of classes.split(/\s+/)) {
    if (!token.startsWith(prefix)) continue;
    const m = token.slice(prefix.length).match(/^(\[#[0-9a-fA-F]{3,8}\]|[a-z0-9-]+)(?:\/(\d+))?$/);
    if (!m) continue;
    const hex = m[1].startsWith("[") ? m[1].slice(1, -1) : paletteHex(m[1]);
    if (!hex) continue;
    return { hex: expand(hex).slice(0, 7), opacity: m[2] ? Number(m[2]) : 100 };
  }
  return null;
}

/** A theme colour as the text colour picker's value: the same in both modes (the admin is dark only). */
export const colorClasses = (hex: string) => {
  const { hex: h, opacity } = splitHex(hex);
  // A hex that is in the palette shows as that swatch, not as a custom colour.
  const c = PALETTE.find((p) => p.swatch === h)?.id ?? `[${h}]`;
  return `text-${c}/${opacity} dark:text-${c}/${opacity}`;
};

/** The picker's new value back to one hex: whichever mode was just edited wins. */
export function colorFromClasses(next: string, previousHex: string) {
  const prev = colorClasses(previousHex);
  const light = readStop(next, "text-");
  const dark = readStop(next, "dark:text-");
  const prevLight = readStop(prev, "text-");
  const changedLight = light && (light.hex !== prevLight?.hex || light.opacity !== prevLight?.opacity);
  const stop = (changedLight ? light : dark) ?? light;
  return stop ? withOpacity(stop.hex, stop.opacity) : previousHex;
}

const ANGLES: Record<string, string> = { t: "0deg", tr: "45deg", r: "90deg", br: "135deg", b: "180deg", bl: "225deg", l: "270deg", tl: "315deg" };

/** CSS for the background picker's dark-mode classes, or null when nothing is set. */
export function backgroundFromClasses(classes: string): { color: string; image: string | null } | null {
  if (!classes.trim()) return null;
  const dir = classes.match(/(?:^|\s)dark:bg-(?:linear|gradient)-to-([a-z]+)(?:\s|$)/)?.[1];
  const css = (s: Stop) => withOpacity(s.hex, s.opacity);
  if (dir) {
    const from = readStop(classes, "dark:from-");
    const to = readStop(classes, "dark:to-");
    const via = readStop(classes, "dark:via-");
    const viaPos = classes.match(/dark:via-\[(\d+)%\]/)?.[1] ?? "50";
    if (!from || !to) return null;
    const stops = [css(from), ...(via ? [`${css(via)} ${viaPos}%`] : []), css(to)].join(", ");
    return { color: from.hex, image: `linear-gradient(${ANGLES[dir] ?? "180deg"}, ${stops})` };
  }
  const solid = readStop(classes, "dark:bg-");
  return solid ? { color: css(solid), image: null } : null;
}
