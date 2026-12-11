import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "stingray-cms";

/** The engine's own folder: found from this file, so it is the same from source (tsx), from dist/ and from node_modules, whatever the cwd. */
function findPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        if (JSON.parse(readFileSync(manifest, "utf8")).name === PACKAGE_NAME) return dir;
      } catch {
        // unreadable manifest: keep climbing
      }
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`[stingray] cannot find the ${PACKAGE_NAME} package root from ${fileURLToPath(import.meta.url)}`);
    dir = parent;
  }
}

export const PACKAGE_ROOT = findPackageRoot();
/** The built admin panel, shipped inside the package. */
export const ADMIN_DIST = join(PACKAGE_ROOT, "web", "dist");
