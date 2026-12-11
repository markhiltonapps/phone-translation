# Live-translated calls to your cell (Spanish / Hindi ⇄ English)

Someone calls your Twilio number and picks **1 for Spanish** or **2 for Hindi**. Your
personal cell rings and announces the caller. When you press 1, you're connected: you hear
the caller in English, and they hear you in their language.

Adapted from [twilio-samples/live-translation-openai-realtime-api](https://github.com/twilio-samples/live-translation-openai-realtime-api).
That sample routes calls to a Twilio Flex contact-center agent. This version drops Flex,
TaskRouter and Studio and rings a single phone number instead.

```
Caller ──► Twilio number ──► /incoming-call (menu) ──► /language-selected
                                                          │ <Connect><Stream>
                                                          ▼
                       ┌──────────────── /intercept (this server) ────────────────┐
 caller audio ───────► │ OpenAI Realtime: <Spanish|Hindi> → English ─────────────► │ ──► your cell
 caller ◄───────────── │ OpenAI Realtime: English → <Spanish|Hindi> ◄───────────── │ ◄── your audio
                       └──────────────────────────────────────────────────────────┘
                             ▲ REST: dial FORWARD_TO_NUMBER, whisper, "press 1"
```

## What changed from the upstream sample

| | Upstream | This version |
|---|---|---|
| Language menu | Studio Flow (5 languages, English prompt) | Built-in TwiML: Spanish and Hindi, each prompt read in its own language |
| Who answers | Flex agent via TaskRouter | `FORWARD_TO_NUMBER`, your cell |
| Answer screening | none | Whisper with language and caller number. Press 1 to accept, so voicemail can't pick up the call |
| No answer | caller hears silence | caller hears "nobody available" in their language |
| OpenAI | beta interface plus `gpt-4o-realtime-preview-2024-10-01` (both shut down) | GA interface plus `gpt-realtime-2.1` (configurable) |
| Security | none | Twilio signature check on every webhook. The websocket only acts on live calls to your number |
| Tests | none | End-to-end flow test (`npm test`) |

## Setup

You need a Twilio account with one voice-capable number, an OpenAI API key, Node 20.10+,
and a public HTTPS hostname (ngrok for local use, or any host such as Railway or Fly).

1. Install dependencies and create your `.env`:
   ```bash
   npm install
   cp .env.sample .env
   ```
   Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_NUMBER`, `FORWARD_TO_NUMBER` (your
   cell, in `+1…` format), `OPENAI_API_KEY`, and `PUBLIC_HOST`.
2. Start the server and expose it:
   ```bash
   npm run dev
   ngrok http 5050
   ```
   Put the ngrok hostname (no `https://`) into `PUBLIC_HOST` and restart.
3. In Twilio Console, go to **Phone Numbers → Manage → your number → Voice Configuration**.
   Set **A call comes in** to **Webhook**, `https://<PUBLIC_HOST>/incoming-call`, **HTTP POST**.
   Nothing else needs configuring; the cell leg's URLs are set per call.
4. Call your Twilio number from a phone other than your cell.

> If you use a trial Twilio account, `FORWARD_TO_NUMBER` must be a Verified Caller ID, and
> calls play a trial message first.

## Tips for good translation

- Speak in complete sentences, then pause briefly. Translation starts when each speaker stops
  (server VAD), so expect a 1–2 second delay per turn.
- If the translator sometimes replies instead of translating, tighten `src/prompts.ts`. You
  can also try OpenAI's dedicated `gpt-realtime-translate` endpoint (see below).
- To change the menu voices or phrases, or to add a language, edit `src/languages.ts`.

## Possible upgrade: `gpt-realtime-translate`

OpenAI now offers a translation-specific realtime endpoint
(`wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate`). It is built
to translate rather than converse. It takes 24 kHz PCM16, though, while Twilio streams 8 kHz
µ-law, so switching would need resampling and transcoding in `AudioInterceptor`. This
version uses `gpt-realtime-2.1`, which accepts µ-law directly.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `TWILIO_NUMBER` | (required) | The number callers dial. It is also the caller ID shown on your cell |
| `FORWARD_TO_NUMBER` | (required) | Your cell, E.164 |
| `FORWARD_RING_TIMEOUT` | `25` | Seconds before the caller hears the "unavailable" message. Keep it below your voicemail pickup time |
| `PUBLIC_HOST` | (required) | `NGROK_DOMAIN` is also accepted |
| `OPENAI_REALTIME_MODEL` | `gpt-realtime-2.1` | |
| `OPENAI_VOICE` | `marin` | Voice for translated speech |
| `TWILIO_VALIDATE_SIGNATURES` | `true` | Only disable for local curl experiments |
| `FORWARD_AUDIO_BEFORE_TRANSLATION` | `false` | `true` lets each side also hear the untranslated original |

## Costs

Each bridged minute uses Twilio inbound and outbound voice minutes, two Media Streams, and two
OpenAI Realtime audio sessions (input and output audio for each direction). Check current
Twilio and OpenAI pricing before relying on this for long calls.
