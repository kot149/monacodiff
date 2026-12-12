import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VIEW_SETTINGS, THEMES, type ViewSettings } from '../shared/types.ts';

export interface Settings {
  view: ViewSettings;
  /** Local clones by `host/owner/repo`, used to fetch pull requests without a cache clone. */
  clones: Record<string, string>;
}

export function settingsPath(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'monacodiff', 'settings.json');
}

export async function loadSettings(): Promise<Settings> {
  let raw: Partial<Settings> = {};
  try {
    raw = JSON.parse(await readFile(settingsPath(), 'utf8'));
  } catch {
    // Missing or unreadable file: start from the defaults.
  }
  return {
    view: { ...DEFAULT_VIEW_SETTINGS, ...sanitizeView(raw.view ?? {}) },
    clones: raw.clones && typeof raw.clones === 'object' ? { ...raw.clones } : {},
  };
}

/** Serialize the entire read-modify-write across requests and running instances. */
export async function updateSettings(mutate: (s: Settings) => void): Promise<Settings> {
  const file = settingsPath();
  await mkdir(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = performance.now() + 1000;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (performance.now() >= deadline) {
        throw new Error(`Settings locked at ${lock}. Stop all monacodiff instances before checking for a stale lock.`, {
          cause: err,
        });
      }
      await Bun.sleep(10);
    }
  }
  try {
    const settings = await loadSettings();
    mutate(settings);
    const tmp = path.join(lock, 'settings.json');
    await writeFile(tmp, JSON.stringify(settings, null, 2) + '\n');
    await rename(tmp, file);
    return settings;
  } finally {
    await rm(lock, { recursive: true });
  }
}

/** Keeps only known keys with the expected types. */
export function sanitizeView(input: unknown): Partial<ViewSettings> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, def] of Object.entries(DEFAULT_VIEW_SETTINGS)) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === typeof def && (typeof value !== 'number' || Number.isFinite(value))) out[key] = value;
  }
  if (!(THEMES as readonly unknown[]).includes(out.theme)) delete out.theme;
  return out as Partial<ViewSettings>;
}
