<!-- Auto-synced from AGENTS.md — do not edit directly. -->
# Live-Translated Call Bridge, Phone or Browser (Twilio + OpenAI Realtime)

Forked from twilio-samples/live-translation-openai-realtime-api. A caller picks Spanish,
Hindi, Mandarin or Russian and is bridged to one person (`FORWARD_TO`: a cell phone, or `client:<name>` for the
`/agent` browser page). Callers can phone in or use the browser page at `/`. Two OpenAI
Realtime sessions translate live in both directions. Flex, TaskRouter and Studio are **not** used.

## Call flow

1. Phone: caller dials `TWILIO_NUMBER` -> `POST /incoming-call` plays the menu (1 Spanish, 2 Hindi, 3 Mandarin, 4 Russian); `POST /language-selected` takes the key.
   Browser: the `/` page gets a token from `POST /token/caller` and calls the TwiML App with `lang=...` -> `POST /incoming-call` skips the menu.
   Contact center (RingCX): its menu transfers each language to its own Twilio number; `NUMBER_LANGUAGES` maps `To` -> language and skips our menu. The call to `FORWARD_TO` shows that number (`callerIdFor`).
2. The caller is told to wait, added to `PendingCalls`, and `<Connect><Stream>` to `wss://PUBLIC_HOST/intercept`.
3. `/intercept` (caller stream) accepts only a CallSid waiting in `PendingCalls`, opens two OpenAI sessions, and dials `FORWARD_TO` via REST.
4. `POST /agent-answer`: with `FORWARD_TO_CONTACT_CENTER=true` (FORWARD_TO is a queue that answers at once), bridges immediately with no whisper. On a phone, whispers "Hindi speaking caller from ... Press 1" (no keypress, e.g. voicemail -> hang up). On `/agent` (client:), clicking Accept already screened the call, so it bridges at once.
5. `POST /agent-accepted` (pressed 1) -> `<Connect><Stream>` for your leg -> `/intercept` bridges and translation starts. Browser callers get a `bridged` User Defined Message.
6. `POST /agent-status` (cell leg ended): if it never bridged, the caller hears "nobody available" in their language.
7. Either side hanging up closes both legs. If the caller hangs up while the cell is ringing, the cell call is cancelled.

Rep panel (`/panel`, needs `FORWARD_TO=client:<name>` + `AGENT_PASSWORD`): calls start in plain English (audio passes through, no OpenAI session) and the rep switches translation on, between languages, or off mid-call (`AudioInterceptor.setLanguage`), from the panel or with keypad `*1`-`*4` / `*0`.
- Outbound: panel `device.connect({dialTo})` -> `POST /incoming-call` (only `From=client:<name>`, number must match `PANEL_DIAL_PREFIXES`) -> `PendingCalls.addRep` -> `<Stream direction=rep>` -> `/intercept` rings the lead (REST) with a ring tone to the rep -> `POST /panel/lead-answer` -> `<Stream direction=lead>` bridges. `POST /panel/lead-status` tells the rep "No answer" if it never connected.
- Inbound: the existing flow rings the panel; a `NUMBER_LANGUAGES` line marked `=english` (`ENGLISH_LINE`) starts untranslated.
- `/panel/ws` (password on the first message) gets call state, English captions, and today's translated minutes from `PanelHub`.
- While translating, the panel shows the translation delay per direction (`src/services/DelayMeter.ts`): how long after a sentence starts the translated voice starts, and how long after the speaker stops it ends. Translated speech is matched to the newest sentence begun at least 0.8 s before it, not the oldest waiting. Timings only are logged at info.

## Commands

```bash
npm install
cp .env.sample .env     # fill in; never commit .env
npm test                # e2e flow test with fake Twilio + mock OpenAI (no credentials needed)
npm run dev             # dev server on API_PORT (5050); /demo needs only OPENAI_API_KEY + DEMO_PASSWORD
ngrok http 5050         # put the hostname into PUBLIC_HOST
```

## Project structure

