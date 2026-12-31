import { describe, expect, it } from 'vitest';
import { setLang, t } from '../src/i18n';
import { en } from '../src/i18n/en';

// Every text the sources hand to t(), found the way a translator would look for them.
const sources = import.meta.glob<string>(['../src/**/*.ts', '../src/**/*.tsx', '!../src/i18n/**'], { query: '?raw', import: 'default', eager: true });
const used = new Set<string>();
for (const text of Object.values(sources)) {
  for (const found of text.matchAll(/(?<![\w.])t\(\s*'((?:[^'\\]|\\.)*)'/g)) used.add(found[1]!.replace(/\\(.)/g, (_, char: string) => (char === 'n' ? '\n' : char)));
}
const names = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((found) => found[1]!).sort();

describe('the English text', () => {
  it('covers everything the app says', () => {
    expect(used.size).toBeGreaterThan(300);
    expect([...used].filter((text) => !(text in en))).toEqual([]);
  });
  it('holds nothing the app no longer says', () => {
    expect(Object.keys(en).filter((text) => !used.has(text))).toEqual([]);
  });
  it('fills in the same values as the Chinese text', () => {
    expect(Object.entries(en).filter(([text, english]) => names(text).join() !== names(english).join()).map(([text]) => text)).toEqual([]);
  });
  it('leaves no Chinese behind', () => {
    expect(Object.values(en).filter((english) => /[\u3400-\u9fff]/.test(english))).toEqual([]);
  });
  it('is what t() answers with once English is chosen', () => {
    setLang('en');
    try {
      expect(t('设置')).toBe(en['设置']);
      expect(t('{bytes} / 26 字节，一个汉字占 3 字节', { bytes: 5 })).toContain('5 of 26');
      // A condition that did not hold leaves nothing, as in JSX.
      expect(t('{a}', { a: false })).toBe('');
    } finally {
      setLang('zh');
    }
  });
});
