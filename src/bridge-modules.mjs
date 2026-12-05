import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TOOL_ROOT = path.resolve(__dirname, "..");

/**
 * Locate `deti-bridge-extension` either via `DETI_BRIDGE_DIR`, inside the parent workspace
 * (`../../deti-bridge-extension`), or as a sibling clone (`../deti-bridge-extension`).
 */
export function resolveDetiBridgeDir() {
  const candidates = [
    process.env.DETI_BRIDGE_DIR?.trim(),
    path.resolve(TOOL_ROOT, "..", "..", "deti-bridge-extension"),
    path.resolve(TOOL_ROOT, "..", "deti-bridge-extension"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "local-deti.js")) && fs.existsSync(path.join(dir, "session-seal.js"))) {
      return dir;
    }
  }

  throw new Error(
    "Cannot find 'deti-bridge-extension' (expected ../deti-bridge-extension or DETI_BRIDGE_DIR). Clone https://github.com/opendeti/deti-bridge-extension next to this repo or set DETI_BRIDGE_DIR.",
  );
}

export const DETI_BRIDGE_DIR = resolveDetiBridgeDir();

const [localDeti, sessionSeal, sites] = await Promise.all([
  import(pathToFileURL(path.join(DETI_BRIDGE_DIR, "local-deti.js")).href),
  import(pathToFileURL(path.join(DETI_BRIDGE_DIR, "session-seal.js")).href),
  import(pathToFileURL(path.join(DETI_BRIDGE_DIR, "sites.js")).href),
]);

export const {
  DEFAULT_DETI_BASE,
  findLocalDeti,
  normalizeDetiBase,
  SESSION_KEY_PATH,
  SESSION_PATH,
} = localDeti;

export const {
  KEY_PREFIX,
  SESSION_PREFIX,
  parseDetiKey,
  sealSession,
} = sessionSeal;

export const {
  cookiesForSite,
  SITES,
} = sites;
