import { Box, Text } from "@dem-ui/core/base";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { onLoadingChange } from "../lib/api";
import { useAppearance } from "../lib/appearance";
import { LOGO_COLORS } from "./Logo";

/**
 * The decorative manta in the bottom-right corner of every admin page: low opacity, just above the
 * page background. While a request is in flight it brightens and flaps its wings.
 *
 * The wings are not a CSS transform: the silhouette (the logo path, 32×32 box) is rebuilt every frame
 * from a few moving points. Wing tips rise and fall, the trailing edge follows with a lag and the tail
 * sways, so the beat travels along the body like a real ray. The amplitude eases in and out, so it
 * starts and settles smoothly instead of snapping.
 */

/** Snout to the left (270°) raised by 20°. */
export const MANTA_ROTATION = -70;

const f1 = (n: number) => n.toFixed(2);

/** The logo path with the wings at beat `p` (radians) and amplitude `a` (0 = the logo at rest). */
export function mantaPath(p: number, a: number) {
  const lead = Math.sin(p) * a; // leading edge and tips
  const trail = Math.sin(p - 0.9) * a; // trailing edge, lagging
  const tipY = 17 - 5.5 * lead;
  const tipIn = 1.8 * Math.abs(lead); // raised tips look shorter (foreshortening)
  const tail = 16 + 0.9 * Math.sin(p - 1.8) * a;
  const L = {
    tip: [2 + tipIn, tipY],
    c1: [8, 10 - 2 * lead],
    c2: [3 + tipIn * 0.6, 14 - 5 * lead],
    t1: [8, 17 - 4.5 * trail],
    t2: [12, 19 - 1.8 * trail],
  };
  const m = ([x, y]: number[]) => [32 - x, y]; // mirror for the right wing
  const pt = ([x, y]: number[]) => `${f1(x)} ${f1(y)}`;
  return [
    `M16 4`,
    `C${pt(L.c1)} ${pt(L.c2)} ${pt(L.tip)}`,
    `C${pt(L.t1)} ${pt(L.t2)} ${f1(tail)} 28`,
    `C${pt(m(L.t2))} ${pt(m(L.t1))} ${pt(m(L.tip))}`,
    `C${pt(m(L.c2))} ${pt(m(L.c1))} 16 4Z`,
  ].join(" ");
}

function useBusy(minMs = 900) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let since = 0;
    let off: ReturnType<typeof setTimeout> | undefined;
    return onLoadingChange((n) => {
      if (n > 0) {
        clearTimeout(off);
        if (!since) since = Date.now();
        setBusy(true);
      } else {
        // Stay on for at least one full beat, so a fast request still shows a flap.
        off = setTimeout(() => {
          since = 0;
          setBusy(false);
        }, Math.max(0, minMs - (Date.now() - since)));
      }
    });
  }, [minMs]);
  return busy;
}

export function MantaOverlay() {
  // Appearance → "Animate stingray" off: the manta stays still and dim during saves and loads.
  const animate = useAppearance().active.animateStingray !== false;
  const loading = useBusy();
  const busy = animate && loading;
  const pathRef = useRef<SVGPathElement>(null);
  const gid = `manta-${useId().replace(/:/g, "")}`;

  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    let raf = 0;
    let last = performance.now();
    let phase = 0;
    let amp = Number(pathRef.current?.dataset.amp ?? 0);
    const tick = (t: number) => {
      const dt = Math.min(t - last, 50) / 1000;
      last = t;
      const target = busy ? 1 : 0;
      amp += (target - amp) * Math.min(1, dt * (busy ? 3 : 2)); // ease in, settle slower
      phase += dt * Math.PI * 2 * 0.85; // ~0.85 beats per second: slow, heavy wings
      if (pathRef.current) {
        pathRef.current.setAttribute("d", mantaPath(phase, amp));
        pathRef.current.dataset.amp = String(amp);
      }
      if (busy || amp > 0.004) raf = requestAnimationFrame(tick);
      else pathRef.current?.setAttribute("d", mantaPath(0, 0));
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [busy]);

  return (
    <Box
      aria-hidden="true"
      className="pointer-events-none fixed -right-24 -bottom-28 -z-10 h-[34rem] w-[34rem] transition-[opacity,filter] duration-700 ease-out max-sm:h-80 max-sm:w-80"
      style={{
        opacity: busy ? 0.34 : 0.1,
        filter: busy ? "drop-shadow(0 0 40px var(--ui-accent)) brightness(1.35) saturate(1.2)" : "drop-shadow(0 0 0 transparent)",
        transform: `rotate(${MANTA_ROTATION}deg)`,
      }}
    >
      <svg viewBox="0 0 32 32" className="h-full w-full overflow-visible">
        <defs>
          <linearGradient id={gid} x1="0" x2="1" y1="0" y2="1">
            <stop offset="0" stopColor={LOGO_COLORS.from} />
            <stop offset="1" stopColor={LOGO_COLORS.to} />
          </linearGradient>
        </defs>
        <path ref={pathRef} d={mantaPath(0, 0)} fill={`url(#${gid})`} />
        {/* Where the snout is on screen: the sidebar logo turns towards it. */}
        <circle data-manta-snout cx="16" cy="4" r="0.01" fill="none" />
      </svg>
    </Box>
  );
}

/** Wraps the sidebar logo: on hover its snout turns to face the big manta's snout. */
export function FacingLogo({ children }: { children: (rotation: number) => ReactNode }) {
  const [rotation, setRotation] = useState(0);
  const ref = useRef<HTMLSpanElement>(null);
  const face = () => {
    const mark = ref.current?.querySelector("svg")?.getBoundingClientRect();
    const snout = document.querySelector("[data-manta-snout]")?.getBoundingClientRect();
    if (!mark || !snout) return;
    const dx = snout.left + snout.width / 2 - (mark.left + mark.width / 2);
    const dy = snout.top + snout.height / 2 - (mark.top + mark.height / 2);
    // The mark's snout points up (-90°): rotate so "up" becomes the direction of the target.
    setRotation((Math.atan2(dy, dx) * 180) / Math.PI + 90);
  };
  return (
    <Text ref={ref} className="inline-flex" onMouseEnter={face} onMouseLeave={() => setRotation(0)} onFocus={face} onBlur={() => setRotation(0)}>
      {children(rotation)}
    </Text>
  );
}
