const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/**
 * True for a BCP 47 tag whose primary language is known, excluding `und`.
 *
 * Intl.Locale only checks syntax, so words such as "English" or unassigned codes such as "zz"
 * would pass. Requiring a display name for the primary subtag keeps only known languages.
 */
export function isKnownLanguage(language: string): boolean {
  try {
    const primaryLanguage = new Intl.Locale(language).language;
    return primaryLanguage !== 'und' && languageNames.of(primaryLanguage) !== undefined;
  } catch {
    return false;
  }
}

/**
 * True for `und` or a known language tag written in canonical BCP 47 form (`fr-CA`, not
 * `fr-ca`), so that equal languages are always stored with equal values.
 */
export function isLanguageTag(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === 'und') return true;
  try {
    return Intl.getCanonicalLocales(value)[0] === value && isKnownLanguage(value);
  } catch {
    return false;
  }
}
