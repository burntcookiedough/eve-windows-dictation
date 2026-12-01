import { describe, expect, test } from 'bun:test';
import { localeDate, localeDateTime, localeNumber, localeTime } from '../src/renderer/app/locale-format';

const dates = [
  new Date(2026, 0, 1, 0, 0, 0),
  new Date(2026, 11, 1, 13, 5, 9),
  new Date(1999, 6, 31, 23, 59, 59),
];
const locales = [undefined, 'en-US', 'en-GB'];
// Bun's Intl keeps the first default time zone it sees even when another test
// file changes process.env.TZ, so the comparisons pin a zone on both sides.
const zone = { timeZone: 'Asia/Kolkata' } as const;
const dateOptions: Intl.DateTimeFormatOptions[] = [
  {},
  { month: 'short' },
  { month: 'short', day: 'numeric' },
  { weekday: 'short', month: 'short', day: 'numeric' },
  { weekday: 'long', month: 'short', day: 'numeric' },
  { month: 'short', day: 'numeric', year: 'numeric' },
  { hour: '2-digit', minute: '2-digit' },
  { hour12: false },
  { dateStyle: 'medium' },
];

describe('cached locale formatting', () => {
  test('matches the native Date toLocale*String results', () => {
    for (const date of dates) {
      for (const locale of locales) {
        for (const unzoned of dateOptions) {
          const options = { ...unzoned, ...zone };
          expect(localeDate(date, locale, options)).toBe(date.toLocaleDateString(locale, options));
          expect(localeDate(date.getTime(), locale, options)).toBe(date.toLocaleDateString(locale, options));
          // Native toLocaleTimeString rejects dateStyle; no caller passes it.
          if (!options.dateStyle) expect(localeTime(date, locale, options)).toBe(date.toLocaleTimeString(locale, options));
          expect(localeDateTime(date, locale, options)).toBe(date.toLocaleString(locale, options));
        }
      }
    }
    expect(localeDateTime(dates[1]!, undefined, zone)).toBe(dates[1]!.toLocaleString(undefined, zone));
  });

  test('matches the native results for invalid dates instead of throwing', () => {
    const invalid = new Date(Number.NaN);
    expect(localeDate(invalid, 'en-US', { month: 'short' })).toBe(invalid.toLocaleDateString('en-US', { month: 'short' }));
    expect(localeDateTime(Number.NaN)).toBe(invalid.toLocaleString());
    expect(localeTime(invalid)).toBe(invalid.toLocaleTimeString());
  });

  test('matches the native Number toLocaleString results', () => {
    for (const value of [0, 0.25, 7, 1234, 1234567.891, -42]) {
      for (const locale of locales) {
        expect(localeNumber(value, locale)).toBe(value.toLocaleString(locale));
        expect(localeNumber(value, locale, { maximumFractionDigits: 1 })).toBe(value.toLocaleString(locale, { maximumFractionDigits: 1 }));
      }
    }
  });
});
