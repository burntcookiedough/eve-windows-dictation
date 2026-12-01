// Drop-in replacements for Date/Number toLocale*String calls on render paths.
//
// A toLocale*String call with explicit locales or options builds a new ICU
// formatter every time (about 0.3 ms per date in Chromium). Views that format a
// value per heatmap cell, chart point or history row paid that once per item on
// every render. These helpers reuse one formatter per locale/options pair and
// return exactly what the native call would return in the current zone.

type Locale = string | undefined;

const DATE_FIELDS = ['weekday', 'era', 'year', 'month', 'day'] as const;
const TIME_FIELDS = ['dayPeriod', 'hour', 'minute', 'second', 'fractionalSecondDigits'] as const;
const DATE_DEFAULTS: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' };
const TIME_DEFAULTS: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: 'numeric', second: 'numeric' };

const dateFormats = new Map<string, Intl.DateTimeFormat>();
const numberFormats = new Map<string, Intl.NumberFormat>();

function hasAny(options: Intl.DateTimeFormatOptions, fields: readonly string[]): boolean {
  return fields.some((field) => options[field as keyof Intl.DateTimeFormatOptions] !== undefined);
}

// Mirrors ECMA-402 ToDateTimeOptions for the three Date.prototype methods.
function withDefaults(options: Intl.DateTimeFormatOptions, required: 'date' | 'time' | 'any', defaults: 'date' | 'time' | 'all'): Intl.DateTimeFormatOptions {
  if (options.dateStyle !== undefined || options.timeStyle !== undefined) return options;
  const needDefaults = required === 'date'
    ? !hasAny(options, DATE_FIELDS)
    : required === 'time'
      ? !hasAny(options, TIME_FIELDS)
      : !hasAny(options, DATE_FIELDS) && !hasAny(options, TIME_FIELDS);
  if (!needDefaults) return options;
  return {
    ...options,
    ...(defaults === 'date' || defaults === 'all' ? DATE_DEFAULTS : {}),
    ...(defaults === 'time' || defaults === 'all' ? TIME_DEFAULTS : {}),
  };
}

// ECMAScript's Date range; the native methods return 'Invalid Date' outside it.
const MAX_TIME = 8.64e15;

type DateMethod = 'toLocaleDateString' | 'toLocaleTimeString' | 'toLocaleString';

// An undefined locale means the runtime default, which follows the renderer
// locale (Chromium derives the 12/24-hour cycle from it). The key includes the
// current navigator.language so a runtime locale change never reuses a
// formatter built for the old one.
function localeKey(locale: Locale): string {
  if (locale !== undefined) return `=${locale}`;
  return `default:${typeof navigator === 'undefined' ? '' : navigator.language ?? ''}`;
}

function dateFormat(locale: Locale, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${localeKey(locale)}\u0000${JSON.stringify(options)}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options);
    dateFormats.set(key, format);
  }
  return format;
}

function showsZoneName(options: Intl.DateTimeFormatOptions): boolean {
  return options.timeZoneName !== undefined || options.timeStyle === 'long' || options.timeStyle === 'full';
}

// A cached formatter would keep the time zone that was current when it was
// built. Instead the cached formatters are pinned to UTC and receive the local
// wall-clock instant: Date#getTimezoneOffset always follows the current system
// zone, including DST and a zone change while Eve runs, so no zone needs to be
// part of the cache key. Output that names the zone (timeZoneName, or
// timeStyle long/full) cannot be pinned to UTC, so it goes to the native
// method; callers that name a zone are formatted in it.
function formatDateValue(
  value: Date | number,
  locale: Locale,
  rawOptions: Intl.DateTimeFormatOptions,
  method: DateMethod,
  options: Intl.DateTimeFormatOptions,
): string {
  const time = typeof value === 'number' ? value : value.getTime();
  if (!Number.isFinite(time) || Math.abs(time) > MAX_TIME) return 'Invalid Date';
  if (showsZoneName(options)) return new Date(time)[method](locale, rawOptions);
  if (options.timeZone !== undefined) return dateFormat(locale, options).format(time);
  const wallClock = time - new Date(time).getTimezoneOffset() * 60_000;
  if (Math.abs(wallClock) > MAX_TIME) return new Date(time)[method](locale, rawOptions);
  return dateFormat(locale, { ...options, timeZone: 'UTC' }).format(wallClock);
}

/** Same result as `new Date(value).toLocaleDateString(locale, options)`. */
export function localeDate(value: Date | number, locale?: Locale, options: Intl.DateTimeFormatOptions = {}): string {
  return formatDateValue(value, locale, options, 'toLocaleDateString', withDefaults(options, 'date', 'date'));
}

/** Same result as `new Date(value).toLocaleTimeString(locale, options)`. */
export function localeTime(value: Date | number, locale?: Locale, options: Intl.DateTimeFormatOptions = {}): string {
  return formatDateValue(value, locale, options, 'toLocaleTimeString', withDefaults(options, 'time', 'time'));
}

/** Same result as `new Date(value).toLocaleString(locale, options)`. */
export function localeDateTime(value: Date | number, locale?: Locale, options: Intl.DateTimeFormatOptions = {}): string {
  return formatDateValue(value, locale, options, 'toLocaleString', withDefaults(options, 'any', 'all'));
}

/** Same result as `value.toLocaleString(locale, options)` for a number. */
export function localeNumber(value: number, locale?: Locale, options: Intl.NumberFormatOptions = {}): string {
  const key = `${localeKey(locale)}\u0000${JSON.stringify(options)}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, options);
    numberFormats.set(key, format);
  }
  return format.format(value);
}
