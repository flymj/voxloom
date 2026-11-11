// Adapted from OpenMausBot src/lib/skins.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
export const SKIN_IDS = [
  "midnight",
  "atelier",
  "foundry",
  "lagoon",
  "graphite",
  "linen",
  "dusk",
  "daylight",
  "meadow",
  "pop",
  "halloween",
  "diwali",
  "aurora",
] as const;
export type SkinId = (typeof SKIN_IDS)[number];

export type Skin = {
  id: SkinId;
  name: string;
};

export const SKINS: readonly Skin[] = [
  { id: "midnight", name: "Midnight" },
  { id: "atelier", name: "Atelier" },
  { id: "foundry", name: "Foundry" },
  { id: "lagoon", name: "Lagoon" },
  { id: "graphite", name: "Graphite" },
  { id: "linen", name: "Linen" },
  { id: "dusk", name: "Dusk" },
  { id: "daylight", name: "Daylight" },
  { id: "meadow", name: "Meadow" },
  { id: "pop", name: "Pop" },
  { id: "halloween", name: "Halloween" },
  { id: "diwali", name: "Diwali" },
  { id: "aurora", name: "Aurora" },
];

/** "system" follows the OS between the light and dark skins below; anything else pins one skin. */
export type SkinChoice = SkinId | "system";
export const THEME_SKINS = { light: "daylight", dark: "midnight" } as const satisfies Record<"light" | "dark", SkinId>;

export const DEFAULT_SKIN_CHOICE: SkinChoice = "system";

const KEY = "voxloom.workbench.skin";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function isSkinId(value: unknown): value is SkinId {
  return SKIN_IDS.includes(value as SkinId);
}

function isSkinChoice(value: unknown): value is SkinChoice {
  return value === "system" || isSkinId(value);
}

function systemPrefersDark(): boolean {
  try {
    return typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches;
  } catch {
    return true;
  }
}

export function resolveSkin(choice: SkinChoice, prefersDark = systemPrefersDark()): SkinId {
  if (choice !== "system") return choice;
  return prefersDark ? THEME_SKINS.dark : THEME_SKINS.light;
}

// With storage blocked the localStorage getter itself throws, and `typeof` alone doesn't shield it.
function getStore(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function readSkinChoice(): SkinChoice {
  try {
    const stored = getStore()?.getItem(KEY);
    return isSkinChoice(stored) ? stored : DEFAULT_SKIN_CHOICE;
  } catch {
    return DEFAULT_SKIN_CHOICE;
  }
}

export function readSkin(): SkinId {
  return resolveSkin(readSkinChoice());
}

let followingSystem: { query: MediaQueryList; onChange: () => void } | null = null;
const listeners = new Set<() => void>();

export function subscribeSkin(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function paintSkin(id: SkinId): void {
  document.documentElement.dataset.skin = id;
  for (const listener of listeners) listener();
}

function followSystem(follow: boolean): void {
  if (followingSystem && !follow) {
    followingSystem.query.removeEventListener("change", followingSystem.onChange);
    followingSystem = null;
  }
  if (!follow || followingSystem || typeof matchMedia !== "function") return;
  try {
    const query = matchMedia(DARK_QUERY);
    const onChange = () => paintSkin(resolveSkin("system", query.matches));
    query.addEventListener("change", onChange);
    followingSystem = { query, onChange };
  } catch {
  }
}

/** Paints the stored choice without writing it back; call once before first paint. */
export function initSkin(): SkinChoice {
  const choice = readSkinChoice();
  followSystem(choice === "system");
  paintSkin(resolveSkin(choice));
  return choice;
}

export function applySkinChoice(choice: SkinChoice): void {
  try {
    getStore()?.setItem(KEY, choice);
  } catch {
  }
  followSystem(choice === "system");
  paintSkin(resolveSkin(choice));
}

export function applySkin(id: SkinId): void {
  applySkinChoice(id);
}
