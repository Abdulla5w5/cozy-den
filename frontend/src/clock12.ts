/**
 * Staff read the 12-hour clock: "19:00" → "7:00 PM", "00:30" → "12:30 AM"
 * (Arabic: "7:00 م", "12:30 ص"). Only for showing a time; every value the
 * pages send and compare stays "HH:MM". The language is the one the page is
 * shown in.
 */
let clockLang: 'en' | 'ar' = 'en';
/** Set by the language provider as it renders, so a switch shows at once. */
export function setClockLang(lang: 'en' | 'ar') {
  clockLang = lang;
}

export function clock12FromMinutes(min: number): string {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const ar = clockLang === 'ar';
  const half = h < 12 ? (ar ? 'ص' : 'AM') : ar ? 'م' : 'PM';
  return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${half}`;
}

/** "HH:MM" on the 12-hour clock; anything else is shown as it is. */
export function clock12(hhmm: string | null | undefined): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return hhmm ?? '';
  return clock12FromMinutes(Number(m[1]) * 60 + Number(m[2]));
}
