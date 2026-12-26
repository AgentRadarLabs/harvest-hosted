// HAR-594: every channel event the client sees is a model turn over its whole context, and a human line that lands
// during such a turn waits for it. So the bridge drops events that never need a reply and keeps only the transcript
// fields an agent acts on; the gateway's timing fields stay in its own logs and in replay_meeting_events.

const FINAL_FIELDS = ['speaker', 'text', 'segment_id', 'seq', 'addressed', 'overlaps_bot_speech'];

/**
 * The language to answer a line in, told by its script: a model that has heard a Russian call keeps answering in Russian
 * when an English line comes. A Russian line may be mostly English terms, so any Cyrillic word decides.
 */
function answerIn({ text, is_self: self, addressed }) {
  if (typeof text !== 'string' || self || addressed === false) return {};
  if (/\p{Script=Cyrillic}{2}/u.test(text)) return { answer_in: 'the language of this line (Cyrillic script)' };
  if (/\p{Script=Latin}{2}/u.test(text)) return { answer_in: 'the language of this line (Latin script, not Russian)' };
  return {};
}

/** Adds answer_in to the final lines of a replay_meeting_events or next_utterance result; anything else stays as it is. */
export function withAnswerLanguage(result) {
  const mark = (line) => (line && line.is_final !== false ? { ...line, ...answerIn(line) } : line);
  const markAll = (value) => ({ ...value,
    ...(Array.isArray(value.events) ? { events: value.events.map((entry) => (entry?.event === 'transcript_final' ? { ...entry, payload: mark(entry.payload) } : entry)) } : {}),
    ...(Array.isArray(value.utterances) ? { utterances: value.utterances.map(mark) } : {}) });
  const inText = (item) => {
    if (item.type !== 'text') return item;
    try { return { ...item, text: JSON.stringify(markAll(JSON.parse(item.text))) }; } catch { return item; }
  };
  return { ...result, ...(result.content ? { content: result.content.map(inText) } : {}),
    ...(result.structuredContent ? { structuredContent: markAll(result.structuredContent) } : {}) };
}

/** Returns the params to forward to the client, or null when the event needs no reply and must not wake it. */
export function compactChannelEvent(params) {
  const meta = params.meta ?? {};
  if (meta.event === 'active_speaker') return null;
  // A Harvest speak that played to the end. Native (Live) receipts carry `source` and always pass.
  if (meta.event === 'speech_terminal' && meta.status === 'completed' && !meta.source) return null;
  if (meta.event !== 'transcript_final') return params;
  let line;
  try { line = JSON.parse(params.content); } catch { return params; }
  if (!line || typeof line !== 'object') return params;
  const kept = Object.fromEntries(FINAL_FIELDS.filter((key) => line[key] !== undefined).map((key) => [key, line[key]]));
  const { segment_id: _segment, turn_settled: settled, ...rest } = meta;
  return { content: JSON.stringify({ ...kept, ...answerIn({ ...line, is_self: line.is_self || meta.is_self === 'true' }) }), meta: settled === 'false' ? { ...rest, turn_settled: settled } : rest };
}
