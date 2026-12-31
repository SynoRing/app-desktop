// The app's languages. The Chinese text in the sources is both what is shown in Chinese and the key the other
// languages are looked up by (./en.ts); test/i18n.test.ts checks that no key is left without a translation.
// The language is settled once, as the page loads: a change saves the choice and loads the page again, so that
// text built ahead of time (tables of names at the top of a file) is in the new language too.
import { LANGUAGE, load, save } from '../persist';
import { en } from './en';

export type Lang = 'zh' | 'en';
/** What the person chose: one language, or whatever the system is set to. */
export type LangChoice = Lang | 'system';

/** Each language under its own name, as someone looking for it would read it. */
export const LANGS: ReadonlyArray<{ id: Lang; name: string }> = [
  { id: 'en', name: 'English' },
  { id: 'zh', name: '简体中文' },
];
const TABLES: Record<Lang, Readonly<Record<string, string>> | null> = { zh: null, en };

/** The first of the system's languages that the app has; English when it has none of them. */
export function systemLang(): Lang {
  const wanted = typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of wanted) {
    const base = String(tag).toLowerCase().split('-')[0];
    const found = LANGS.find((one) => one.id === base);
    if (found) return found.id;
  }
  return 'en';
}

/** English is the app's main language: it is what shows until the person picks another in the settings. */
export function langChoice(): LangChoice {
  const saved = load<string>(LANGUAGE, 'en');
  return saved === 'system' || LANGS.some((one) => one.id === saved) ? (saved as LangChoice) : 'en';
}

const resolve = (choice: LangChoice): Lang => (choice === 'system' ? systemLang() : choice);
let lang = resolve(langChoice());
const HTML_LANG: Record<Lang, string> = { zh: 'zh-CN', en: 'en' };
if (typeof document !== 'undefined') document.documentElement.lang = HTML_LANG[lang];

export const currentLang = (): Lang => lang;

/** Save the choice; when that changes the language shown, the page loads again in it. */
export function chooseLang(choice: LangChoice): void {
  save(LANGUAGE, choice);
  if (resolve(choice) !== lang) location.reload();
}

/** For tests: the language from here on. Text built before the call stays as it was. */
export function setLang(next: Lang): void {
  lang = next;
}

type Value = string | number | boolean | null | undefined;
// As in JSX, a condition that did not hold leaves nothing behind.
const shown = (value: Value): string => (value === false || value === true || value == null ? '' : String(value));

/** `text` in the current language, with each {name} replaced by its value. */
export function t(text: string, values?: Record<string, Value>): string {
  const found = TABLES[lang]?.[text] ?? text;
  if (!values) return found;
  return found.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? shown(values[name]) : whole));
}
