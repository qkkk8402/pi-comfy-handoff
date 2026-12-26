import { link, mkdir, open, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export type LoraDownloadErrorCode =
  | 'invalid_url' | 'unsupported_source' | 'unsafe_redirect' | 'not_public' | 'not_found'
  | 'hf_access_required' | 'hf_access_denied'
  | 'civitai_key_required' | 'civitai_auth_failed' | 'civitai_forbidden'
  | 'too_large' | 'invalid_file' | 'file_exists' | 'timeout' | 'upstream' | 'io';

/** A download failure with a safe, URL- and path-free message for callers. */
export class LoraDownloadError extends Error {
  override name = 'LoraDownloadError';
  constructor(readonly code: LoraDownloadErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

const timeoutMs = 10 * 60 * 1000;
const maxRedirects = 5;
const maxHeaderBytes = 4 * 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

type Source = 'huggingface' | 'civitai';

function fail(code: LoraDownloadErrorCode): never {
  const messages: Record<LoraDownloadErrorCode, string> = {
    invalid_url: 'The download URL is invalid.',
    unsupported_source: 'Only Hugging Face and Civitai model downloads are supported.',
    unsafe_redirect: 'The download redirected to an unsupported host.',
    not_public: 'The model is not publicly downloadable.',
    not_found: 'The model file was not found.',
    hf_access_required: 'Hugging Face denied anonymous access (401/403). Verify the repository, revision and file path. For restricted files, request access and set HF_TOKEN on the manager.',
    hf_access_denied: 'Hugging Face denied access with the configured token (401/403). Check the URL, token read permissions and gated repository approval.',
    civitai_key_required: 'Set CIVITAI_API_KEY in the manager environment and retry.',
    civitai_auth_failed: 'Civitai rejected the configured API key. Check the key and retry.',
    civitai_forbidden: 'Civitai denied access to this model for the configured API key.',
    too_large: 'The model file exceeds the configured size limit.',
    invalid_file: 'The download is not a valid LoRA safetensors file.',
    file_exists: 'A file with that name already exists.',
    timeout: 'The model download timed out.',
    upstream: 'The model provider could not complete the download.',
    io: 'The model file could not be saved.',
  };
  throw new LoraDownloadError(code, messages[code]);
}

function provider(url: URL): Source {
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port) fail('invalid_url');
  if (url.hostname === 'huggingface.co' && /^\/[^/]+\/[^/]+\/resolve\/[^/]+\/.+\.safetensors$/i.test(url.pathname)) {
    if ([...url.searchParams].some(([key, value]) => key.toLowerCase() !== 'download' || value.toLowerCase() !== 'true')) fail('unsupported_source');
    return 'huggingface';
  }
  if (url.hostname === 'civitai.com' && /^\/api\/download\/models\/\d+\/?$/.test(url.pathname)) {
    const allowedQuery = new Set(['type', 'format', 'size', 'fp']);
    if ([...url.searchParams].some(([key, value]) => !allowedQuery.has(key.toLowerCase()) || !/^[a-z0-9_-]{1,32}$/i.test(value))) fail('not_public');
    return 'civitai';
  }
  fail('unsupported_source');
}

/** Validate and normalize a provider URL without embedded credentials. */
export function validateLoraDownloadUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { fail('invalid_url'); }
  provider(url);
  return url.toString();
}

function allowedHost(source: Source, hostname: string): boolean {
  if (source === 'huggingface') {
    return hostname === 'huggingface.co'
      || /^[a-z]{2}\.aws\.cdn\.hf\.co$/.test(hostname)
      || hostname === 'cdn-lfs.huggingface.co'
      || hostname === 'cdn-lfs-us-1.huggingface.co'
      || /^([a-z0-9-]+\.)?xethub\.hf\.co$/.test(hostname);
  }
  return hostname === 'civitai.com'
    || hostname === 'b2.civitai.com'
    || /^civitai-delivery-worker-[a-z0-9-]+\.[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(hostname);
}

function safeFilename(response: Response, url: URL, sourceUrl: URL, source: Source): string {
  const disposition = response.headers.get('content-disposition') ?? '';
  let candidate: string | undefined;
  const encoded = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  const plain = disposition.match(/filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
  try {
    if (encoded) candidate = decodeURIComponent(encoded.trim());
    else if (plain) candidate = plain[1] ?? plain[2];
    else {
      const filenameUrl = source === 'huggingface' ? sourceUrl : url;
      candidate = decodeURIComponent(filenameUrl.pathname.slice(filenameUrl.pathname.lastIndexOf('/') + 1));
    }
  } catch { fail('invalid_file'); }
  if (!candidate) fail('invalid_file');
  const normalized = candidate.replaceAll('\\', '/');
  if (basename(normalized) !== normalized) fail('invalid_file');
  if (Buffer.byteLength(candidate) > 240 || !/^[\p{L}\p{N}\[][\p{L}\p{M}\p{N} ._()\[\]-]*\.safetensors$/iu.test(candidate) || /[. ]\.safetensors$/i.test(candidate)) {
    fail('invalid_file');
  }
  return candidate;
}

function validateSafetensors(header: Buffer, fileBytes: number): void {
  if (header.length < 10) fail('invalid_file');
  const headerSize = Number(header.readBigUInt64LE(0));
  if (!Number.isSafeInteger(headerSize) || headerSize < 2 || headerSize > maxHeaderBytes || header.length < 8 + headerSize) fail('invalid_file');
  let parsed: unknown;
  try { parsed = JSON.parse(header.subarray(8, 8 + headerSize).toString('utf8')); }
  catch { fail('invalid_file'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('invalid_file');
  const entries = Object.entries(parsed as Record<string, unknown>);
  const tensors = entries.filter(([key]) => key !== '__metadata__');
  const tensorKeys = new Set(tensors.map(([key]) => key));
  const pairs: Array<[string, string]> = [
    ['.lora_up.weight', '.lora_down.weight'],
    ['_lora.up.weight', '_lora.down.weight'],
    ['.lora_B.weight', '.lora_A.weight'],
    ['.lora.up.weight', '.lora.down.weight'],
    ['.lora_B', '.lora_A'],
    ['.lora_linear_layer.up.weight', '.lora_linear_layer.down.weight'],
    ['.lora_B.default.weight', '.lora_A.default.weight'],
  ];
  const hasPair = [...tensorKeys].some((key) => pairs.some(([up, down]) =>
    key.endsWith(up) ? tensorKeys.has(`${key.slice(0, -up.length)}${down}`)
      : key.endsWith(down) && tensorKeys.has(`${key.slice(0, -down.length)}${up}`)));
  if (!tensors.length || !hasPair) fail('invalid_file');
  let lastOffset = 0;
  for (const [, value] of tensors) {
    if (!value || typeof value !== 'object' || !Array.isArray((value as Record<string, unknown>).shape)
      || !Array.isArray((value as Record<string, unknown>).data_offsets)) fail('invalid_file');
    const tensor = value as Record<string, unknown>;
    const shape = tensor.shape as unknown[];
    const offsets = tensor.data_offsets as unknown[];
    if (!shape.every((dimension) => Number.isSafeInteger(dimension) && (dimension as number) >= 0)
      || offsets.length !== 2 || !offsets.every((offset) => Number.isSafeInteger(offset) && (offset as number) >= 0)
      || (offsets[0] as number) > (offsets[1] as number)
      || (offsets[1] as number) > fileBytes - 8 - headerSize
      || typeof tensor.dtype !== 'string') fail('invalid_file');
    lastOffset = Math.max(lastOffset, offsets[1] as number);
  }
  if (lastOffset !== fileBytes - 8 - headerSize) fail('invalid_file');
}

/** Download a Hugging Face or Civitai LoRA into directory without replacing existing files. */
export async function downloadLora(url: string, directory: string, maxBytes: number, civitaiApiKey?: string, hfToken?: string): Promise<{ filename: string; bytes: number }> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be a positive safe integer');
  let target: URL;
  let source: Source;
  try {
    target = new URL(url);
    source = provider(target);
  } catch (error) {
    if (error instanceof LoraDownloadError) throw error;
    fail('invalid_url');
  }
  const sourceUrl = new URL(target);
  const credential = source === 'huggingface' ? hfToken : civitaiApiKey;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  let temporary: string | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    let response: Response | undefined;
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      if (target.protocol !== 'https:' || target.port || !allowedHost(source, target.hostname) || target.username || target.password) fail('unsafe_redirect');
      const initialCivitaiRequest = source === 'civitai' && redirects === 0;
      response = await fetch(target, {
        ...(initialCivitaiRequest && civitaiApiKey ? { headers: { authorization: `Bearer ${civitaiApiKey}` } } : {}),
        redirect: 'manual', signal: controller.signal,
      });
      // Keep public files accessible even with a stale token. Authenticate
      // only at the original resolve URL, never on a CDN or redirect.
      if (source === 'huggingface' && redirects === 0 && (response.status === 401 || response.status === 403)) {
        await response.body?.cancel();
        if (!hfToken) fail('hf_access_required');
        response = await fetch(sourceUrl, {
          headers: { authorization: `Bearer ${hfToken}` }, redirect: 'manual', signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          fail('hf_access_denied');
        }
      }
      if (initialCivitaiRequest && (response.status === 401 || response.status === 403)) {
        if (!civitaiApiKey) fail('civitai_key_required');
        fail(response.status === 401 ? 'civitai_auth_failed' : 'civitai_forbidden');
      }
      if (!redirectStatuses.has(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === maxRedirects) fail('unsafe_redirect');
      if (credential && location.includes(credential)) fail('unsafe_redirect');
      try { target = new URL(location, target); }
      catch { fail('unsafe_redirect'); }
    }
    if (!response) fail('upstream');
    if (response.status === 401 || response.status === 403) fail('not_public');
    if (response.status === 404 || response.status === 410) fail('not_found');
    if (!response.ok || !response.body) fail('upstream');
    const declared = response.headers.get('content-length');
    if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) fail('too_large');
    const filename = safeFilename(response, target, sourceUrl, source);
    if (credential && filename.includes(credential)) fail('invalid_file');
    await mkdir(directory, { recursive: true });
    const destination = resolve(directory, filename);
    temporary = resolve(directory, `.${randomUUID()}.part`);
    handle = await open(temporary, 'wx', 0o600);
    reader = response.body.getReader();
    let bytes = 0;
    const prefix: Buffer[] = [];
    let prefixLength = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) fail('too_large');
      if (prefixLength < 8 + maxHeaderBytes) {
        const take = value.subarray(0, Math.min(value.byteLength, 8 + maxHeaderBytes - prefixLength));
        prefix.push(Buffer.from(take)); prefixLength += take.byteLength;
      }
      await handle.writeFile(value);
    }
    validateSafetensors(Buffer.concat(prefix, prefixLength), bytes);
    await handle.sync();
    await handle.close(); handle = undefined;
    try { await link(temporary, destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('file_exists');
      throw error;
    }
    await rm(temporary, { force: true }); temporary = undefined;
    return { filename, bytes };
  } catch (error) {
    if (error instanceof LoraDownloadError) throw error;
    if (timedOut) fail('timeout');
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') fail('file_exists');
    if (error instanceof TypeError && /fetch|network/i.test(error.message)) fail('upstream');
    throw new LoraDownloadError('io', 'The model file could not be saved.');
  } finally {
    clearTimeout(timer);
    controller.abort();
    try { await reader?.cancel(); } catch { /* response already closed */ }
    try { await handle?.close(); } catch { /* best effort cleanup */ }
    if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
  }
}
