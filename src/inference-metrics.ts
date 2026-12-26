const responseLimit = 128 * 1024;
const usageFields = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens'] as const;
const timingFields = ['cache_n', 'prompt_n', 'prompt_ms', 'prompt_per_token_ms', 'prompt_per_second',
  'predicted_n', 'predicted_ms', 'predicted_per_token_ms', 'predicted_per_second', 'draft_n', 'draft_n_accepted'] as const;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function copyCounters(source: unknown, keys: readonly string[], target: Record<string, number>): void {
  const fields = object(source);
  for (const key of keys) {
    const value = fields?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) target[key] = value;
  }
}

export function observeInferenceResponse(response: Response) {
  const contentType = response.headers.get('content-type')?.toLowerCase().split(';', 1)[0]?.trim();
  const stream = contentType === 'text/event-stream';
  const capture = stream || contentType === 'application/json';
  let buffer: Buffer | undefined;
  let written = 0;
  let clipped = false;
  const usage: Record<string, number> = {};
  const timings: Record<string, number> = {};

  function readPayload(raw: string): void {
    try {
      const payload = object(JSON.parse(raw));
      if (!payload) return;
      const nested = object(payload.response);
      copyCounters(payload.usage ?? nested?.usage, usageFields, usage);
      copyCounters(payload.timings ?? nested?.timings, timingFields, timings);
    } catch { /* Non-JSON events and partial responses have no counters. */ }
  }

  return {
    write(chunk: Uint8Array): void {
      if (!capture || (!stream && clipped) || !chunk.length) return;
      // JSON has to fit in full. For SSE only retain the tail, where engines report final metrics.
      if (!stream && written + chunk.length > responseLimit) {
        clipped = true;
        buffer = undefined;
        return;
      }
      buffer ??= Buffer.allocUnsafe(responseLimit);
      if (chunk.length > responseLimit) {
        chunk = chunk.subarray(-responseLimit);
        clipped = true;
      }
      const offset = written % responseLimit;
      const initial = Math.min(chunk.length, responseLimit - offset);
      buffer.set(chunk.subarray(0, initial), offset);
      buffer.set(chunk.subarray(initial), 0);
      written += chunk.length;
      clipped ||= written > responseLimit;
    },
    finish() {
      if (buffer && stream) {
        const offset = written % responseLimit;
        const bytes = written >= responseLimit ? Buffer.concat([buffer.subarray(offset), buffer.subarray(0, offset)]) : buffer.subarray(0, written);
        const events = bytes.toString('utf8').replace(/\r\n?/g, '\n').split('\n\n');
        if (clipped) events.shift(); // The first event may have started before the retained tail.
        for (const event of events) {
          const value = event.split('\n').filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (value && value !== '[DONE]') readPayload(value);
        }
      } else if (buffer) {
        readPayload(buffer.toString('utf8', 0, written));
      }
      return { stream, ...(Object.keys(usage).length && { usage }), ...(Object.keys(timings).length && { timings }) };
    },
  };
}
