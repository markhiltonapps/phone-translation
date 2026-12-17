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
  /** The language's own name, for the rep panel's buttons. */
  native: string;
  /**
   * Played to the customer when a rep switches translation on mid-call, so
   * they know they can now speak their own language.
   */
  translatorOn: string;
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
    native: 'Español',
    translatorOn: 'Su traductor está activado. Ya puede hablar en español.',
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
    native: 'हिंदी',
    translatorOn: 'आपका अनुवादक चालू है। अब आप हिंदी में बात कर सकते हैं।',
    examples: [
      ['आप कैसे हैं?', 'How are you?'],
      ['क्या आप मेरी मदद कर सकते हैं?', 'Can you help me?'],
    ],
  },
  {
    digit: '3',
    key: 'chinese',
    name: 'Mandarin',
    code: 'zh',
    sayLanguage: 'cmn-CN',
    sayVoice: 'Polly.Zhiyu',
    connecting: '谢谢。我们正在为您接通。自动翻译会实时翻译这次通话。请稍候。',
    unavailable: '很抱歉，现在没有人能接听您的电话。请稍后再打来。再见。',
    native: '中文',
    translatorOn: '翻译已开启。您现在可以说普通话了。',
    examples: [
      ['一个星期有几天？', 'How many days are there in the week?'],
      ['您能帮我查一下我的账户吗？', 'Can you help me with my account?'],
    ],
  },
  {
    digit: '4',
    key: 'russian',
    name: 'Russian',
    code: 'ru',
    sayLanguage: 'ru-RU',
    sayVoice: 'Polly.Tatyana',
    connecting:
      'Спасибо. Мы вас соединяем. Автоматический переводчик будет переводить разговор в реальном времени. Пожалуйста, подождите.',
    unavailable:
      'К сожалению, сейчас никто не может ответить на ваш звонок. Пожалуйста, перезвоните позже. До свидания.',
    native: 'Русский',
    translatorOn: 'Переводчик включён. Теперь вы можете говорить по-русски.',
    examples: [
      ['Сколько дней в неделе?', 'How many days are there in the week?'],
      [
        'Вы можете помочь мне с моим счётом?',
        'Can you help me with my account?',
      ],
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
    {
      text: '普通话请按三。',
      language: 'cmn-CN',
      voice: 'Polly.Zhiyu',
    },
    {
      text: 'Для русского языка нажмите четыре.',
      language: 'ru-RU',
      voice: 'Polly.Tatyana',
    },
  ];

export const byDigit = (digit?: string) =>
  LANGUAGES.find((l) => l.digit === digit);

export const byKey = (key?: string) => LANGUAGES.find((l) => l.key === key);

/**
 * Not a translation language: a line (NUMBER_LANGUAGES "=english") whose
 * calls start in plain English, with no translator. The rep panel can switch
 * translation on mid-call. Not in the keypad menu.
 */
export const ENGLISH_LINE: CallerLanguage = {
  digit: '',
  key: 'english',
  name: 'English',
  code: 'en',
  sayLanguage: 'en-US',
  sayVoice: 'Polly.Joanna',
  connecting: 'Thanks for calling. Connecting you now.',
  unavailable:
    'Sorry, nobody can take your call right now. Please call back later. Goodbye.',
  native: 'English',
  translatorOn: '',
  examples: [],
};
