/** Compare subtitle language names and ISO 639 aliases by their primary language. */
export function normalizeMediaLanguage(value?: string): string | undefined {
  const language = value?.trim().toLowerCase().replace(/_/g, '-').split('-')[0];
  if (!language || ['und', 'unknown', 'zxx'].includes(language)) return undefined;
  const aliases: Record<string, string> = {
    eng: 'en', english: 'en', fra: 'fr', fre: 'fr', french: 'fr',
    deu: 'de', ger: 'de', german: 'de', spa: 'es', spanish: 'es',
    ita: 'it', italian: 'it', por: 'pt', portuguese: 'pt',
    nld: 'nl', dut: 'nl', dutch: 'nl', swe: 'sv', swedish: 'sv',
    nor: 'no', nob: 'no', nno: 'no', nb: 'no', nn: 'no', norwegian: 'no',
    dan: 'da', danish: 'da', fin: 'fi', finnish: 'fi',
    jpn: 'ja', japanese: 'ja', kor: 'ko', korean: 'ko',
    zho: 'zh', chi: 'zh', chinese: 'zh', ara: 'ar', arabic: 'ar',
    hin: 'hi', hindi: 'hi', rus: 'ru', russian: 'ru',
    pol: 'pl', polish: 'pl', tur: 'tr', turkish: 'tr',
    ces: 'cs', cze: 'cs', czech: 'cs', ell: 'el', gre: 'el', greek: 'el',
  };
  return aliases[language] || (/^[a-z]{2,3}$/.test(language) ? language : undefined);
}
