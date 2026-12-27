// HAR-594: every channel event the client sees is a model turn over its whole context, and a human line that lands
// during such a turn waits for it. So the bridge drops events that never need a reply and keeps only the transcript
// fields an agent acts on; the gateway's timing fields stay in its own logs and in replay_meeting_events.

const FINAL_FIELDS = ['speaker', 'text', 'segment_id', 'seq', 'addressed', 'overlaps_bot_speech'];

/** A value of `missedEarlier`: the agent read all that get_recent_context returns, but the call has older lines. */
export const OLDER_LINES = 'older_lines';

// The rule is in the mark itself: as a rule of the skill alone, a fork did not follow it (evals/answers, older-fork-*).
const OLDER_LINES_HINT = 'No tool returns them, so do not read again. If the answer is not in what you have: a fork says "Let me check." and sends main an ASK before it says it did not hear it; without a fork, say only that you did not hear it.';

const MIN_WORDS = 3;
// Words no Russian sentence with English terms has; an English sentence nearly always has one.
const ENGLISH_GRAMMAR = new Set(('the a an is are was were be do does did has have had will would can could should what when where who why how which '
  + 'it he she we they you i my your our his her their this that and or of to in on for with from about not').split(' '));
const wordsOf = (text) => text.toLowerCase().match(/\p{L}+/gu) ?? [];

// Words that show a language Harvest does not speak. A copy of the gateway's list (harvest-bot, src/shared/config/SpokenLanguages.ts),
// which decides what `speak` refuses: change both.
const OTHER_LANGUAGE_WORDS = [
  'que qué está están cómo muy más hola gracias pero también puedes puede quiero nosotros porque dónde cuándo tengo tenemos hacer decirme reunión semana sobre todos ahora ayer estamos tiene decir desde bueno primero nada algo eso esto',
  'que não você também muito obrigado obrigada olá isso está mais uma nós estamos temos quero pode dizer reunião semana sobre agora ontem',
  'que je nous vous avec cette bonjour bonsoir merci dans sont peux peut faire être très aussi réunion semaine tous pourquoi maintenant hier',
  'ist nicht ich und wir für auf auch haben hast kannst können über aber danke warum heute gestern woche letzte sagen kurz bitte',
  'sono grazie questo questa anche noi puoi cosa abbiamo sulla dirmi perché quando ieri oggi riunione settimana ciao',
  'jest się że czy jak dla mnie cześć dziękuję jestem mamy możesz jesteś powiedzieć dzisiaj wczoraj proszę tydzień',
  'bir için çok değil merhaba nasıl teşekkürler hafta misin mısın önemli geçen bugün neden toplantı',
  'untuk tidak dengan saya akan sudah bisa dari kami semua minggu lalu terima kasih apakah rapat kita',
  'привіт дякую що щоб чи який які можеш можемо мені але якщо потрібно розповісти вирішили тижня сьогодні вчора зараз тільки щодо',
  'што гэта калі прывітанне дзякуй трэба можаш сёння якія вельмі зрабіць',
  'het een niet wij voor zijn hebben maar ook dank kunt naar goed jullie wat deze kunnen vergadering waarom vandaag',
].map((words) => new Set(words.split(' ')));
const NEITHER = 'English: Harvest speaks only English and Russian, and this line is in neither';

