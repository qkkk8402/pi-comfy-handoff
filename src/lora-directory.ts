import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { loopbackHost } from './manager-config.js';
import type { ManagerConfig } from './types.js';

function requireLocalComfy(config: ManagerConfig): void {
  const base = new URL(config.comfyuiUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || !loopbackHost(base.hostname)) {
    throw new Error('Automatic LoRA directory discovery requires a trusted local ComfyUI URL');
  }
}

async function existingDirectory(value: unknown): Promise<string | undefined> {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) return undefined;
  try {
    const actual = await realpath(value);
    if (!(await stat(actual)).isDirectory()) return undefined;
    return actual;
  } catch { return undefined; }
}

async function request(fetchImpl: typeof fetch, url: string, config: ManagerConfig): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/json', ...(config.comfyApiKey ? { authorization: `Bearer ${config.comfyApiKey}` } : {}) },
    redirect: 'error',
    signal: AbortSignal.timeout(config.timeouts.requestMs),
  });
  if (!response.ok) throw new Error('ComfyUI directory lookup failed');
  return response.json();
}

async function fromFolderPaths(fetchImpl: typeof fetch, config: ManagerConfig): Promise<string | undefined> {
  const payload = await request(fetchImpl, `${config.comfyuiUrl}/internal/folder_paths`, config);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const loras = (payload as Record<string, unknown>).loras;
  return Array.isArray(loras) ? existingDirectory(loras[0]) : undefined;
}

async function fromExperimentModels(fetchImpl: typeof fetch, config: ManagerConfig): Promise<string | undefined> {
  const payload = await request(fetchImpl, `${config.comfyuiUrl}/experiment/models`, config);
  if (!Array.isArray(payload)) return undefined;
  const entry = payload.find((item) => item && typeof item === 'object' && !Array.isArray(item)
    && (item as Record<string, unknown>).name === 'loras') as Record<string, unknown> | undefined;
  return Array.isArray(entry?.folders) ? existingDirectory(entry.folders[0]) : undefined;
}

/** Discover a model directory from the trusted local ComfyUI configuration. */
export async function discoverLoraDirectory(config: ManagerConfig, fetchImpl: typeof fetch): Promise<string> {
  // Validate trust before making any request; this function never probes remote ComfyUI hosts.
  requireLocalComfy(config);
  try {
    const directory = await fromFolderPaths(fetchImpl, config);
    if (directory) return directory;
  } catch { /* older ComfyUI releases may not expose this endpoint */ }
  try {
    const directory = await fromExperimentModels(fetchImpl, config);
    if (directory) return directory;
  } catch { /* caller reports the unavailable automatic target as 503 */ }
  throw new Error('ComfyUI did not report an existing absolute LoRA directory');
}
