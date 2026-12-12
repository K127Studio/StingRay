import { useEffect, useState } from "react";
import { Badge, Button, Input, Select, Switch } from "@dem-ui/core/base";
import { GranularBgColorPicker, GranularColorPicker } from "@dem-ui/core/functional";
import { PALETTE, colorClasses, colorFromClasses } from "../lib/colors";
import { RotateCcw, Save } from "lucide-react";
import { api } from "../lib/api";
import { COLOR_KEYS, DEFAULT_APPEARANCE, GLASS_COLORS, useAppearance, type Appearance, type ColorKey, type FontChoice } from "../lib/appearance";
import { Panel, useAction } from "../lib/ui";

const GOOGLE_FONTS = ["Geist", "DM Sans", "Manrope", "Plus Jakarta Sans", "Space Grotesk", "IBM Plex Sans", "Outfit", "Sora", "Figtree", "Work Sans", "Lexend", "Poppins", "Roboto", "Nunito Sans", "Fraunces", "Playfair Display", "Instrument Serif", "JetBrains Mono"];
const CUSTOM = "__custom";

const fontValue = (f: FontChoice) => (f.source === "bundled" ? "bundled:Inter Variable" : f.source === "system" ? "system" : GOOGLE_FONTS.includes(f.family) ? `google:${f.family}` : CUSTOM);
const FONT_OPTIONS = [
  { value: "bundled:Inter Variable", label: "Inter (bundled, default)" },
  { value: "system", label: "System UI (no download)" },
  ...GOOGLE_FONTS.map((f) => ({ value: `google:${f}`, label: `${f} · Google Fonts` })),
  { value: CUSTOM, label: "Other Google font…" },
];

const COLOR_LABEL: Record<ColorKey, string> = {
  accent: "Accent",
  primary: "Primary button",
  background: "Background",
  surface: "Surface (cards)",
  surfaceMuted: "Surface muted",
  foreground: "Text",
  foregroundMuted: "Text muted",
  border: "Border tint",
  danger: "Danger",
  success: "Success",
  warning: "Warning",
};

const PRESETS: { name: string; colors: Appearance["colors"]; glow: Appearance["glow"]["colors"] }[] = [
  { name: "Glass", colors: {}, glow: ["#6366f133", "#ec48991a", "#0ea5e91a"] },
  { name: "Ocean", colors: { accent: "#22d3ee", background: "#06090f", surface: "#0d141c", surfaceMuted: "#16202b" }, glow: ["#0ea5e933", "#22d3ee1a", "#6366f11a"] },
  { name: "Emerald", colors: { accent: "#34d399", background: "#070b09", surface: "#0f1512", surfaceMuted: "#18211c" }, glow: ["#10b98133", "#84cc161a", "#14b8a61a"] },
  { name: "Sunset", colors: { accent: "#fb923c", background: "#0c0807", surface: "#16110f", surfaceMuted: "#221a16" }, glow: ["#f9731633", "#ec48991a", "#eab3081a"] },
  { name: "Mono", colors: { accent: "#e4e4e7", background: "#09090b", surface: "#131316", surfaceMuted: "#1d1d21" }, glow: ["#71717a33", "#a1a1aa1a", "#52525b1a"] },
];

function FontPicker({ label, description, value, onChange }: { label: string; description: string; value: FontChoice; onChange: (f: FontChoice) => void }) {
  const [custom, setCustom] = useState(fontValue(value) === CUSTOM);
  const selected = custom ? CUSTOM : fontValue(value);
  return (
    <div className="flex flex-col gap-3">
      <Select
        label={label}
        value={selected}
        options={FONT_OPTIONS}
        onChange={(v) => {
          setCustom(v === CUSTOM);
          if (v === CUSTOM) onChange({ family: GOOGLE_FONTS.includes(value.family) || value.source !== "google" ? "" : value.family, source: "google" });
          else if (v === "system") onChange({ family: "system-ui", source: "system" });
          else {
            const [source, family] = v.split(":");
            onChange({ family, source: source as FontChoice["source"] });
          }
        }}
      />
      <div className="-mt-1 text-xs text-foreground-muted">{description}</div>
      {custom && <Input label="Google font family" value={value.family} placeholder="e.g. Albert Sans" description="Exact name as on fonts.google.com" onChange={(v) => onChange({ family: v, source: "google" })} />}
      <div className="rounded-lg border border-border bg-foreground/[0.03] px-4 py-3 text-lg text-foreground" style={{ fontFamily: value.source === "system" ? "system-ui" : `"${value.family}", sans-serif` }}>
        The quick brown fox jumps over the lazy dog · 0123456789
      </div>
    </div>
  );
}

