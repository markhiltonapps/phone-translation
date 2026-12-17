# Live-translated calls (Spanish / Hindi / Mandarin / Russian ⇄ English), by phone or browser

A caller picks **Spanish**, **Hindi**, **Mandarin Chinese** or **Russian**. You hear them in English, and they hear you in
their language. Either side can be a phone or a web browser:

| Caller | You | Setup |
|---|---|---|
| Dials your Twilio number, presses 1–4 | Your cell rings; press 1 to accept | Phone setup only |
| Opens your site (`/`), clicks **Español**, **हिंदी**, **普通话** or **Русский** | Your cell rings | + browser setup |
| Either of the above | The `/agent` page rings in your browser; click Accept | + browser setup, `FORWARD_TO=client:owner` |
| **A lead you call** from the rep panel (`/panel`) | You talk in English; tap **Español** (or 中文, Русский, हिंदी) when they prefer it | + browser setup, `FORWARD_TO=client:owner` |

**No phone line yet?** The `/demo` page runs the same translation in one browser tab, with
only an OpenAI key: hold a button to speak as the caller, hold the other to answer in
English. See [Try it first](docs/SETUP.md#try-it-first-browser-demo-no-phone-line-10-minutes).

| Caller page (`/`) | Your answering page (`/agent`) |
|---|---|
| ![Caller page](docs/caller-page.png) | ![Agent page](docs/agent-page.png) |

Adapted from [twilio-samples/live-translation-openai-realtime-api](https://github.com/twilio-samples/live-translation-openai-realtime-api).
That sample routes calls to a Twilio Flex contact-center agent. This version drops Flex,
TaskRouter and Studio, and rings one person (you) on a phone or in a browser.

```
Caller ──► Twilio number or web page ──► /incoming-call ──► (menu) /language-selected
                                                          │ <Connect><Stream>
                                                          ▼
                       ┌──────────────── /intercept (this server) ────────────────┐
 caller audio ───────► │ OpenAI Realtime: <caller language> → English ──────────► │ ──► you (cell or /agent)
 caller ◄───────────── │ OpenAI Realtime: English → <caller language> ◄────────── │ ◄── your audio
                       └──────────────────────────────────────────────────────────┘
                             ▲ REST: dial FORWARD_TO (cell or /agent page)
```

### Browser-only demo (`/demo`)

![Demo page](docs/demo-page.png)

Set only `OPENAI_API_KEY` and `DEMO_PASSWORD`, run `npm run dev`, and open
http://localhost:5050/demo. With no Twilio settings the app runs in demo-only mode: the
phone routes are off and `/` redirects to `/demo`. With both, everything runs.

The page captures your microphone, converts it to 8 kHz µ-law (the phone format), and
sends it over two websockets that speak the Twilio Media Stream protocol, one for each
person. So the server bridges them with the same `AudioInterceptor` as a real call. The
password is checked on each websocket (5 wrong tries locks the IP out for 15 minutes).
At most 2 demos run at once, and each ends after `DEMO_MAX_MINUTES` (default 60); the page
warns 2 minutes before and says why it stopped.

**Sample voices and the banner.** "Play a sample caller" and "Play a sample English reply"
feed a recorded voice (made once per server run with OpenAI text-to-speech,
`OPENAI_TTS_MODEL`, default `gpt-4o-mini-tts`) into the translator in place of the
microphone, and play it out loud. A big banner shows the direction ("SPANISH IN → ENGLISH
OUT"). Handy when nobody at the demo speaks the caller's language.

**Loudness.** The demo and listening pages boost the voices (300% by default, slider from
100% to 500%, remembered in the browser) and run them through a limiter so loud parts
don't distort. Screen sharing in Teams or Zoom plays shared audio much quieter than your
own speakers do.

**Text only.** The **Translated voice** button (shortcut: M) mutes the translated voice and
shows the translation as big live text under the banner instead. The original voice still
plays, so people hear the Spanish and watch the English appear. Switch any time, even
mid-sentence.

**Delay readout.** Next to the loudness slider, the page shows how long after a sentence
started the translated voice started (for example "⏱ English started 1.8 s after the
Spanish"), rounded down to a tenth of a second, plus the average for the demo.

**Listening link.** Under **Listening link** (click it to open it), the demo page shows a link (`/listen#<code>`) that lets other people
hear the translation live in their own browser, with the transcript, without the password
and without being able to talk. They pick English or the caller's language, and can add
the original voice quietly. The code is random (128 bits), kept in the presenter's
browser, and sent with each demo the presenter starts, so the link stays the same across
restarts and listeners stay connected between demos. At most 25 listeners at once, each
for up to 3 hours. To share the link outside your computer, open the demo through a public
https address, for example a Cloudflare quick tunnel
(`cloudflared tunnel --url http://localhost:5050`); see [docs/SETUP.md](docs/SETUP.md).

## What changed from the upstream sample

| | Upstream | This version |
|---|---|---|
| Language menu | Studio Flow (5 languages, English prompt) | Built-in TwiML: Spanish, Hindi, Mandarin and Russian (keys 1–4), each prompt read in its own language |
| Who answers | Flex agent via TaskRouter | `FORWARD_TO`: your cell, or your browser at `/agent` |
| Answer screening | none | Whisper with language and caller number. Press 1 to accept, so voicemail can't pick up the call |
| No answer | caller hears silence | caller hears "nobody available" in their language |
| OpenAI | beta interface plus `gpt-4o-realtime-preview-2024-10-01` (both shut down) | GA interface plus `gpt-realtime-2.1` (configurable) |
| Browser | no | Caller page at `/` and answering page at `/agent` (Twilio Voice JS SDK) |
| Security | none | Twilio signature check on every webhook. The websocket only accepts calls a signed webhook just connected. Per-IP limits on browser tokens; concurrency cap |
| Demo | none | `/demo`: try the translation in one browser tab, no phone line or Twilio account |
| Tests | none | End-to-end tests for phone, browser, and demo flows (`npm test`) |

## Setup

New to Twilio or OpenAI? Follow **[docs/SETUP.md](docs/SETUP.md)**, which covers every key
and console screen step by step. The short version:

You need a Twilio account with one voice-capable number, an OpenAI API key, Node 20.10+,
and a public HTTPS hostname (ngrok for local use, or any host such as Railway or Fly).

1. Install dependencies and create your `.env`:
   ```bash
   npm install
   cp .env.sample .env
   ```
   Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_NUMBER`, `FORWARD_TO` (your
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

### Browser calling (optional)

5. **API key:** Console → Account → **API keys & tokens** → Create API key (Standard).
   Put its SID (`SK…`) and secret into `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET`.
6. **TwiML App:** Console → Voice → **TwiML Apps** → Create. Set Voice Request URL to
   `https://<PUBLIC_HOST>/incoming-call` (HTTP POST). Put its SID (`AP…`) into `TWILIO_TWIML_APP_SID`.
7. Restart and open `https://<PUBLIC_HOST>/`. Browsers only allow the microphone on HTTPS
   (or `localhost`), so use the ngrok/hosted URL.
8. **To answer in your browser instead of your cell:** set `FORWARD_TO=client:owner` and an
   `AGENT_PASSWORD` (8+ characters), restart, open `https://<PUBLIC_HOST>/agent`, sign in,
   and keep the tab open. Allow notifications to get an alert when the tab is in the background.

Browser audio travels to Twilio as Opus (wideband). The translation leg is still 8 kHz
µ-law, because that's what Media Streams carry, so quality is similar to a phone call.

> **A Twilio trial account won't work.** Trial accounts block `<Stream>` (the call
> audio feed), `<Dial><Client>`, and outbound calls with your own TwiML. Upgrade first.
> For every key, step by step, see **[docs/SETUP.md](docs/SETUP.md)**.

### Rep panel (`/panel`): call leads, translate on a tap

For sales teams whose reps call out. The rep signs in at `https://<PUBLIC_HOST>/panel`,
types a number and clicks **Call**. The call starts as a normal English call (no
translator, no OpenAI cost). When the lead would rather speak Spanish, the rep taps
**Español**: the lead hears "Su traductor está activado…", and from then on hears only
Spanish while the rep hears only English. Tap **English** to switch back, or another
language to change. A rep on a desk phone can do the same with the keypad: `*1`–`*4`
(the menu digits), `*0` for off.

- **Calls out:** panel → `/incoming-call` (with `dialTo`) → the rep's leg streams into
  `/intercept`, which rings the lead from `PANEL_CALLER_ID` (default `TWILIO_NUMBER`).
  The rep hears a ring tone until the lead answers.
- **Calls in:** the same panel rings for incoming calls (`FORWARD_TO=client:owner`). A
  language line (`NUMBER_LANGUAGES`) starts translated; a line marked `=english` starts in
  plain English and the rep switches when needed.
- **Live captions** in English, and today's translated minutes (what OpenAI bills for).
- **Delay readout** while translating, per direction: how long after a sentence starts
  the translated voice starts, and how long after the speaker stops it finishes.
- Only the panel's identity may call out, and only to numbers starting with
  `PANEL_DIAL_PREFIXES` (default `+1`). Twilio's Voice Geographic Permissions are a second
  guard: keep high-cost countries off.

Several reps can sign in at once: incoming calls ring every open panel, and the first to
answer takes it. Set `MAX_CONCURRENT_CALLS` to the number of calls you expect at once.

### Contact center (RingCX)

When the business already runs a contact center, its own phone menu does the routing:

1. The contact center's menu offers "Para español, oprima 2" and transfers that caller to a
   Twilio number set aside for Spanish (in RingCX: a Route node, type PSTN, Caller ID ANI).
2. This app knows the language from the number dialed (`NUMBER_LANGUAGES`), so it skips its
   own menu, and calls `FORWARD_TO`: a contact center number that leads to a queue, such as
   "Spanish – translated".
3. With `FORWARD_TO_CONTACT_CENTER=true` it connects as soon as the contact center answers.
   The caller waits in that queue (hearing its announcements, translated), and the agent
   takes the call in their usual agent screen. Agents see the Spanish line's number as the
   caller ID.

Raise `MAX_CONCURRENT_CALLS` to the number of translated calls you expect at once.
See [docs/SETUP.md](docs/SETUP.md#part-8-ringcx-contact-center) for the RingCX admin steps.

## Translation engines: live (default) and turns

| | `live` (default) | `turns` |
|---|---|---|
| Model | `gpt-realtime-translate`, OpenAI's dedicated interpreter | `gpt-realtime-2.1`, a voice assistant told to translate |
| When you hear it | A few words behind the speaker, while they keep talking | After the speaker pauses, for the whole turn |
| Long speeches | Translated continuously | Wait until the speaker stops |
| Prompts | None needed; it only translates | `src/prompts.ts`; may occasionally answer instead of translating |
| Audio | 24 kHz PCM16, converted to and from phone audio in `src/services/audio.ts` | Phone audio (µ-law) directly |
| Billing | Per minute of audio, per direction | Per audio token |

Set `OPENAI_TRANSLATION_MODE=turns` in `.env` to switch back.

### Google Gemini (`TRANSLATION_ENGINE=gemini`)

Set `TRANSLATION_ENGINE=gemini` and `GEMINI_API_KEY` to translate with Google's
`gemini-4-live-translate` instead (`src/services/GeminiTranslator.ts`). Like OpenAI's live
mode it translates continuously while the speaker talks; Google says it starts in under
two seconds. By default the translated voice copies the speaker's tone, pace and pitch;
set `GEMINI_VOICE` (e.g. `Kore`) for one preset voice. Phone audio goes up as 16 kHz PCM16
in 100 ms chunks; translation comes back as 24 kHz PCM16. A session lasts at most 60
minutes: when Google warns, a new session takes over without dropping the call.
OpenAI is still used for the "translator on" announcement and the demo's sample voices,
so keep `OPENAI_API_KEY`. Use a key with billing on: on Google's free tier the audio may be
used to improve Google's products.

Cost: about $0.037 per minute per direction (Google bills 25 audio tokens a second, at
$3.50 per million input and $21 per million output tokens), against about $0.034 for
OpenAI's live mode.

Live mode streams both directions continuously, like a phone line, including silence.
OpenAI notes that it may not translate speech already in the listener's language, so if
the caller says something in English you may hear nothing. Set
`FORWARD_AUDIO_BEFORE_TRANSLATION=true` if you also want to hear the original.
Live mode isn't available on OpenAI's free usage tier.

## Tips for good translation

- In live mode, just talk. Translation follows a few words behind.
- In turns mode, speak in complete sentences, then pause briefly; expect a 1–2 second
  delay per turn. If the translator sometimes replies instead of translating, tighten
  `src/prompts.ts`.
- To change the menu voices or phrases, or to add a language, edit `src/languages.ts`.
  Live mode supports these output languages: English, Spanish, Hindi, Portuguese, French,
  German, Italian, Russian, Japanese, Korean, Chinese (Mandarin), Indonesian and Vietnamese.
  A caller language must be on this list, because the translator speaks your replies in it.
  Keep a phone menu to about 4–6 choices.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `TWILIO_NUMBER` | (required for calls) | The number callers dial. It is also the caller ID shown on your cell |
| `FORWARD_TO` | (required for calls) | Your cell (E.164) or `client:owner` to answer on `/agent`. `FORWARD_TO_NUMBER` is also accepted |
| `FORWARD_RING_TIMEOUT` | `25` | Seconds before the caller hears the "unavailable" message. Keep it below your voicemail pickup time |
| `MAX_CONCURRENT_CALLS` | `1` | Extra callers hear "unavailable" in their language instead of ringing you mid-call |
| `NUMBER_LANGUAGES` | (none) | Contact centers: `+1555…=spanish,+1555…=hindi`. A call to one of these numbers skips our menu, and the callback to `FORWARD_TO` shows that number. `=english` makes a line that starts untranslated (the rep panel switches) |
| `FORWARD_TO_CONTACT_CENTER` | `false` | `true` when `FORWARD_TO` is a contact center queue (e.g. RingCX): connect as soon as it answers, with no "press 1" |
| `TWILIO_API_KEY_SID` / `_SECRET` | (none) | Browser calling: API key for access tokens |
| `TWILIO_TWIML_APP_SID` | (none) | Browser calling: TwiML App pointing at `/incoming-call` |
| `AGENT_PASSWORD` | (none) | Password for `/agent` and `/panel`; required with `FORWARD_TO=client:…`. Five wrong tries lock that IP out for 15 minutes |
| `PANEL_CALLER_ID` | `TWILIO_NUMBER` | The number leads see when a rep calls from `/panel` (a Twilio number or a verified caller ID) |
| `PANEL_DIAL_PREFIXES` | `+1` | `/panel` may only call numbers starting with these (comma-separated), e.g. `+1,+52` |
| `WEB_CALLS_PER_HOUR` | `10` | Browser call tokens per visitor IP per hour |
| `TRUST_PROXY` | `true` | Read the visitor IP from `X-Forwarded-For` (right behind ngrok/Railway/etc.) |
| `PUBLIC_HOST` | (required for calls) | `NGROK_DOMAIN` is also accepted |
| `DEMO_PASSWORD` | (none) | Turns on `/demo`. With no Twilio settings, the app runs the demo only. Set either all of the Twilio call settings (`PUBLIC_HOST`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_NUMBER`, `FORWARD_TO`) or none |
| `DEMO_MAX_MINUTES` | `60` | A demo stops by itself after this many minutes (1–240), so a forgotten tab stops costing money |
| `OPENAI_TRANSLATION_MODE` | `live` | `live`: translate while the speaker talks. `turns`: translate after each pause |
| `OPENAI_TRANSLATE_MODEL` | `gpt-realtime-translate` | Live mode model |
| `TRANSLATION_ENGINE` | `openai` | `gemini` translates with Google's `gemini-4-live-translate` instead |
| `GEMINI_API_KEY` | (none) | Google AI Studio key, billing on. Required with `TRANSLATION_ENGINE=gemini` |
| `GEMINI_VOICE` | (none) | One preset voice for translated speech. Unset: copies each speaker's voice |
| `GEMINI_TRANSLATE_MODEL` | `gemini-4-live-translate` | Gemini model |
| `OPENAI_REALTIME_MODEL` | `gpt-realtime-2.1` | Turns mode model |
| `OPENAI_VOICE` | `marin` | Voice for translated speech (turns mode) |
| `TWILIO_VALIDATE_SIGNATURES` | `true` | Only disable for local curl experiments |
| `FORWARD_AUDIO_BEFORE_TRANSLATION` | `false` | `true` lets each side also hear the untranslated original |

## Abuse and cost controls

The caller page is public, so anyone who finds it can call you. The limits that apply:
- `WEB_CALLS_PER_HOUR` limits browser call tokens per visitor IP. A token can only call
  your TwiML App, and can't receive calls.
- `MAX_CONCURRENT_CALLS` (default 1) caps simultaneous calls, which caps your OpenAI spend.
- The rep panel can place outbound calls, so it needs `AGENT_PASSWORD`, only calls
  numbers matching `PANEL_DIAL_PREFIXES`, and only from the panel's own identity.
- Calls on the panel cost nothing on the OpenAI side until a rep turns translation on.
- Set a monthly budget in your OpenAI and Twilio accounts as a backstop.

## Costs

Each bridged minute uses Twilio inbound and outbound voice minutes, two Media Streams, and two
OpenAI Realtime audio sessions (input and output audio for each direction). Check current
Twilio and OpenAI pricing before relying on this for long calls.
