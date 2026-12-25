import { Box, Text } from "@dem-ui/core/base";
import { useId } from "react";

/** Stingray silhouette, in a 32×32 box. Shared by the React logo and the PNG export script. */
export const LOGO_PATH = "M16 4 C8 10 3 14 2 17 C8 17 12 19 16 28 C20 19 24 17 30 17 C29 14 24 10 16 4Z";
export const LOGO_COLORS = { from: "#a5b4fc", to: "#f472b6" };

export interface LogoMarkProps {
  /** Width and height of the mark: a number (px) or any CSS length. */
  size?: number | string;
  /** Gradient start (top left). */
  from?: string;
  /** Gradient end (bottom right). */
  to?: string;
  /** Solid fill; overrides the gradient (e.g. "currentColor" to follow the text color). */
  color?: string;
  className?: string;
  title?: string;
  /** Turns the mark (degrees, clockwise), with a springy transition. */
  rotate?: number;
}

export function LogoMark({ size = 28, from = LOGO_COLORS.from, to = LOGO_COLORS.to, color, className, title, rotate }: LogoMarkProps) {
  // Unique per instance: two logos on one page must not share (or override) a gradient id.
  const gradientId = `sr-logo-${useId().replace(/:/g, "")}`;
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      className={className}
      style={rotate !== undefined ? { transform: `rotate(${rotate}deg)`, transition: "transform 700ms cubic-bezier(0.34, 1.4, 0.64, 1)" } : undefined} role={title ? "img" : undefined} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      {!color && (
        <defs>
          <linearGradient id={gradientId} x1="0" x2="1" y1="0" y2="1">
            <stop offset="0" stopColor={from} />
            <stop offset="1" stopColor={to} />
          </linearGradient>
        </defs>
      )}
      <path d={LOGO_PATH} fill={color ?? `url(#${gradientId})`} />
    </svg>
  );
}

export interface LogoProps extends LogoMarkProps {
  /** Show the "Stingray" wordmark next to the mark. */
  wordmark?: boolean;
  /** Wordmark color; defaults to the theme foreground. */
  textColor?: string;
  /** Wordmark font size; defaults to 15px. */
  textSize?: number | string;
}

export function Logo({ wordmark = true, textColor, textSize = 15, className, ...mark }: LogoProps) {
  return (
    <Box className={`flex items-center gap-2.5 ${className ?? ""}`}>
      <LogoMark {...mark} />
      {wordmark && (
        <Text weight="semibold" className="font-display tracking-tight text-foreground" style={{ fontSize: textSize, color: textColor }}>
          Stingray
        </Text>
      )}
    </Box>
  );
}