/** A theme colour with the Dem UI GranularColorPicker (palette, custom hex, opacity). Empty = theme default. */
function ColorField({ label, value, fallback, onChange }: { label: string; value?: string; fallback: string; onChange: (v: string | undefined) => void }) {
  const shown = value ?? fallback;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <GranularColorPicker label={label} palette={PALETTE} value={colorClasses(shown)} onChange={(next) => onChange(colorFromClasses(next, shown))} />
      <div className="flex items-center justify-between gap-2 text-xs text-foreground-muted">
        <span className="font-mono">{value ? value : `${fallback} · default`}</span>
        {value && (
          <button type="button" className="hover:text-foreground" onClick={() => onChange(undefined)}>
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

export function AppearanceSettings() {
  const { saved, setPreview, reload } = useAppearance();
  const [a, setA] = useState<Appearance>(saved);
  const act = useAction();
  useEffect(() => setA(saved), [saved]);
  // Live preview while editing; leaving the tab drops unsaved changes.
  useEffect(() => {
    const valid = Object.values(a.colors).every((c) => !c || /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c));
    if (valid) setPreview(a);
  }, [a]);
  useEffect(() => () => setPreview(null), []);
  const dirty = JSON.stringify(a) !== JSON.stringify(saved);

  const setColor = (k: ColorKey, v?: string) => setA((x) => ({ ...x, colors: { ...x.colors, [k]: v } }));
  const save = async () => {
    const colors = Object.fromEntries(Object.entries(a.colors).filter(([, v]) => v));
    if (await act(() => api.put("/system/appearance", { ...a, colors }), "Appearance saved")) await reload();
  };

  return (
    <div className="flex flex-col gap-6">
      <Panel
        title="Fonts"
        subtitle="Google fonts are loaded from fonts.googleapis.com by each admin's browser; bundled and system fonts need no download."
        actions={
          <div className="flex gap-2">
            {dirty && <Badge size="sm" variant="warning">Unsaved · previewing</Badge>}
            <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save} disabled={!dirty}>Save</Button>
          </div>
        }
      >
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <FontPicker label="Primary font" description="Body text, buttons, inputs, tables" value={a.primaryFont} onChange={(f) => setA({ ...a, primaryFont: f })} />
          <FontPicker label="Secondary font" description="Headings and titles" value={a.secondaryFont} onChange={(f) => setA({ ...a, secondaryFont: f })} />
        </div>
      </Panel>

      <Panel
        title="Colors"
        subtitle="Empty fields keep the Dark Glass value. Text on filled buttons and badges picks black or white automatically for contrast."
        actions={
          <Button size="sm" variant="ghost" icon={<RotateCcw className="h-4 w-4" />} onClick={() => setA({ ...a, colors: {}, glow: DEFAULT_APPEARANCE.glow, background: "" })}>
            Reset colors
          </Button>
        }
      >
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                onClick={() => setA({ ...a, colors: p.colors, glow: { ...a.glow, colors: p.glow } })}
                className="flex items-center gap-2 rounded-full border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:border-border-strong"
              >
                <span className="h-3 w-3 rounded-full" style={{ background: p.colors.accent ?? GLASS_COLORS.accent }} />
                {p.name}
              </button>
            ))}
          </div>
          <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {COLOR_KEYS.map((k) => (
              <ColorField key={k} label={COLOR_LABEL[k]} value={a.colors[k]} fallback={GLASS_COLORS[k]} onChange={(v) => setColor(k, v)} />
            ))}
          </div>
        </div>
      </Panel>

      <Panel title="Background and shape" subtitle="Page background (solid or gradient), the blurred glow on top of it, and how round the corners are">
        <div className="flex flex-col gap-5">
          <div className="grid items-start gap-4 sm:grid-cols-3 mb-4">
            <div className="flex min-w-0 flex-col gap-1.5">
              <GranularBgColorPicker label="Page background" palette={PALETTE} themeMode="dark" value={a.background} onChange={(v) => setA({ ...a, background: v })} />
              <div className="flex items-center justify-between gap-2 text-xs text-foreground-muted">
                <span>{a.background ? (/bg-(linear|gradient)-to/.test(a.background) ? "Gradient" : "Solid colour") : "Theme background"}</span>
                {a.background && (
                  <button type="button" className="hover:text-foreground" onClick={() => setA({ ...a, background: "" })}>
                    Reset
                  </button>
                )}
              </div>
            </div>
            <Select
              label="Corners"
              value={a.radius}
              options={[
                { value: "sharp", label: "Sharp" },
                { value: "default", label: "Default" },
                { value: "rounded", label: "Rounded" },
              ]}
              onChange={(v) => setA({ ...a, radius: v as Appearance["radius"] })}
            />
            {/* Laid out like the fields beside it: label, a control-high row, a helper line. */}
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">Stingray</span>
              <div className="flex h-(--ui-control-md) items-center rounded-control border border-border bg-white/[0.02] px-3">
                <Switch size="sm" checked={a.animateStingray !== false} onChange={(v) => setA({ ...a, animateStingray: v })} label="Animate on save and load" />
              </div>
            </div>
          </div>
          <Switch checked={a.glow.enabled} onChange={(v) => setA({ ...a, glow: { ...a.glow, enabled: v } })} label="Background glow" />
          {a.glow.enabled && (
            <>
              <p className="-mt-3 text-xs text-foreground-muted">Each colour's opacity sets how strong its glow is.</p>
              <div className="grid items-start gap-4 sm:grid-cols-3">
                {a.glow.colors.map((c, i) => (
                  <ColorField
                    key={i}
                    label={["Top left", "Top right", "Bottom"][i]}
                    value={c}
                    fallback={DEFAULT_APPEARANCE.glow.colors[i]}
                    onChange={(v) => {
                      const colors = [...a.glow.colors] as Appearance["glow"]["colors"];
                      colors[i] = v ?? DEFAULT_APPEARANCE.glow.colors[i];
                      setA({ ...a, glow: { ...a.glow, colors } });
                    }}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </Panel>

      <Panel title="Preview" subtitle="The whole admin already shows your changes; save to keep them">
        <div className="flex flex-wrap items-center gap-3">
          <Button>Primary</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="outline">Outline</Button>
          <Button variant="danger">Danger</Button>
          <Badge variant="primary">accent</Badge>
          <Badge variant="success">success</Badge>
          <Badge variant="warning">warning</Badge>
          <Badge variant="danger">danger</Badge>
        </div>
      </Panel>
    </div>
  );
}
