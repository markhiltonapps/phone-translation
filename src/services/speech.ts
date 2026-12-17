import { Config } from '@/config';
import { Downsampler } from '@/services/audio';

/**
 * OpenAI text-to-speech, as raw 24 kHz 16-bit mono PCM. Used for the demo's
 * sample voices and the panel's "translator on" announcement.
 */
export const speakPcm = async (
  config: Config,
  text: string,
  voice: string,
): Promise<Buffer> => {
  const { OPENAI_TTS_MODEL: model } = config;
  const res = await fetch(config.OPENAI_SPEECH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      response_format: 'pcm', // 24 kHz, 16-bit, mono
      ...(model.startsWith('tts-')
        ? {}
        : {
            instructions: 'Speak naturally, like a person on a phone call.',
          }),
    }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      detail = body?.error?.message ?? '';
    } catch {
      // not JSON
    }
    throw new Error(
      `OpenAI could not make the voice (HTTP ${res.status})${detail ? `: ${detail}` : ''}`,
    );
  }
  return Buffer.from(await res.arrayBuffer());
};

/** Phone-ready speech: 8 kHz µ-law, cut into 20 ms frames (base64). */
const ulawCache = new Map<string, Promise<string[]>>();
export const speakUlawFrames = (
  config: Config,
  text: string,
  voice: string,
): Promise<string[]> => {
  const key = `${voice}\n${text}`;
  let made = ulawCache.get(key);
  if (!made) {
    made = speakPcm(config, text, voice).then((pcm) => {
      const ulaw = new Downsampler().process(pcm);
      const frames: string[] = [];
      for (let i = 0; i < ulaw.length; i += 160) {
        frames.push(ulaw.subarray(i, i + 160).toString('base64'));
      }
      return frames;
    });
    made.catch(() => ulawCache.delete(key));
    ulawCache.set(key, made);
  }
  return made;
};