- `src/languages.ts`: menu digits, Twilio <Say> voices, caller-facing phrases (incl. `translatorOn`), panel labels (`native`), and `ENGLISH_LINE`. Add languages here.
- `src/prompts.ts`: translator instructions for OpenAI.
- `src/routes/incoming-call.ts`: caller IVR (`/incoming-call`, `/language-selected`).
- `src/routes/agent-call.ts`: your leg (cell or /agent) (`/agent-answer`, `/agent-accepted`, `/agent-status`).
- `src/routes/intercept.ts`: Media Stream websocket for every leg (caller, you, rep, lead); dials FORWARD_TO or the lead; keypad `*N` switches language.
- `src/services/AudioInterceptor.ts`: per-call bridge and the two OpenAI sessions, one per direction. `OPENAI_TRANSLATION_MODE=live` (default) uses `gpt-realtime-translate` on `/v1/realtime/translations` (continuous, 24 kHz PCM16, no prompts); `turns` uses `gpt-realtime-2.1` on `/v1/realtime` with `src/prompts.ts` and server VAD.
- `src/services/GeminiTranslator.ts`: `TRANSLATION_ENGINE=gemini` instead of OpenAI: Google's `gemini-4-live-translate` on the Gemini Live API, one session per direction. 16 kHz PCM16 up in 100 ms chunks (held until `setupComplete`), 24 kHz PCM16 back. Key in the `x-goog-api-key` header. On `goAway` (60-minute limit) a new session takes over once ready; the old one gets `audioStreamEnd` and 5 s to finish. OpenAI still makes the "translator on" announcement.
- `src/services/Playout.ts`: tracks audio queued at Twilio per outgoing stream. The live translator sends silence nonstop, so anything queued early (the "translator on" announcement, a burst) would delay the rest of the call; silent frames are dropped while more than 100 ms is queued.
- `src/services/audio.ts`: µ-law codec and 8 kHz <-> 24 kHz resamplers (with a low-pass filter on the way down) for live mode.
- `src/services/twilio.ts`: Twilio client, signature validation, shared TwiML.
- `src/services/PendingCalls.ts`: CallSids a signed webhook just connected (gate for `/intercept`).
- `src/routes/web.ts`: pages, Voice SDK file, access tokens, rate limits.
- `src/routes/panel.ts` + `public/panel.html`: rep panel page, `/panel/ws`, lead-answer/status webhooks. `src/services/PanelHub.ts`: signed-in panels, call state, captions, usage.
- `src/services/speech.ts`: OpenAI text-to-speech (demo samples; cached "translator on" announcements as 8 kHz µ-law frames).
- `src/routes/demo.ts` + `public/demo.html`: browser-only demo at `/demo` (no Twilio). The page sends 8 kHz µ-law over two Media-Stream-style websockets, so it reuses `AudioInterceptor`. Needs only `OPENAI_API_KEY` + `DEMO_PASSWORD`; without Twilio settings, only the demo routes are registered (`routes/index.ts`).
- `POST /demo/sample` (password-checked): sample caller / English reply voices for the demo page, made with OpenAI text-to-speech (`OPENAI_TTS_MODEL`, `OPENAI_SPEECH_URL`) and cached in memory. The page feeds them to the translator in place of the mic and shows a direction banner.
- Demo and listen pages play voices through a gain boost (`demoLoudness` / `listenLoudness` in localStorage, default 3x) and a DynamicsCompressor limiter, because shared-screen audio is quiet.
- Demo "Text only" toggle (button or M key): mutes the translated-voice gain node (samples/original still play) and shows a large live caption of the newest translated text.
- Demo page layout: header, then (when live, `body.isLive`) banner, a toolbar (voice toggle, loudness, delay), and a two-column stage (people's buttons | conversation). Read-aloud hints and the listening link are collapsed `<details>`. A `max-height:820px` rule compacts it so both people's buttons fit on a laptop screen share.
- Demo delay readout (`#delay`): time from a sentence starting (voice after a 1.2 s pause, by frame RMS) to the first translated sound after a 0.4 s gap, on the audio clock. Each translated sound is matched to the newest sentence begun at least 0.8 s before it (as in `DelayMeter`), because the translator often runs two sentences together; floored to 0.1 s, with the average.
- `public/listen.html` + `/demo/listen` websocket: listen-only link (`/listen#<code>`) for the demo. The presenter page sends a random code with each demo; listeners with that code get the translated audio (and optionally the original), transcripts, and live/idle status. No password, no talking; at most 25 listeners.
- `src/services/RateLimiter.ts`: per-IP counters and the constant-time password check.
- `public/index.html` (caller page), `public/agent.html` (answering page).
- `tests/`: `call-flow.test.ts` (phone mode), `web-calling.test.ts` (browser mode), `contact-center.test.ts` (RingCX-style routing), `demo.test.ts` (demo-only mode), `panel.test.ts` (rep panel), `delay-meter.test.ts` (panel delay readout), `live-translation.test.ts` (live engine), `gemini.test.ts` (Gemini engine), `audio.test.ts` (codec/resampling), `helpers.ts`. The flow tests run in `turns` mode (`setupVitest.ts`).

## Agent boundaries

**Always**
- Keep `TWILIO_VALIDATE_SIGNATURES=true` outside local tests. These webhooks can ring a real personal phone.
- Use the GA Realtime interface. The `OpenAI-Beta: realtime=v1` header was shut down May 12, 2026.
- Run `npm test`, `npx tsc --noEmit`, and `npm run lint` after changes.

**Never**
- Hardcode phone numbers or credentials in source files.
- Trust Media Stream `customParameters` for anything that matters; they are not signed.
- Log call transcripts above debug level.
