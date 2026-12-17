# Setup guide: every key, step by step

This guide takes you from nothing to a working translated call. Allow 45–60 minutes.
Do the parts in order: later parts need values from earlier ones.

**Just want to hear it work?** Start with
[Try it first: browser demo, no phone line](#try-it-first-browser-demo-no-phone-line-10-minutes).
It needs only an OpenAI key, takes about 10 minutes, and runs on your own computer.

> **Twilio's free trial can't run this app.** Trial accounts block `<Stream>`, the
> feature that carries call audio to the translator. They also block calls to a browser,
> and they don't allow outbound calls with your own instructions. You must upgrade
> (Part 2, step 4). Upgrading just means adding a prepaid balance.

Twilio is changing its console layout, so some menu names differ between the old and new
console. Where they do, both are given. If a menu isn't where this guide says, use the
search bar at the top of the Twilio console.

## What you'll collect

Keep these in a password manager or a private note as you go. **Never paste them into
chat, email, or a GitHub file.**

| Value | Looks like | From |
|---|---|---|
| `OPENAI_API_KEY` | `sk-proj-…` | Part 1 |
| `TWILIO_ACCOUNT_SID` | `AC` + 32 characters | Part 2 |
| `TWILIO_AUTH_TOKEN` | 32 characters | Part 2 |
| `TWILIO_NUMBER` | `+15551234567` | Part 3 |
| `FORWARD_TO` | your cell, `+15557654321` | you |
| `PUBLIC_HOST` | `something.ngrok-free.dev` | Part 4 |
| `TWILIO_API_KEY_SID` | `SK` + 32 characters | Part 7 (browser calling only) |
| `TWILIO_API_KEY_SECRET` | 32 characters | Part 7 (browser calling only) |
| `TWILIO_TWIML_APP_SID` | `AP` + 32 characters | Part 7 (browser calling only) |
| `AGENT_PASSWORD` | you make it up | Part 7 (answer-in-browser only) |
| `DEMO_PASSWORD` | you make it up | Browser demo only |

---

## Try it first: browser demo, no phone line (10 minutes)

You can hear the translation working before you touch Twilio, buy a number, or set up
ngrok. The demo page plays both people: you hold one button and speak as the caller
(in Spanish, Hindi, Mandarin or Russian), then hold the other and answer in English. It uses the same
translation code as real calls. All you need is **Node.js**, **Git**, and an **OpenAI API
key** (Part 1 below).

1. Do **Part 1** (OpenAI API key) below.
2. Install Node.js 20 or newer from https://nodejs.org (the LTS button) and Git from
   https://git-scm.com.
3. Get the code (open Terminal on a Mac, or PowerShell on Windows):

   ```bash
   git clone https://github.com/markhiltonapps/phone-translation.git
   ```
   ```bash
   cd phone-translation
   ```
   ```bash
   git checkout web-calling
   ```
   ```bash
   npm install
   ```

4. In the `phone-translation` folder, create a file named `.env` with just these two lines.
   Paste your real key in your editor, not into any chat, and make up a password:

   ```
   OPENAI_API_KEY=sk-proj-your-key-here
   DEMO_PASSWORD=pick-a-password
   ```

   If your password has a `#` in it, put it in double quotes
   (`DEMO_PASSWORD="abc#defghijk"`). Otherwise everything from the `#` on is ignored.

   Don't copy `.env.sample` for the demo. Its placeholder Twilio values would make the
   app try to start phone calling too.

5. Start the app:

   ```bash
   npm run dev
   ```

   Leave the window open. When it says `Server listening`, it's ready.

6. In Chrome, Edge, or Safari, open **http://localhost:5050/demo**. Use `localhost`, not
   an IP address. Browsers only allow the microphone on `localhost` or `https://` pages.
7. Enter your `DEMO_PASSWORD`, pick the caller's language, and click **Start demo**.
   Allow the microphone.
8. Tap **Hold to speak Spanish** (or Hindi) once to lock it on, or press and hold it, and
   start talking. If you don't speak the language, read one of the sample sentences on the
   page. The English translation starts a few words behind you while you keep talking, and
   both lines fill in on the transcript. Tap again (or let go) to stop.
   No Spanish speaker handy? Click **▶ Play a sample Spanish caller** instead: a recorded
   caller speaks into the translator, and the banner shows **SPANISH IN → ENGLISH OUT**.
   **▶ Play a sample English reply** does the reverse.
   Showing it on a Teams or Zoom call? Share the browser tab with sound turned on. If the
   other side has trouble hearing, raise **Loudness** under the banner.
   To let them hear the Spanish and read the English instead, click **🔊 Translated voice**
   (or press M). It switches to **Text only** and shows the English in big letters.
   The green **⏱** label next to the slider shows how many seconds the translation started after
   each sentence, and the average.
9. Hold **Hold to speak English** and answer. You hear the Spanish (or Hindi) the
   caller would hear.

Use headphones if you can, so the speakers don't feed back into the microphone. Each
demo stops by itself after 60 minutes (set `DEMO_MAX_MINUTES` in `.env` to change it; the page
warns you 2 minutes before), and at most 2 run at once.

### Let other people listen (for a meeting or a remote demo)

The demo page has a **Listening link** box under the demo (click it to open it). Anyone who opens it hears the translation live in
their own browser and sees the words on screen. They don't need the password and can't
talk. To make the link work for people on other computers, your demo needs a public
address. The quickest free way is a Cloudflare quick tunnel (no account needed):

1. Install it once. In PowerShell (Windows) run `winget install --id Cloudflare.cloudflared`,
   or on a Mac run `brew install cloudflared`. On Windows, close and reopen PowerShell
   afterwards.
2. With `npm run dev` still running in its own window, open a second window and run:

   ```bash
   cloudflared tunnel --url http://localhost:5050
   ```

   After a few seconds it prints an address like `https://some-random-words.trycloudflare.com`.
   Leave this window open for the whole meeting. The address changes each time you
   restart it.
3. Open that address with `/demo` on the end (for example
   `https://some-random-words.trycloudflare.com/demo`) in your browser, instead of
   localhost. The Listening link box now shows a link that works anywhere.
4. Click **Copy** and send the link (in the meeting chat, for example). Each person opens
   it and clicks **Start listening**. You'll see "· 1 listening" (and so on) next to the
   link when people are connected.
5. Start the demo and talk as usual. Listeners hear the English by default; they can tap
   **Hear it in Spanish** to hear what the caller would hear.

Tips: on a video call, ask listeners to stay muted, so their speakers don't feed the
translation back into the call. On an iPhone, the silent switch also silences web pages,
so turn silent mode off. Anyone with the link can listen whenever you run the demo;
click **New link** to retire an old one.

When you're ready for real calls, carry on with Part 2. Your `.env` will grow to hold
the Twilio values; you can keep `DEMO_PASSWORD` in it, and `/demo` keeps working.

---

## Part 1: OpenAI API key (5 minutes)

1. Go to https://platform.openai.com and sign in, or create an account.
2. **Add credit first.** The Realtime model is billed per use, and a key without credit
   fails. Go to https://platform.openai.com/account/billing/overview, add a payment
   method, and add credit. $10 is plenty for testing.
3. Go to https://platform.openai.com/api-keys and click **Create new secret key**.
   - Name: `phone-translation`
   - Project: the default project is fine.
   - Permissions: **All**.
4. Click **Create secret key** and copy the key (`sk-proj-…`) right away. **OpenAI shows it
   only once.** If you lose it, delete it and make a new one.
5. Recommended: under **Settings → Limits** (or **Billing → Usage limits**), set a monthly
   budget so a runaway call can't surprise you.

### 1a. Optional: Google Gemini key (to try Google's translator)

Only needed for `TRANSLATION_ENGINE=gemini`. Keep the OpenAI key either way: it still makes
the "translator on" announcement.

1. Go to https://aistudio.google.com and sign in with a Google account.
2. Click **Get API key → Create API key**, and pick (or create) a Google Cloud project.
3. **Turn on billing** for that project (AI Studio shows **Set up billing** next to the
   key). On the free tier, Google may use the call audio to improve its products, which
   isn't acceptable for customer calls.
4. Copy the key. In Railway (or `.env`), set `GEMINI_API_KEY` to it and
   `TRANSLATION_ENGINE=gemini`. To go back to OpenAI, set `TRANSLATION_ENGINE=openai`.
5. Recommended: set a budget alert on the Google Cloud project's billing.

## Part 2: Twilio account, upgrade, and main credentials (10 minutes)

1. Sign up at https://www.twilio.com/try-twilio and verify your email and your phone.
2. If it asks what you're building, pick **Voice** / **calls**. The answers don't affect
   anything here.
3. Find your **Account SID** and **Auth Token** on the Console home page
   (https://console.twilio.com). The Auth Token is hidden; click **Show** or the eye icon
   to reveal it. Copy both.
   - The Auth Token is a master password for your Twilio account. Treat it like one.
4. **Upgrade the account.** Click **Upgrade** (top bar or the account menu), enter billing
   details, and add funds. Twilio shows the minimum when you upgrade, typically about
   $20. That balance pays for your number and call minutes.

## Part 3: Buy a phone number (5 minutes)

This is the number callers dial. It's also the caller ID your cell shows when a
translated call rings you.

1. Open the number search.
   - **Old console:** **Phone Numbers → Manage → Buy a number**.
   - **New console:** **Communications → Numbers & senders → Phone Numbers tab →
     Set up a new phone number**.
2. Country: your country, for example United States. Tick **Voice** under capabilities, if
   that filter is offered.
3. Optional: type an area code to get a local number.
4. Choose a number, click **Buy** (or **Select → Next → Purchase**), and confirm. A US local
   number costs about $1–2/month.
5. Copy the number in `+1…` format. That's `TWILIO_NUMBER`.

You'll connect the number to the app in Part 5, once the app is running.

### 3a. Stop "Spam Likely" labels (do this before calling leads)

A brand-new number often shows up as "Spam Likely" or "Potential Spam", because the
carriers' spam filters don't trust it yet. Approval usually takes a few days, so start early.

1. In the Twilio console, search for **Trust Hub** and create a **Business Profile** (your
   company's legal name, address, EIN and an authorized contact). Wait for approval.
2. In Trust Hub, turn on:
   - **SHAKEN/STIR**: signs your calls as verified, so carriers see your caller ID is real.
   - **Voice Integrity**: registers the number with the carriers' spam filters (T-Mobile,
     AT&T, Verizon).
   - **CNAM**: shows your business name instead of just the number.
3. Also register the number, free, at freecallerregistry.com. It covers AT&T, T-Mobile and
   Verizon.
4. Use the number gently at first: avoid many short calls in a row, and keep calls to people
   who expect them. High volume of short calls is what gets numbers flagged.

## Part 4: Run the app and get a public address (15 minutes)

Twilio has to reach the app over the internet. The simplest way, from your own computer,
is **ngrok**, which gives your computer a permanent public HTTPS address.

### 4a. Install the tools

- **Node.js 20 or newer:** https://nodejs.org → download the **LTS** version and install
  it. Check by running `node -v` in a terminal; you should see `v20` or higher.
- **Git:** https://git-scm.com/downloads (Macs usually have it already).
- **ngrok:**
  1. Create a free account at https://dashboard.ngrok.com/signup.
  2. Install it. On a Mac: `brew install ngrok`. On Windows or Linux: download it from
     https://ngrok.com/download.
  3. Copy your authtoken from https://dashboard.ngrok.com/get-started/your-authtoken and
     run:
     ```bash
     ngrok config add-authtoken PASTE_YOUR_NGROK_TOKEN
     ```
  4. Find your free **dev domain** in the ngrok dashboard, under **Domains** (or
     **Universal Gateway → Domains**). It looks like `your-name.ngrok-free.dev` and never
     changes. That's `PUBLIC_HOST`.

### 4b. Get the code

```bash
git clone https://github.com/markhiltonapps/phone-translation.git
```
```bash
cd phone-translation
```
```bash
git checkout web-calling
```
```bash
npm install
```

(Skip `git checkout web-calling` once that branch is merged into `main`.)

### 4c. Create your `.env` file

```bash
cp .env.sample .env
```
(In Windows Command Prompt, use `copy .env.sample .env`.)

Open `.env` in a text editor and fill in what you have so far:

```ini
TWILIO_ACCOUNT_SID=AC...            # Part 2
TWILIO_AUTH_TOKEN=...               # Part 2
TWILIO_NUMBER=+15551234567          # Part 3
FORWARD_TO=+15557654321             # your cell
OPENAI_API_KEY=sk-proj-...          # Part 1
PUBLIC_HOST=your-name.ngrok-free.dev   # Part 4a, no https://
NODE_ENV=development
API_PORT=5050
```

Leave the browser-calling lines blank for now. `.env` is already in `.gitignore`, so git
won't upload it.

### 4d. Start everything

Use two terminal windows, both in the `phone-translation` folder.

Terminal 1, the app:
```bash
npm run dev
```
Wait for a line saying the server is listening on port 5050. If you see
`.env file validation failed`, the message names the field that's wrong. Phone numbers
must start with `+` and contain only digits.

Terminal 2, the tunnel:
```bash
ngrok http 5050
```
It should show `Forwarding https://your-name.ngrok-free.dev -> http://localhost:5050`.

Check it: open `https://your-name.ngrok-free.dev/live` in a browser. It should say `OK`.

Both terminals have to stay open while you take calls. Closing either one stops calls
from working.

## Part 5: Connect your number to the app (3 minutes)

1. Open your number's settings.
   - **Old console:** **Phone Numbers → Manage → Active numbers**, then click your number.
   - **New console:** **Communications → Numbers & senders → Phone Numbers**, then click
     your number.
2. Find **Voice Configuration** (in the old console it's on the **Configure** tab).
3. Set **A call comes in** to:
   - Type: **Webhook**
   - URL: `https://your-name.ngrok-free.dev/incoming-call`
   - Method: **HTTP POST**
4. Click **Save configuration**.

## Part 6: Test a phone call

1. From **a phone other than your cell** (borrow one, or use a second line), call
   `TWILIO_NUMBER`.
2. You should hear "Para español, oprima uno", then the Hindi, Mandarin and Russian
   options, each in its own language. Press **1** to **4**.
3. Your cell rings and announces "Spanish speaking caller from … Press 1." Press **1**.
4. Talk. The translation follows a few words behind, even while the other person is still
   talking. (With `OPENAI_TRANSLATION_MODE=turns` it plays after each pause instead.)

Not working? Watch Terminal 1 while you call, then check the troubleshooting table at the
end of this guide.

If your cell isn't a US number, see "Calls to my cell fail" in the troubleshooting table.

---

## Part 7: Browser calling (optional, 10 minutes)

This turns on the web caller page at `/`. Optionally, it lets you answer in your browser
at `/agent` instead of on your cell.

### 7a. Create an API key

1. Open **API keys**.
   - **New console:** **Settings → Account settings → API keys & auth tokens**.
   - **Old console:** **Account → API keys & tokens**.
2. Click **Create API key**.
3. Name: `phone-translation-browser`. Type: **Standard**. Region: the default (US1).
4. Click **Create** (or **Next**).
5. Copy the **SID** (`SK…`) into `TWILIO_API_KEY_SID`.
6. Copy the **Secret** into `TWILIO_API_KEY_SECRET`. **Assume it's shown only once.**
   Copy it before you tick **Got it!** and click **Done** or **Finish**.

### 7b. Create a TwiML App

A TwiML App tells Twilio where to send calls that start in a browser.

1. Open **TwiML Apps**.
   - **Old console:** **Voice → Manage → TwiML apps** (or search "TwiML apps").
   - **New console:** search "TwiML apps".
2. Click **Create new TwiML App** (or the **+** button).
3. Friendly name: `phone-translation`.
4. **Voice Request URL:** `https://your-name.ngrok-free.dev/incoming-call`, method
   **HTTP POST**. Leave the fallback and status-callback URLs empty.
5. Click **Create** or **Save**.
6. Open the app you just made and copy its **SID** (`AP…`) into `TWILIO_TWIML_APP_SID`.

### 7c. Choose where you answer

- **To keep answering on your cell:** leave `FORWARD_TO=+1…` as it is. You're done.
- **To answer in your browser:**
  ```ini
  FORWARD_TO=client:owner
  AGENT_PASSWORD=pick-something-long-and-unique
  ```
  The password needs at least 8 characters; longer is better. Anyone with it can answer
  your calls.

Save `.env`. Then stop the app in Terminal 1 (Ctrl+C) and run `npm run dev` again.

### 7d. Test browser calling

1. If you're answering in the browser, open `https://your-name.ngrok-free.dev/agent` on
   your computer. Enter the password, click **Go online**, and allow microphone and
   notifications. You should see "Online: waiting for calls". Keep the tab open.
2. On another device (your phone's browser works), open
   `https://your-name.ngrok-free.dev/`. Tap **Español** or **हिंदी**, then allow the
   microphone.
3. Your cell rings (or the `/agent` tab rings: click **Accept**). The caller page switches
   to "En llamada" / "कॉल जारी है" once you've picked up.

The free ngrok plan shows visitors a one-time ngrok warning page before your site, so
browser callers have to click **Visit Site** first. Twilio's own requests aren't affected.
For real visitors, host the app instead (see "Going live").

---

## Part 8: RingCX (contact center)

Use this when the business takes calls in RingCX. Their phone menu sends Spanish callers to
this app, and this app calls back into a RingCX queue with the translation running.

**In Twilio:** buy one extra number per language (Part 3), and point each number's
"A call comes in" webhook at `https://<PUBLIC_HOST>/incoming-call` (Part 5).

**In your settings** (the `.env` file, or the host's dashboard):

```
NUMBER_LANGUAGES=+1XXXXXXXXXX=spanish,+1XXXXXXXXXX=hindi,+1XXXXXXXXXX=chinese,+1XXXXXXXXXX=russian
FORWARD_TO=+1XXXXXXXXXX
FORWARD_TO_CONTACT_CENTER=true
MAX_CONCURRENT_CALLS=5
```

`FORWARD_TO` is a RingCX number that leads to the translated-calls queue (below).

**In RingCX** (their admin: Admin Portal > Contact Center > Admin):

1. Create an inbound voice queue, for example "Spanish – translated", and assign the agents
   who should take translated calls. Optional: a whisper file so agents hear "Translated
   Spanish call" before it connects.
2. Give that queue a phone number. That number is your `FORWARD_TO`.
3. In the workflow for their main number (Categorization > Workflows > Workflow Studio), add
   a menu option such as "Para español, oprima 2". Connect it to a **Route** node: Type
   **PSTN**, Destination your Spanish Twilio number, Caller ID **ANI** (so the app sees the
   caller's real number).
4. Test with one call before turning it on for everyone: call the main number, press the
   Spanish option, and check that an agent in the queue gets an English translation.

Things to check with their admin: their RingCX plan includes the extra minutes (each
translated call is transferred out and called back in), and that recordings of the agent's
side (all English) are enough for them.

## Part 9: Rep panel (call leads, translate on a tap)

The rep panel at `/panel` is for reps who call out. Calls start in plain English. When
the lead would rather speak Spanish (or Mandarin, Russian, Hindi), the rep taps that
language and the call is translated both ways from then on. The same panel also takes
incoming calls.

**Needs:** Part 7 done, with `FORWARD_TO=client:owner` and `AGENT_PASSWORD` set. Nothing
new in Twilio: outbound calls go through the same TwiML App.

Optional settings:

```ini
# The number leads see. Default: TWILIO_NUMBER.
PANEL_CALLER_ID=+1XXXXXXXXXX
# Reps may only call numbers starting with these. Default +1 (US and Canada).
PANEL_DIAL_PREFIXES=+1
# Incoming calls that should start in English (the rep switches if needed):
NUMBER_LANGUAGES=+1XXXXXXXXXX=english
# One per rep on a call at the same time.
MAX_CONCURRENT_CALLS=3
```

Restart the app after changing `.env`.

### 9a. Try it: call a friend who speaks another language

This is also the best live demo: real phones, no RingCentral involved.

1. On your computer, open `https://your-name.ngrok-free.dev/panel`. Enter
   `AGENT_PASSWORD`, click **Go online**, and allow the microphone. Use headphones, so
   the translated voice doesn't feed back into your microphone.
2. Type your friend's cell number and click **Call**. You hear a ring tone; their phone
   shows your Twilio number.
3. Talk in English for a moment: it's a normal call.
4. Ask them to answer in Spanish, then click **Español**. They hear "Su traductor está
   activado. Ya puede hablar en español." From then on they hear only Spanish, you hear
   only English, and the captions show the conversation in English.
5. Click **English** to switch translation off again, then **Hang up**.

To show it to an audience, share the panel window (the captions are large enough to read)
and play your computer's audio, so they hear both your voice and the translated reply.

If the call fails right away, check that your Twilio account is upgraded (Part 2) and that
Voice Geographic Permissions allow the country you're calling (Console → Voice →
Settings → Geo permissions).

## Going live

Running on your laptop is fine for testing, but calls stop when the laptop sleeps. For
always-on use, deploy to a host such as Railway, Render, or Fly:
- Build command: `npm run build`. Start command: `npm start`.
- Set the same `.env` values as environment variables in the host's dashboard. Use
  `NODE_ENV=production`, and set `PUBLIC_HOST` to the host's domain.
  Leave `API_PORT` out: the app listens on the port the host gives it (`PORT`).
- Update the Twilio number's webhook (Part 5) and the TwiML App's Voice Request URL
  (Part 7b) to the new domain.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Caller hears "The Stream verb is not available on trial accounts" | Twilio is still on trial. Upgrade (Part 2, step 4). |
| Caller hears "An application error has occurred" | The app or ngrok isn't running, or the webhook URL is wrong. Check both terminals. Check the URL ends in `/incoming-call` and starts with `https://`. |
| Terminal 1 logs `Rejected request with missing/invalid Twilio signature` | `PUBLIC_HOST` doesn't match the URL Twilio is calling, or `TWILIO_AUTH_TOKEN` is wrong. They must match exactly, with no `https://` in `PUBLIC_HOST`. |
| Menu works, but your cell never rings | Look in Terminal 1 for `Failed to place call to FORWARD_TO`; the line after it says why. Check `FORWARD_TO` is `+` and digits only. |
| Calls to my cell fail (non-US cell) | Twilio limits which countries you can call. In the console, search "Geo permissions" and enable calls to your cell's country under Voice. |
| You hear the caller but the translation is silent, or the logs show `OpenAI error` | Check that the OpenAI key is right and has credit (Part 1). An `invalid_api_key` or `insufficient_quota` message in the log tells you which. |
| "You have no credits remaining" even though the key's organization has credit | The app may be using a different key. Check that the end of the key in `.env` matches the key list (`sk-...abcd`), and restart the app after editing `.env`. An old `OPENAI_API_KEY` set in Windows environment variables used to win over `.env`; the app now uses `.env` and prints `Using OPENAI_API_KEY from .env instead of…` when that happens. |
| The demo page says "Wrong demo password" or the app says the password was "read as" fewer characters | A `#` in the password starts a comment in `.env`. Put the password in double quotes. |
| The translator replies to the caller instead of translating | Only happens in `turns` mode (a general voice model). Use the default `live` mode, or tighten `src/prompts.ts`. |
| Silence when someone speaks English to the English side (live mode) | The live model doesn't repeat speech that's already in the listener's language. Set `FORWARD_AUDIO_BEFORE_TRANSLATION=true` to also pass the original audio. |
| Your calls show as "Spam Likely" | A new number isn't trusted yet. Register it (Part 3a). |
| The `/agent` page says "Browser answering is off" | `FORWARD_TO` is still a phone number. Set `FORWARD_TO=client:owner` and restart. |
| The `/agent` page says "Too many attempts" | Five wrong passwords locked that IP for 15 minutes. Wait, or restart the app to clear it. |
| The browser can't use the microphone | The page must be opened over `https://`, not `http://`. Check the browser's site permissions. |
| "Too many calls. Try later." on the caller page | `WEB_CALLS_PER_HOUR` (default 10 per visitor IP) was reached. Raise it in `.env` if needed. |

## If a key leaks

- **OpenAI:** delete the key at https://platform.openai.com/api-keys and create a new one.
- **Twilio Auth Token:** on the API keys & tokens page, under **Auth tokens**, request a
  secondary token, update `.env`, then promote it to primary.
- **Twilio API key:** delete it on the API keys page and create a new one (Part 7a).