/** Whether a line is surely neither English nor Russian: mostly another script, or three words only another language has. */
function neitherLanguage(text) {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.filter((letter) => !/[\p{Script=Latin}\p{Script=Cyrillic}]/u.test(letter)).length > letters.length / 2) return true;
  const words = text.toLowerCase().match(/[\p{L}'’]+/gu) ?? [];
  const english = words.filter((word) => ENGLISH_GRAMMAR.has(word)).length;
  return OTHER_LANGUAGE_WORDS.some((distinctive) => {
    const hits = words.filter((word) => distinctive.has(word));
    return new Set(hits).size >= 3 && hits.length / words.length >= 0.2 && hits.length > 3 * english;
  });
}

/** Adds the words of every speaker and participant name in a parsed event or result to `meetingNames`. */
export function noteNames(value, meetingNames) {
  for (const [key, entry] of Object.entries(value ?? {})) {
    if ((key === 'speaker' || key === 'name') && typeof entry === 'string') wordsOf(entry).forEach((word) => meetingNames.add(word));
    else if (entry && typeof entry === 'object') noteNames(entry, meetingNames);
  }
}

/**
 * A hint at the language to answer a line in, told by its script: a model that has heard a Russian call keeps answering in
 * Russian when an English line comes. Names say nothing about the language, so they do not count. A short or unclear line
 * gets no hint: a wrong one is worse than none. A line in a third language is answered in English.
 */
function answerIn({ text }, meetingNames) {
  if (typeof text !== 'string') return {};
  if (neitherLanguage(text)) return { answer_in: NEITHER };
  const words = wordsOf(text).filter((word) => !meetingNames.has(word));
  if (words.length < MIN_WORDS) return {};
  const cyrillic = words.filter((word) => /\p{Script=Cyrillic}/u.test(word)).length;
  const latin = words.filter((word) => /\p{Script=Latin}/u.test(word)).length;
  const english = words.some((word) => ENGLISH_GRAMMAR.has(word));
  if (latin === words.length && english) return { answer_in: 'the language of this line (Latin script, not Russian)' };
  // Russian grammar around English terms ("Что с deployment pipeline status?") is Russian.
  if (cyrillic > latin || (cyrillic >= 2 && !english)) return { answer_in: 'the language of this line (Cyrillic script)' };
  return {};
}

/**
 * What the bridge adds to a line the agent is to answer: answer_in, and missed_earlier while a part of the call is not in
 * what the agent has, or older_lines_unread when only lines it cannot read any more are missing. The agent cannot tell
 * that by itself, and would deny what somebody said in that part.
 */
function replyHints(line, meetingNames, missedEarlier) {
  if (line.is_self || line.addressed === false || line.stop_only) return {}; // stop_only: nothing to answer
  const missed = missedEarlier === OLDER_LINES ? { older_lines_unread: OLDER_LINES_HINT } : missedEarlier ? { missed_earlier: true } : {};
  return { ...answerIn(line, meetingNames), ...missed };
}

/** Adds the reply hints to the final lines of a replay_meeting_events or next_utterance result; anything else stays as it is. */
export function withReplyHints(result, meetingNames = new Set(), missedEarlier = false) {
  const mark = (line) => (line && line.is_final !== false ? { ...line, ...replyHints(line, meetingNames, missedEarlier) } : line);
  const markAll = (value) => {
    noteNames(value, meetingNames);
    return { ...value,
      ...(Array.isArray(value.events) ? { events: value.events.map((entry) => (entry?.event === 'transcript_final' ? { ...entry, payload: mark(entry.payload) } : entry)) } : {}),
      ...(Array.isArray(value.utterances) ? { utterances: value.utterances.map(mark) } : {}) };
  };
  const inText = (item) => {
    if (item.type !== 'text') return item;
    try { return { ...item, text: JSON.stringify(markAll(JSON.parse(item.text))) }; } catch { return item; }
  };
  return { ...result, ...(result.content ? { content: result.content.map(inText) } : {}),
    ...(result.structuredContent ? { structuredContent: markAll(result.structuredContent) } : {}) };
}

/** Returns the params to forward to the client, or null when the event needs no reply and must not wake it. */
export function compactChannelEvent(params, meetingNames = new Set(), missedEarlier = false) {
  const meta = params.meta ?? {};
  if (meta.event === 'active_speaker') return null;
  // A Harvest speak that played to the end. Native (Live) receipts carry `source` and always pass.
  if (meta.event === 'speech_terminal' && meta.status === 'completed' && !meta.source) return null;
  let line;
  try { line = JSON.parse(params.content); } catch { return params; }
  if (!line || typeof line !== 'object') return params;
  noteNames(line, meetingNames); // participant events name people who have not spoken yet
  if (meta.event !== 'transcript_final') return params;
  const kept = Object.fromEntries(FINAL_FIELDS.filter((key) => line[key] !== undefined).map((key) => [key, line[key]]));
  const { segment_id: _segment, turn_settled: settled, ...rest } = meta;
  return { content: JSON.stringify({ ...kept, ...replyHints({ ...line, is_self: line.is_self || meta.is_self === 'true' }, meetingNames, missedEarlier) }),
    meta: settled === 'false' ? { ...rest, turn_settled: settled } : rest };
}
