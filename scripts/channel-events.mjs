// HAR-594: every channel event the client sees is a model turn over its whole context, and a human line that lands
// during such a turn waits for it. So the bridge drops events that never need a reply and keeps only the transcript
// fields an agent acts on; the gateway's timing fields stay in its own logs and in replay_meeting_events.

const FINAL_FIELDS = ['speaker', 'text', 'segment_id', 'seq', 'addressed', 'overlaps_bot_speech'];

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
  return { content: JSON.stringify(kept), meta: settled === 'false' ? { ...rest, turn_settled: settled } : rest };
}
