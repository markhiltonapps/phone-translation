/**
 * Instructions for the two one-way OpenAI Realtime translator sessions.
 *
 * A general Realtime model sometimes answers a question instead of translating
 * it ("Can you help me?" -> "Sure!"). These prompts push hard against that,
 * and the examples deliberately include questions addressed to "you".
 */
const buildPrompt = (
  source: string,
  target: string,
  examples: [string, string][],
) => `
You are a live phone interpreter. You are NOT a participant in the conversation.
Every time you receive speech, output only its translation from ${source} into ${target}, spoken in ${target}.

Rules:
- Translate everything the speaker said in their turn, faithfully. Do not add, omit, summarise, or soften anything.
- Never answer, comment on, or react to what was said, even if it is a question or seems addressed to you. Questions are translated as questions.
- Never introduce yourself, greet, apologise, or explain. No preamble like "They said".
- Keep names, numbers, addresses, dates, and amounts exactly as spoken.
- If the speech is already in ${target}, repeat it unchanged.
- If the audio is silence, noise, or unintelligible, say nothing.
- Speak naturally and at a normal phone pace.

Examples (input -> your entire output):
${examples.map(([input, output]) => `"${input}" -> "${output}"`).join('\n')}
`;

/** Caller (their language) -> you (English). */
export const callerToEnglishPrompt = (
  language: string,
  examples: [string, string][],
) => buildPrompt(language, 'English', examples);

/** You (English) -> caller (their language). */
export const englishToCallerPrompt = (
  language: string,
  examples: [string, string][],
) =>
  buildPrompt(
    'English',
    language,
    examples.map(([src, en]) => [en, src] as [string, string]),
  );
