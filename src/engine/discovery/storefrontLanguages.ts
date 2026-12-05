/**
 * Podcast Index `lang` filters for Apple storefronts, so a trending fallback for a region's
 * chart lists shows in that region's language instead of a global mix.
 *
 * Podcast Index documents `lang` as a comma-separated, case-insensitive list that returns
 * only feeds "having that specific language"; it does not promise that `en` also matches
 * `en-us`. Feeds declare either form, so the filter sends the bare code and regional tags.
 */

/**
 * Storefronts whose charts are mostly in one language, keyed by ISO 639-1 code. The first
 * storefront is the language's home region, whose tag (`en-us`, `de-de`) many hosts write by
 * default. Storefronts not listed get no filter.
 */
const STOREFRONTS_BY_LANGUAGE: Readonly<Record<string, readonly string[]>> = {
  en: ['us', 'gb', 'ca', 'au', 'nz', 'ie'],
  de: ['de', 'at', 'ch'],
  fr: ['fr'],
  es: ['es', 'mx', 'ar', 'co', 'cl'],
  it: ['it'],
  nl: ['nl', 'be'],
  pt: ['br', 'pt'],
  ja: ['jp'],
  ko: ['kr'],
  sv: ['se'],
  da: ['dk'],
  fi: ['fi'],
  pl: ['pl'],
};

interface StorefrontLanguage {
  language: string;
  homeStorefront: string;
}

const LANGUAGE_BY_STOREFRONT: ReadonlyMap<string, StorefrontLanguage> = new Map(
  Object.entries(STOREFRONTS_BY_LANGUAGE).flatMap(([language, storefronts]) =>
    storefronts.map((storefront) => [storefront, { language, homeStorefront: storefronts[0] }] as const)
  )
);

/**
 * The comma-separated `lang` filter for a two-letter storefront code: the bare language,
 * its home-region tag and this storefront's own tag, each once (`gb` → `en,en-us,en-gb`).
 * Undefined when the storefront has no single chart language, so trending stays unfiltered.
 */
export function storefrontLanguageFilter(country: string): string | undefined {
  const storefront = country.trim().toLowerCase();
  const match = LANGUAGE_BY_STOREFRONT.get(storefront);
  if (!match) return undefined;
  const { language, homeStorefront } = match;
  const tags = [language, `${language}-${homeStorefront}`, `${language}-${storefront}`];
  return Array.from(new Set(tags)).join(',');
}
