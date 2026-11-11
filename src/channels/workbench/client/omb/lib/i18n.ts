// Adapted from OpenMausBot src/lib/i18n.ts and src/locales/index.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import ombEn from "../locales/en.json";
import ombZh from "../locales/zh.json";
import wbEn from "../../locales/en.json";
import wbZh from "../../locales/zh.json";

const en = { ...ombEn, ...wbEn };
export type LocaleKey = keyof typeof en;
export type Locale = "zh" | "en";

const packs: Readonly<Record<Locale, Readonly<Record<LocaleKey, string>>>> = {
  en,
  zh: { ...ombZh, ...wbZh },
};

const DOCUMENT_LANGUAGE: Readonly<Record<Locale, string>> = { zh: "zh-CN", en: "en" };

/** Chinese unless the browser asks for English. */
export function resolveLocale(tag: string | undefined): Locale {
  return tag !== undefined && /^en(?:[-_]|$)/iu.test(tag) ? "en" : "zh";
}

let active: Locale = "zh";

/** Shows the language for `tag` and returns the locale that took effect. */
export function setLocale(tag: string | undefined): Locale {
  active = resolveLocale(tag);
  const root = typeof document === "undefined" ? undefined : document.documentElement;
  if (root) root.lang = DOCUMENT_LANGUAGE[active];
  return active;
}

/** React cannot see the module variable t() reads, so memoized subtrees take this as a prop. */
export function activeLocale(): Locale {
  return active;
}

export function t(key: LocaleKey, params?: Record<string, string | number>): string {
  const template = packs[active][key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}
