/**
 * Browser-native capability classification. Platform declarations are taken literally:
 * SpeechRecognition is not assumed local, and SpeechSynthesis voices without localService
 * confirmation are not treated as local processing.
 */
export type BrowserNativeCapabilityId =
  | 'browser-translator'
  | 'browser-speech-synthesis'
  | 'browser-speech-recognition';

export type BrowserNativeState =
  | 'supported'
  | 'unsupported'
  | 'language_pack_required'
  | 'user_activation_required'
  | 'downloading'
  | 'available_offline'
  | 'remote_dependent'
  | 'unknown'
  | 'blocked';

export type BrowserVoiceInfo = Readonly<{
  name: string;
  lang: string;
  localService?: boolean;
}>;

export type BrowserNativeEnvironment = Readonly<{
  hasTranslator: boolean;
  /** Raw Translator.availability values keyed by pair such as "en->zh-Hans". */
  translatorAvailability?: Readonly<Record<string, string>>;
  hasSpeechSynthesis?: boolean;
  voices?: readonly BrowserVoiceInfo[];
  hasSpeechRecognition?: boolean;
  /** Only true when the platform explicitly declares local recognition. */
  speechRecognitionLocal?: boolean;
}>;

export type BrowserNativeCapability = Readonly<{
  id: BrowserNativeCapabilityId;
  state: BrowserNativeState;
  localProcessing: 'on_device' | 'remote_or_unknown';
  localOnlyAllowed: boolean;
  requiresUserActivation?: boolean;
  languages?: readonly string[];
  pairs?: Readonly<Record<string, BrowserNativeState>>;
  voices?: readonly BrowserVoiceInfo[];
  reasonKey: string;
}>;

function translatorPairState(raw: string | undefined): BrowserNativeState {
  if (raw === 'available') return 'available_offline';
  if (raw === 'downloadable') return 'language_pack_required';
  if (raw === 'downloading') return 'downloading';
  if (raw === 'unavailable') return 'unsupported';
  return 'unknown';
}

export function detectBrowserNativeCapabilities(env: BrowserNativeEnvironment): readonly BrowserNativeCapability[] {
  const out: BrowserNativeCapability[] = [];
  // Browser Translator API
  if (!env.hasTranslator) {
    out.push({
      id: 'browser-translator',
      state: 'unsupported',
      localProcessing: 'remote_or_unknown',
      localOnlyAllowed: false,
      reasonKey: 'platform_unavailable',
    });
  } else {
    const pairs: Record<string, BrowserNativeState> = {};
    for (const [pair, raw] of Object.entries(env.translatorAvailability ?? {}))
      pairs[pair] = translatorPairState(raw);
    const entries = Object.entries(pairs);
    let state: BrowserNativeState = 'unknown';
    if (entries.length) {
      if (entries.every(([, s]) => s === 'available_offline')) state = 'available_offline';
      else if (entries.some(([, s]) => s === 'language_pack_required')) state = 'language_pack_required';
      else if (entries.some(([, s]) => s === 'downloading')) state = 'downloading';
      else if (entries.some(([, s]) => s === 'unsupported')) state = 'unsupported';
    }
    const requiresUserActivation = state === 'language_pack_required';
    out.push({
      id: 'browser-translator',
      state,
      localProcessing: state === 'available_offline' ? 'on_device' : 'remote_or_unknown',
      // A downloadable language pack needs network + user activation; only an already
      // available language pack is treated as safe local processing.
      localOnlyAllowed: state === 'available_offline',
      ...(requiresUserActivation ? { requiresUserActivation: true } : {}),
      ...(entries.length ? { pairs } : {}),
      reasonKey:
        state === 'available_offline'
          ? 'translator_ready'
          : state === 'language_pack_required'
            ? 'language_pack_download_required'
            : state === 'downloading'
              ? 'language_pack_downloading'
              : state === 'unsupported'
                ? 'language_pair_unavailable'
                : 'platform_no_reliable_declaration',
    });
  }
  // SpeechSynthesis
  const voices = env.voices ?? [];
  if (!env.hasSpeechSynthesis || !voices.length) {
    out.push({
      id: 'browser-speech-synthesis',
      state: 'unsupported',
      localProcessing: 'remote_or_unknown',
      localOnlyAllowed: false,
      reasonKey: env.hasSpeechSynthesis ? 'no_voices_available' : 'platform_unavailable',
    });
  } else {
    const localVoices = voices.filter((v) => v.localService === true);
    const allLocal = localVoices.length === voices.length;
    out.push({
      id: 'browser-speech-synthesis',
      state: allLocal || localVoices.length > 0 ? 'supported' : 'remote_dependent',
      localProcessing: allLocal ? 'on_device' : localVoices.length > 0 ? 'remote_or_unknown' : 'remote_or_unknown',
      localOnlyAllowed: localVoices.length > 0,
      voices: voices.map((v) => ({ ...v })),
      reasonKey:
        allLocal
          ? 'local_voices_available'
          : localVoices.length > 0
            ? 'mixed_local_and_unconfirmed_voices'
            : 'voices_may_use_remote_service',
    });
  }
  // SpeechRecognition
  if (!env.hasSpeechRecognition) {
    out.push({
      id: 'browser-speech-recognition',
      state: 'unsupported',
      localProcessing: 'remote_or_unknown',
      localOnlyAllowed: false,
      reasonKey: 'platform_unavailable',
    });
  } else if (env.speechRecognitionLocal === true) {
    out.push({
      id: 'browser-speech-recognition',
      state: 'supported',
      localProcessing: 'on_device',
      localOnlyAllowed: true,
      reasonKey: 'local_recognition_declared',
    });
  } else {
    out.push({
      id: 'browser-speech-recognition',
      state: 'remote_dependent',
      localProcessing: 'remote_or_unknown',
      localOnlyAllowed: false,
      reasonKey: 'platform_does_not_declare_local_processing',
    });
  }
  return out;
}

export function canUseBrowserCapabilityInLocalOnly(
  capability: BrowserNativeCapability,
): boolean {
  return capability.localOnlyAllowed;
}
