import { describe, expect, test } from 'bun:test';
import { localeDate, localeDateTime, localeNumber, localeTime } from '../src/renderer/app/locale-format';

const dates = [
  new Date(2026, 0, 1, 0, 0, 0),
  new Date(2026, 11, 1, 13, 5, 9),
  new Date(1999, 6, 31, 23, 59, 59),
];
const locales = [undefined, 'en-US', 'en-GB'];
// Bun's Intl keeps the first default time zone it sees even when another test
// file changes process.env.TZ, so these option comparisons pin a zone on both
// sides; the default-zone path has its own test below.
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

  test('follows DST boundaries and a time-zone change in the default zone', () => {
    const original = process.env.TZ;
    // Each side of the 2026 New York and London DST changes, plus winter and summer.
    const instants = [
      Date.UTC(2026, 0, 15, 12), Date.UTC(2026, 6, 15, 12),
      Date.UTC(2026, 2, 8, 6, 59), Date.UTC(2026, 2, 8, 7, 1),
      Date.UTC(2026, 2, 29, 0, 59), Date.UTC(2026, 2, 29, 1, 1),
      Date.UTC(2026, 10, 1, 5, 59), Date.UTC(2026, 10, 1, 6, 1),
    ];
    const options: Intl.DateTimeFormatOptions[] = [
      { month: 'short', day: 'numeric' },
      { hour: '2-digit', minute: '2-digit' },
      { weekday: 'long', month: 'short', day: 'numeric' },
    ];
    try {
      // The same cache serves every zone, so a formatter built in one zone
      // must not leak into the next. London in July and Paris in January share
      // UTC+1, which an offset-keyed cache would confuse.
      for (const zone of ['America/New_York', 'Europe/London', 'Europe/Paris', 'Asia/Kolkata', 'Australia/Lord_Howe', 'America/New_York']) {
        process.env.TZ = zone;
        for (const instant of instants) {
          const date = new Date(instant);
          for (const option of options) {
            expect(localeDate(instant, 'en-US', option), `${zone} ${date.toISOString()}`).toBe(date.toLocaleDateString('en-US', option));
            expect(localeTime(instant, 'en-GB', option), `${zone} ${date.toISOString()}`).toBe(date.toLocaleTimeString('en-GB', option));
          }
          // Bun's argument-less toLocaleString() keeps its first zone, so the
          // reference names a locale.
          expect(localeDateTime(instant, 'en-GB'), `${zone} ${date.toISOString()}`).toBe(date.toLocaleString('en-GB'));
        }
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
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
