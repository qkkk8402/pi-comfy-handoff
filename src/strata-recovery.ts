const ENGINE_DIED = /\bthe engine stopped unexpectedly\b/i;
const ENGINE_STOPPED_WHILE_WAITING = /\bthe engine stopped while this request waited; it was not sent\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function knownDeathMessage(value: unknown): boolean {
  return typeof value === 'string' && (ENGINE_DIED.test(value) || ENGINE_STOPPED_WHILE_WAITING.test(value));
}

/** Match Strata's server_error payload, including the wrapper used by the Responses API. */
export function isStrataEngineDeathPayload(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const error = isRecord(payload.error) ? payload.error : undefined;
  if (error && error.type === 'server_error' && knownDeathMessage(error.message)) return true;

  // Responses API emits {type:"response.failed",response:{error:{...}}}.
  if (payload.type === 'response.failed') {
    const response = isRecord(payload.response) ? payload.response : undefined;
    const responseError = response && isRecord(response.error) ? response.error : undefined;
    if (responseError?.code === 'server_error' && knownDeathMessage(responseError.message)) return true;
    if (responseError?.type === 'server_error' && knownDeathMessage(responseError.message)) return true;
  }
  return false;
}

/** Only a failed Strata load carrying its explicit engine-death response is retryable. */
export function isStrataLoadFailure(error: unknown): boolean {
  return isRecord(error) && error.strataEngineDeath === true;
}

export interface StrataEngineDeathObserver {
  write(chunk: Uint8Array): void;
  finish(): void;
}

/** Observe error bodies while allowing the caller to forward the original response bytes unchanged. */
export function createStrataEngineDeathObserver(response: Response, callback: () => void): StrataEngineDeathObserver | undefined {
  const maxBufferedBytes = 128 * 1024;
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  const sse = contentType.includes('text/event-stream');
  const jsonError = response.status >= 500 && contentType.includes('json');
  if (!sse && !jsonError) return undefined;

  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let dataLength = 0;
  let dataCount = 0;
  let eventName = '';
  let fired = false;
  let discardSseEvent = false;
  let skipSseLine = false;
  let jsonTooLarge = false;
  const notifyIfDeath = (payload: unknown, event?: string) => {
    if (fired || !isStrataEngineDeathPayload(payload)) return;
    if (event && event !== 'error' && event !== 'response.failed' && (payload as Record<string, unknown>).type !== 'response.failed') return;
    fired = true;
    try { callback(); } catch { /* recovery notification must not interrupt proxying */ }
  };
  const consumeSseEvent = () => {
    if (dataLines.length) {
      const raw = dataLines.join('\n').trim();
      if (raw && raw !== '[DONE]') {
        try { notifyIfDeath(JSON.parse(raw), eventName); } catch { /* ignore non-JSON SSE events */ }
      }
    }
    dataLines = [];
    dataLength = 0;
    dataCount = 0;
    eventName = '';
    discardSseEvent = false;
  };
  const consumeSseLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length > maxBufferedBytes) { discardSseEvent = true; dataLines = []; dataLength = 0; dataCount = 0; eventName = ''; return; }
    if (!line) { consumeSseEvent(); return; }
    if (discardSseEvent || line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') {
      dataLength += value.length + 1;
      dataCount++;
      if (dataLength > maxBufferedBytes || dataCount > 4096) { discardSseEvent = true; dataLines = []; dataLength = 0; dataCount = 0; eventName = ''; }
      else dataLines.push(value);
    }
  };
  const consumeSseText = (text: string, final = false) => {
    if (skipSseLine) {
      const newline = text.indexOf('\n');
      if (newline < 0) return;
      text = text.slice(newline + 1);
      skipSseLine = false;
    }
    let start = 0;
    let newline: number;
    while ((newline = text.indexOf('\n', start)) >= 0) {
      consumeSseLine(buffer + text.slice(start, newline));
      if (fired) return;
      buffer = '';
      start = newline + 1;
    }
    buffer += text.slice(start);
    if (buffer.length > maxBufferedBytes) {
      discardSseEvent = true; buffer = ''; dataLines = []; dataLength = 0; dataCount = 0; eventName = ''; skipSseLine = true;
    }
    if (final) {
      if (buffer && !discardSseEvent) consumeSseLine(buffer);
      consumeSseEvent();
      buffer = '';
    }
  };
  const jsonChunks: Uint8Array[] = [];
  let jsonLength = 0;
  return {
    write(chunk) {
      if (fired) return;
      if (sse) consumeSseText(decoder.decode(chunk, { stream: true }));
      else {
        if (jsonTooLarge) return;
        if (jsonLength + chunk.byteLength > maxBufferedBytes) {
          jsonTooLarge = true; jsonChunks.length = 0; return;
        }
        jsonChunks.push(chunk.slice());
        jsonLength += chunk.byteLength;
      }
    },
    finish() {
      if (fired || jsonTooLarge) return;
      if (sse) consumeSseText(decoder.decode(), true);
      else {
        const bytes = new Uint8Array(jsonLength);
        let offset = 0;
        for (const chunk of jsonChunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        try { notifyIfDeath(JSON.parse(new TextDecoder().decode(bytes))); } catch { /* ignore invalid/non-JSON bodies */ }
      }
    },
  };
}
