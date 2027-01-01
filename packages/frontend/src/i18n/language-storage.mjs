// Only return fixed, supported language codes.
export function normalizeLanguage(code) {
  if (typeof code !== 'string') return undefined;

  const normalized = code.toLowerCase();

  if (!/^[a-z]{2}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?$/.test(normalized)) {
    return undefined;
  }

  switch (normalized.split('-')[0]) {
    case 'en': return 'en';
    case 'fr': return 'fr';
    case 'de': return 'de';
    case 'es': return 'es';
    case 'it': return 'it';
    default: return undefined;
  }
}

// Never write raw input or authentication-derived values to storage.
export function persistLanguage(code, getStorage = () => globalThis.localStorage) {
  const language = normalizeLanguage(code);
  if (!language) return;

  try {
    getStorage().setItem('ts6_lang', language);
  } catch {
    // Storage can be unavailable or disabled by browser settings.
  }
}
