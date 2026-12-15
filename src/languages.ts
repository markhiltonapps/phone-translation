/**
 * Languages offered to inbound callers. The keypad digit is the menu choice.
 *
 * `sayLanguage` / `sayVoice` drive Twilio <Say> for the IVR prompts the caller
 * hears before the bridge (these are Twilio TTS, not OpenAI). If a voice is not
 * enabled on your account, change it here; see
 * https://www.twilio.com/docs/voice/twiml/say/text-speech#available-voices-and-languages
 *
 * To add a language: add an entry with a free keypad digit and translations of
 * the three caller-facing phrases, then add a menu line to MENU_PROMPTS.
 */
export type CallerLanguage = {
  digit: string;
  key: string;
  /** English name, used in prompts to OpenAI and in the whisper to you. */
  name: string;
  /** Output language code for OpenAI live translation (gpt-realtime-translate). */
  code: string;
  sayLanguage: string;
  sayVoice: string;
  /** Spoken to the caller after they pick, while your cell rings. */
  connecting: string;
  /** Spoken to the caller if you don't pick up / decline. */
  unavailable: string;
  /** Example pairs that anchor the translator; [source, english]. */
  examples: [string, string][];
};

export const LANGUAGES: CallerLanguage[] = [
  {
    digit: '1',
    key: 'spanish',
    name: 'Spanish',
    code: 'es',
    sayLanguage: 'es-US',
    sayVoice: 'Polly.Lupe',
    connecting:
      'Gracias. Le estamos conectando. Un traductor automático interpretará la llamada en tiempo real. Por favor, espere.',
    unavailable:
      'Lo sentimos, en este momento nadie puede atender su llamada. Por favor, llame más tarde. Adiós.',
    examples: [
      [
        '¿Cuántos días hay en la semana?',
        'How many days are there in the week?',
      ],
      ['¿Me puede ayudar con mi cuenta?', 'Can you help me with my account?'],
    ],
  },
  {
    digit: '2',
    key: 'hindi',
    name: 'Hindi',
    code: 'hi',
    sayLanguage: 'hi-IN',
    sayVoice: 'Polly.Aditi',
    connecting:
      'धन्यवाद। हम आपकी कॉल जोड़ रहे हैं। एक स्वचालित अनुवादक बातचीत का अनुवाद करेगा। कृपया प्रतीक्षा करें।',
    unavailable:
      'क्षमा करें, अभी कोई उपलब्ध नहीं है। कृपया बाद में फिर से कॉल करें। धन्यवाद।',
    examples: [
      ['आप कैसे हैं?', 'How are you?'],
      ['क्या आप मेरी मदद कर सकते हैं?', 'Can you help me?'],
    ],
  },
];

/** The menu, each line read in its own language so the caller understands it. */
export const MENU_PROMPTS: { text: string; language: string; voice: string }[] =
  [
    {
      text: 'Para español, oprima uno.',
      language: 'es-US',
      voice: 'Polly.Lupe',
    },
    {
      text: 'हिंदी के लिए, दो दबाइए।',
      language: 'hi-IN',
      voice: 'Polly.Aditi',
    },
  ];

export const byDigit = (digit?: string) =>
  LANGUAGES.find((l) => l.digit === digit);

export const byKey = (key?: string) => LANGUAGES.find((l) => l.key === key);
