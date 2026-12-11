// Renders the logo mark to a square PNG: npm run logo -- [size] [from] [to] [out]
// Defaults: 500px, the brand gradient, ./stingray.png. Path and colors come from the React component.
import sharp from "sharp";
import { LOGO_COLORS, LOGO_PATH } from "../web/src/components/Logo.tsx";

const [size = "500", from = LOGO_COLORS.from, to = LOGO_COLORS.to, out = "stingray.png"] = process.argv.slice(2);
const px = Number(size);
if (!Number.isInteger(px) || px < 16 || px > 4096) throw new Error("size must be an integer between 16 and 4096");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${px}" height="${px}">
  <defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>
  <path d="${LOGO_PATH}" fill="url(#g)"/>
</svg>`;

await sharp(Buffer.from(svg), { density: Math.max(72, (72 * px) / 32) }).resize(px, px).png().toFile(out);
console.log(`wrote ${out} (${px}x${px})`);
