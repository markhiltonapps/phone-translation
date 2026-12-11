<!-- Auto-synced from AGENTS.md — do not edit directly. -->
# Live-Translated Call Bridge to a Personal Cell (Twilio + OpenAI Realtime)

Forked from twilio-samples/live-translation-openai-realtime-api. An inbound caller picks
Spanish or Hindi, then is bridged to one personal cell phone. Two OpenAI Realtime sessions
translate live in both directions. Flex, TaskRouter and Studio are **not** used.

## Call flow

1. Caller dials `TWILIO_NUMBER` -> `POST /incoming-call` plays the menu (1 Spanish, 2 Hindi), each line in its own language.
2. `POST /language-selected` tells the caller to wait, then `<Connect><Stream>` to `wss://PUBLIC_HOST/intercept`.
3. `/intercept` (caller stream) confirms the call is live, opens two OpenAI sessions, and dials `FORWARD_TO_NUMBER` via REST.
4. Cell answers -> `POST /agent-answer` whispers "Hindi speaking caller from ... Press 1". No keypress (e.g. voicemail) -> hang up.
5. `POST /agent-accepted` (pressed 1) -> `<Connect><Stream>` for the cell leg -> `/intercept` bridges and translation starts.
6. `POST /agent-status` (cell leg ended): if it never bridged, the caller hears "nobody available" in their language.
7. Either side hanging up closes both legs. If the caller hangs up while the cell is ringing, the cell call is cancelled.

## Commands

```bash
npm install
cp .env.sample .env     # fill in; never commit .env
npm test                # e2e flow test with fake Twilio + mock OpenAI (no credentials needed)
npm run dev             # dev server on API_PORT (5050)
ngrok http 5050         # put the hostname into PUBLIC_HOST
```

## Project structure

- `src/languages.ts`: menu digits, Twilio <Say> voices, and caller-facing phrases. Add languages here.
- `src/prompts.ts`: translator instructions for OpenAI.
- `src/routes/incoming-call.ts`: caller IVR (`/incoming-call`, `/language-selected`).
- `src/routes/agent-call.ts`: cell leg (`/agent-answer`, `/agent-accepted`, `/agent-status`).
- `src/routes/intercept.ts`: Media Stream websocket for both legs; dials your cell.
- `src/services/AudioInterceptor.ts`: per-call bridge and the two OpenAI Realtime sessions (GA interface).
- `src/services/twilio.ts`: Twilio client, signature validation, shared TwiML.

## Agent boundaries

**Always**
- Keep `TWILIO_VALIDATE_SIGNATURES=true` outside local tests. These webhooks can ring a real personal phone.
- Use the GA Realtime interface. The `OpenAI-Beta: realtime=v1` header was shut down May 12, 2026.
- Run `npm test`, `npx tsc --noEmit`, and `npm run lint` after changes.

**Never**
- Hardcode phone numbers or credentials in source files.
- Log call transcripts above debug level.
