import type { AdapterContext } from '@glottoflux/contracts';

/** Real environment probe; never downloads language packs or starts microphones. */
export async function detectBrowserEnv(): Promise<NonNullable<AdapterContext['browser']>> {
  const w = window as unknown as {
    Translator?: { availability?: (o: { sourceLanguage: string; targetLanguage: string }) => Promise<string> };
  };
  let hasTranslator = false;
  const translatorAvailability: Record<string, string> = {};
  if (w.Translator) {
    hasTranslator = true;
    if (typeof w.Translator.availability === 'function') {
      for (const [s, tg] of [
        ['en', 'zh'],
        ['zh', 'en'],
        ['en', 'zh-Hans'],
        ['zh-Hans', 'en'],
      ] as const) {
        try {
          translatorAvailability[`${s}->${tg}`] = await w.Translator.availability({
            sourceLanguage: s,
            targetLanguage: tg,
          });
        } catch {
          /* leave unspecified */
        }
      }
    }
  }
  const voices =
    typeof speechSynthesis !== 'undefined'
      ? speechSynthesis.getVoices().map((v) => ({ name: v.name, lang: v.lang, localService: v.localService }))
      : [];
  return {
    hasTranslator,
    translatorAvailability,
    hasSpeechSynthesis: typeof speechSynthesis !== 'undefined',
    voices,
    hasSpeechRecognition:
      typeof (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition !== 'undefined' ||
      typeof (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition !== 'undefined',
    speechRecognitionLocal: false,
  };
}
