export type SupportedLanguage = 'en' | 'fr' | 'de' | 'es' | 'it';

export function normalizeLanguage(code: unknown): SupportedLanguage | undefined;

export function persistLanguage(
  code: unknown,
  getStorage?: () => Pick<Storage, 'setItem'>
): void;
