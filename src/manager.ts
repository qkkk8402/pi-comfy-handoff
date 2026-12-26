import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ComfyClient } from './comfy.js';
import { loadManagerConfig, loopbackHost, parseManagerArgs } from './manager-config.js';
import { LlamaRouterClient } from './llama.js';
import { ManagedLlm } from './managed-llm.js';
import { StrataProcess } from './strata-process.js';
import { downloadLora, LoraDownloadError } from './lora.js';
import { discoverLoraDirectory } from './lora-directory.js';
import { DEFAULT_OFFLOAD_MAX_SECONDS, Offload } from './offload.js';
import { Runner, type RunState } from './runner.js';
import { createStrataEngineDeathObserver } from './strata-recovery.js';
import { InferenceWait } from './inference-wait.js';
import { observeInferenceResponse } from './inference-metrics.js';
import { errorCode, ManagerLogger, safeEndpoint, type LogSink } from './logger.js';
import { createVramMonitor, type VramMonitor } from './vram.js';
import type { ComfyAdapter, LlamaAdapter, ManagerConfig, Workflow } from './types.js';

const BODY_LIMIT = 10 * 1024 * 1024;
const SAFE_HEADERS = ['accept-ranges', 'cache-control', 'content-disposition', 'content-length', 'content-range', 'content-type'];

interface ModelOperation {
  id: string;
  operation: 'load' | 'unload' | 'connect' | 'recover';
  model: string;
  state: 'accepted' | 'running' | 'complete' | 'failed';
  phase: string;
  startedAt: number;
  elapsedMs: number;
  error?: string;
}

export interface ManagerDependencies {
  comfy?: ComfyClient & ComfyAdapter;
  llama?: LlamaRouterClient & LlamaAdapter;
  vram?: VramMonitor;
  fetchImpl?: typeof fetch;
  downloadLora?: typeof downloadLora;
  verifyAutoload?: boolean;
  logSink?: LogSink;
}

export interface ManagerServer {
  server: Server;
  start(): Promise<void>;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: { message } });
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > BODY_LIMIT) throw new Error('Request body exceeds 10 MiB');
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  try { return JSON.parse(raw); }
  catch { throw new Error('Request body must be valid JSON'); }
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function authMatches(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const value = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  const a = Buffer.from(value);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function withPrefix(base: string, path: string): string {
  const upstream = new URL(base);
  const suffix = new URL(path, 'http://manager.invalid');
  upstream.pathname = `${upstream.pathname.replace(/\/$/, '')}${suffix.pathname}`;
  upstream.search = suffix.search;
  return upstream.toString();
}

async function pipeResponse(response: Response, res: ServerResponse, keepReading = false, observer?: ReturnType<typeof createStrataEngineDeathObserver>,
  onChunk?: (chunk: Uint8Array) => void): Promise<void> {
  res.writeHead(response.status, response.statusText, Object.fromEntries(
    SAFE_HEADERS.flatMap(name => { const value = response.headers.get(name); return value === null ? [] : [[name, value]]; }),
  ));
  if (!response.body) { res.end(); return; }
  for await (const chunk of response.body) {
    observer?.write(chunk);
    onChunk?.(chunk);
    if (res.destroyed || res.writableEnded) {
      if (!keepReading) return;
      continue;
    }
    try {
      if (!res.write(chunk)) await waitForDrainOrClose(res);
    } catch (error) {
      if (!keepReading || (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_DESTROYED') throw error;
    }
  }
  observer?.finish();
  if (!res.destroyed && !res.writableEnded) res.end();
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      res.off('drain', onDrain); res.off('close', onClose); res.off('error', onError);
      resolve();
    };
    const onDrain = () => done();
    const onClose = () => done();
    const onError = () => done();
    res.once('drain', onDrain); res.once('close', onClose); res.once('error', onError);
  });
}

async function readResponse(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!response.ok) throw new Error(`Upstream returned HTTP ${response.status}: ${body.slice(0, 500)}`);
  if (!body.trim()) return undefined;
  try { return JSON.parse(body); }
  catch { throw new Error('Upstream returned invalid JSON'); }
}

function isInference(path: string, method: string): boolean {
  return method === 'POST' && ['/v1/chat/completions', '/v1/completions', '/completion'].includes(path);
}

function managementPath(path: string): boolean {
  return path === '/models/load' || path === '/models/unload';
}

function storedWorkflowPath(encoded: string): string | undefined {
  let decoded: string;
  try { decoded = decodeURIComponent(encoded); } catch { return undefined; }
  // ComfyUI unquotes its userdata path again. Reject percent signs to prevent
  // double-encoded traversal and keep the only exposed directory unambiguous.
  if (decoded.includes('%') || decoded.includes('\\') || /[\u0000-\u001f\u007f]/.test(decoded)) return undefined;
  const parts = decoded.split('/');
  if (parts[0] !== 'workflows' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..')) return undefined;
  if (!parts.at(-1)?.endsWith('.json')) return undefined;
  return decoded;
}

function publicState<T extends RunState | { state: 'idle'; phase: 'idle' }>(state: T): T {
  if (!('completed' in state)) return state;
  const completed = state.completed.map(item => ({ ...item, outputs: item.outputs.map(output => {
    if (!record(output)) return {};
    return Object.fromEntries(['nodeId', 'filename', 'subfolder', 'type'].flatMap(key =>
      typeof output[key] === 'string' ? [[key, output[key]]] : [],
    ));
  }) }));
  return { ...state, completed } as T;
}

export function createManager(config: ManagerConfig, dependencies: ManagerDependencies = {}): ManagerServer {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const downloadLoraFile = dependencies.downloadLora ?? downloadLora;
  const strata = config.llmBackend === 'strata';
  const managedConfig = config.managedLlm ?? config.strata;
  const managedLabel = config.managedLlm ? 'managed LLM' : 'managed Strata';
  const managedModelIds = managedConfig ? Object.keys(managedConfig.models) : [];
  const isStrataModel = (model: string) => config.managedLlm
    ? config.managedLlm.models[model]?.backend === 'strata'
    : strata;
  const logger = new ManagerLogger(config.logLevel ?? 'info', dependencies.logSink);
  const inferenceMetrics = process.env.COMFY_INFERENCE_METRICS === '1' && !['silent', 'error'].includes(config.logLevel ?? 'info');
  const timers = new Set<NodeJS.Timeout>();
  const redactSecrets = (input: string): string => {
    let detail = input;
    for (const secret of [config.token, config.comfyApiKey, config.llamaApiKey, config.civitaiApiKey, config.hfToken]) {
      if (secret) detail = detail.split(secret).join('[redacted]');
    }
    return detail.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  };
  const redactClientError = (error: unknown): string => redactSecrets(error instanceof Error ? error.message : String(error))
    .replace(/[\r\n\t]+/g, ' ').slice(0, 1000);
  const safeModelId = (id: unknown): string => {
    if (id === undefined) return '<default>';
    if (typeof id !== 'string') return '<invalid>';
    if (id.length > 4096) return `<oversized: ${id.length} characters>`;
    const redacted = redactSecrets(id)
      .replace(/(\b(?:api[_-]?key|token|password|secret)=)[^\s&#]+/gi, '$1[redacted]')
      .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
      .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1[redacted]');
    let escaped = '';
    for (const character of redacted) {
      const value = /[\u007f-\u009f\u2028\u2029\p{Cf}]/u.test(character)
        ? `\\u{${character.codePointAt(0)!.toString(16)}}`
        : JSON.stringify(character).slice(1, -1);
      if (escaped.length + value.length > 96) return `"${escaped}…"`;
      escaped += value;
    }
    return `"${escaped}"`;
  };
  const modelDetails = (name: string): string => {
    const preset = config.managedLlm?.models[name];
    const backend = preset?.backend ?? config.llmBackend ?? 'llama.cpp';
    return `public=${safeModelId(name)} native=${safeModelId(preset?.model ?? name)} backend=${backend}`;
  };
  const unknownManagedModel = (operation: 'infer' | 'connect' | 'load' | 'unload', requested: unknown): string => {
    const available = managedModelIds.slice(0, 6).map(safeModelId).join(', ');
    const suffix = managedModelIds.length > 6 ? `, +${managedModelIds.length - 6} more` : '';
    const error = `Unknown ${managedLabel} model`;
    const matches = typeof requested === 'string' && config.managedLlm
      ? managedModelIds.filter(name => config.managedLlm!.models[name]!.model === requested) : [];
    const hint = matches.length ? ` nativeIdMatches=[${matches.slice(0, 3).map(safeModelId).join(', ')}]` : '';
    logger.log('error', `model ${operation} rejected: ${error} requested=${safeModelId(requested)} available=[${available}${suffix}]${hint}`);
    return error;
  };
  const safeError = (error: unknown): string => {
    const shaped = error as { name?: unknown; status?: unknown; messages?: unknown; body?: unknown } | null;
    if (shaped && (shaped.name === 'ComfyJobError' || shaped.name === 'ComfyHttpError')) {
      return shaped.name === 'ComfyJobError' ? 'ComfyUI generation failed' : `ComfyUI returned HTTP ${typeof shaped.status === 'number' ? shaped.status : 'error'}`;
    }
    if (shaped && shaped.name === 'LlamaRouterError' && typeof shaped.status === 'number') return `llama-server returned HTTP ${shaped.status}`;
    let detail = error instanceof Error ? error.message : String(error);
    const comfyHttp = detail.match(/ComfyUI (\/\S+) returned HTTP (\d+):/i);
    if (comfyHttp) return `ComfyUI ${comfyHttp[1]} returned HTTP ${comfyHttp[2]}`;
    const llamaHttp = detail.match(/(GET|POST|PUT|DELETE) (\/\S+) failed \((\d+)\):/i);
    if (llamaHttp) return `llama-server ${llamaHttp[1]} ${llamaHttp[2]} returned HTTP ${llamaHttp[3]}`;
    if (/ComfyUI job .* failed:/i.test(detail)) return 'ComfyUI generation failed';
    detail = detail.replace(/Upstream returned HTTP (\d+):[\s\S]*/i, 'Upstream returned HTTP $1');
    return redactClientError(detail).slice(0, 240) || errorCode(error);
  };
  const comfy = dependencies.comfy ?? new ComfyClient(config.comfyuiUrl, {
    requestMs: config.timeouts.requestMs, generationMs: config.timeouts.generationMs,
    pollMs: config.timeouts.pollMs, settleMs: config.timeouts.settleMs,
    outputDir: undefined, apiKey: config.comfyApiKey, dedicatedServer: true,
  }) as ComfyClient & ComfyAdapter;
  const llamaOptions = {
    backend: config.llmBackend, fetchImpl,
    reportExit: (name: string, code: number | null, signal: NodeJS.Signals | null) => {
      logger.log('error', `managed process exited unexpectedly model=${safeModelId(name)} code=${code} signal=${signal}`);
    },
    onModelMismatch: (name: string, reported: string[]) => {
      logger.log('error', `model upstream mismatch ${modelDetails(name)} reported=[${reported.slice(0, 6).map(safeModelId).join(', ')}] total=${reported.length}`);
    },
    requestMs: config.timeouts.requestMs, modelMs: config.timeouts.modelMs, pollMs: config.timeouts.pollMs,
    apiKey: config.llamaApiKey,
    onDiagnostic: (message: string) => logger.log(/retry=1|recoveredAfter=|retryFailed=|failed elapsed=.*(?:code=|cause=)|timeout=.*cause=/.test(message) ? 'info' : 'debug', `llama ${redactClientError(message)}`),
  };
  const router = dependencies.llama ?? new LlamaRouterClient(config.llamaServerUrl, llamaOptions);
  const managedLlm = config.managedLlm ? new ManagedLlm(config.managedLlm, config.llamaServerUrl, llamaOptions) : undefined;
  const llama = managedLlm ?? router;
  const strataProcess = config.strata ? new StrataProcess(config.strata, config.llamaServerUrl, router, llamaOptions.reportExit) : undefined;
  const managedProcess = managedLlm ?? strataProcess;
  let vram = dependencies.vram;
  const waitForVramRelease = async (minFreeMiB?: number): Promise<void> => {
    logger.log('info', `VRAM release wait begin mode=${minFreeMiB === undefined ? 'stability-only' : `minimum-free minFreeMiB=${minFreeMiB}`}`);
    let sampling = false;
    const sampleTimer = setInterval(() => {
      if (sampling || !vram || config.logLevel !== 'debug') return;
      sampling = true;
      void vram.read().then(value => logger.log('debug', `VRAM release wait sample ${JSON.stringify(value)}`)).catch(() => undefined).finally(() => { sampling = false; });
    }, 5_000);
    timers.add(sampleTimer);
    sampleTimer.unref();
    try {
      const sample = await vram?.read();
      if (sample) { logger.log('debug', `VRAM before release ${JSON.stringify(sample)}`); await vram!.waitForRelease(minFreeMiB); }
      else await comfy.waitForRelease?.(minFreeMiB);
      const after = await vram?.read().catch(() => undefined);
      if (after) logger.log('debug', `VRAM after release ${JSON.stringify(after)}`);
      logger.log('info', 'VRAM release wait end');
    } catch (error) { logger.log('error', `VRAM release wait failed: ${safeError(error)}`); throw error; }
    finally { clearInterval(sampleTimer); timers.delete(sampleTimer); }
  };
  const runner = new Runner(config, { comfy, llama, isStrataModel, waitForVramRelease, onState: state => {
    const detail = state.error ? ` error=${safeError(state.error)}` : '';
    logger.log(state.error ? 'error' : 'info', `run=${state.id} state=${state.state} phase=${state.phase} model=${state.model ?? 'unknown'} completed=${state.completed}${state.index === undefined ? '' : ` workflow=${state.index + 1}`}${detail}`);
  } });
  let acceptingInference = true;
  let inFlight = 0;
  let generating = false;
  const inferenceWait = new InferenceWait();
  let loraDownloadActive = false;
  let transition: 'generation' | 'model' | 'offload' | undefined;
  let autoConnectAvailable = true;
  const getTransition = (): 'generation' | 'model' | 'offload' | undefined => transition;
  let modelOperationState: ModelOperation | undefined;
  let automaticConnection: { modelId: string; task: Promise<void> } | undefined;
  let strataHandoff: { runId: string; model: string; attempted: boolean; needsReset: boolean } | undefined;
  const recentConnections = new Map<string, { requestedModel?: string; operation: ModelOperation }>();
  let ready = false;
  let job: { id: string; modelId?: string; workflows: Workflow[]; accepted: Promise<RunState>; task: Promise<RunState> } | undefined;
  let drainResolver: (() => void) | undefined;

  const listRoutedModels = async () => {
    if (!config.strata) return llama.listModels();
    const current = strataProcess?.currentModel;
    const [actual] = current ? await llama.listModels() : [];
    return Object.keys(config.strata.models).map(name => ({
      name,
      status: name === current && actual?.name === name ? actual.status : 'unloaded',
    }));
  };

  const waitForInference = async (timeoutMs?: number): Promise<void> => {
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    while (inFlight > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          drainResolver = resolve;
          if (deadline !== undefined) timer = setTimeout(
            () => reject(new Error('Timed out waiting for active inference to finish')),
            Math.max(0, deadline - Date.now()),
          );
        });
      } finally {
        drainResolver = undefined;
        if (timer) clearTimeout(timer);
      }
    }
  };
  const activeOperationDetail = (): string => transition === 'model' && modelOperationState
    ? `model "${modelOperationState.model}" phase=${modelOperationState.phase} elapsed=${Math.floor((Date.now() - modelOperationState.startedAt) / 1000)}s`
    : `${transition ?? 'GPU'} operation is active`;
  const ensureComfyIdle = async (): Promise<void> => {
    const queue = await comfy.queue();
    if (queue.running.length || queue.pending.length) throw new Error('ComfyUI queue is not empty');
  };
  const offload = new Offload(config.stateDir, config.llamaServerUrl, {
    async preflight(modelId) {
      const current = await runner.status();
      if (current.state === 'running' || current.state === 'recovery_required') throw new HttpError(409, 'Recover the active generation before offloading');
      await waitForInference(config.timeouts.modelMs);
      const models = await listRoutedModels();
      if (!models.some(model => model.name === modelId && model.status === 'loaded')) throw new HttpError(409, 'The requested model must be loaded before offloading');
      if (models.some(model => model.name !== modelId && model.status !== 'unloaded')) throw new HttpError(409, 'Other LLM models are resident');
      await ensureComfyIdle();
      if (!ready) throw new HttpError(503, 'Manager is shutting down');
    },
    unload: modelId => llama.unload(modelId),
    async waitForRelease() {
      const sample = await vram?.read();
      if (!sample && !comfy.waitForRelease) throw new Error('VRAM release telemetry is unavailable');
      await waitForVramRelease(config.generationMinFreeMiB ?? config.minFreeMiB);
      await ensureComfyIdle();
    },
    async readFreeMiB() { return (await vram?.read())?.freeMiB ?? await comfy.freeVramMiB?.(); },
    async restore(modelId, measuredMinimum) {
      const models = await listRoutedModels();
      if (models.some(model => model.name !== modelId && model.status !== 'unloaded')) throw new Error('Other LLM models are resident');
      if (models.some(model => model.name === modelId && model.status === 'loaded')) return;
      await ensureComfyIdle();
      const sample = await vram?.read();
      if (!sample && !comfy.waitForRelease) throw new Error('VRAM release telemetry is unavailable');
      await waitForVramRelease(Math.max(config.minFreeMiB ?? 0, measuredMinimum ?? 0));
      await ensureComfyIdle();
      await strataProcess?.start(modelId);
      await llama.load(modelId);
    },
    releaseGate(restored) {
      transition = undefined;
      if (restored) {
        acceptingInference = true;
        autoConnectAvailable = false;
        modelOperationState = undefined;
        strataHandoff = undefined;
      }
    },
    reportError(error) {
      logger.log('error', `VRAM offload failed: ${safeError(error)}`);
      return safeError(error);
    },
  });
  const endInference = (): void => {
    inFlight--;
    if (inFlight === 0) { drainResolver?.(); drainResolver = undefined; }
  };
  const trackStrataHandoff = (state: Awaited<ReturnType<Runner['status']>>): void => {
    if (!acceptingInference || !('model' in state) || !state.model || !isStrataModel(state.model) || strataHandoff?.runId === state.id) return;
    strataHandoff = { runId: state.id, model: state.model, attempted: state.strataRecoveryAttempted === true, needsReset: false };
  };
  const stateWithMetrics = async (operationId?: string): Promise<unknown> => {
    const state = await runner.status();
    let sample: unknown = { source: 'comfyui', available: false };
    try { sample = await vram?.read() ?? sample; }
    catch (error) { sample = { source: 'host', error: error instanceof Error ? error.message : 'VRAM telemetry unavailable' }; }
    const selected = operationId === undefined ? modelOperationState : recentConnections.get(operationId)?.operation;
    const operation = selected ? { ...selected, elapsedMs: selected.state === 'complete' || selected.state === 'failed' ? selected.elapsedMs : Date.now() - selected.startedAt } : undefined;
    return { ...publicState(state), inferenceRequests: inFlight, waitingInference: inferenceWait.size, vram: sample, managerPhase: transition ?? (acceptingInference ? 'llm_ready' : 'paused'), ...(operation ? { modelOperation: operation } : {}), offload: offload.get() };
  };
  const updateGate = async (state?: RunState): Promise<void> => {
    const current = state ?? await runner.status();
    const wasAccepting = acceptingInference;
    acceptingInference = ['complete', 'failed', 'cancelled', 'idle'].includes(current.state);
    trackStrataHandoff(current);
    transition = undefined;
    generating = false;
    inferenceWait.release();
    if (wasAccepting !== acceptingInference) logger.log('info', `inference ${acceptingInference ? 'resumed' : 'paused'} run=${'id' in current ? current.id : 'none'} state=${current.state}`);
  };
  const forward = async (req: IncomingMessage, res: ServerResponse, base: string, path: string, keepReading = false, rawBody?: string, onEngineDeath?: () => void): Promise<void> => {
    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'range']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    if (base === config.llamaServerUrl && config.llamaApiKey) headers.set('authorization', `Bearer ${config.llamaApiKey}`);
    if (base === config.comfyuiUrl && config.comfyApiKey) headers.set('authorization', `Bearer ${config.comfyApiKey}`);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const streamedBody = hasBody && rawBody === undefined;
    const body = rawBody ?? (streamedBody ? Readable.toWeb(req) as ReadableStream<Uint8Array> : undefined);
    let response: Response;
    const upstreamUrl = withPrefix(base, path);
    const inferencePath = path.split('?', 1)[0]!;
    const measure = inferenceMetrics && base === config.llamaServerUrl && isInference(inferencePath, req.method ?? '');
    const startedAt = measure ? performance.now() : undefined;
    const logMetrics = (fields: object) => {
      if (startedAt !== undefined) logger.log('info', `inference_metrics ${JSON.stringify({ path: inferencePath, wall_ms: Math.round(performance.now() - startedAt), ...fields })}`);
    };
    try {
      response = await fetchImpl(upstreamUrl, {
        method: req.method,
        headers,
        body,
        ...(streamedBody ? { duplex: 'half' } as RequestInit : {}),
        redirect: 'error',
      });
    } catch (error) {
      logMetrics({ outcome: 'upstream_unavailable' });
      const endpoint = new URL(upstreamUrl);
      const detail = error instanceof Error ? error.message : String(error);
      const cause = (error as Error & { cause?: NodeJS.ErrnoException })?.cause;
      const code = (error as NodeJS.ErrnoException)?.code ?? cause?.code;
      throw new Error(`${req.method} ${endpoint.origin}${endpoint.pathname} request to upstream failed${code ? ` (${code})` : ''}: ${detail}`);
    }
    const metrics = measure ? observeInferenceResponse(response) : undefined;
    let outcome = 'response';
    try {
      await pipeResponse(response, res, keepReading, onEngineDeath && createStrataEngineDeathObserver(response, onEngineDeath), metrics?.write);
    } catch (error) {
      outcome = 'response_interrupted';
      throw error;
    } finally {
      if (metrics) logMetrics({ status: response.status, outcome, ...metrics.finish() });
    }
  };

  const reserveModelConnection = (operation: 'connect' | 'recover', modelId?: string, id: string = randomUUID()): ModelOperation => {
    transition = 'model';
    acceptingInference = false;
    const op: ModelOperation = modelOperationState = { id, operation, model: modelId ?? '', state: 'accepted', phase: 'preparing', startedAt: Date.now(), elapsedMs: 0 };
    recentConnections.set(id, { operation: op, requestedModel: modelId });
    if (recentConnections.size > 64) {
      const oldest = recentConnections.keys().next().value;
      if (oldest !== undefined) recentConnections.delete(oldest);
    }
    return op;
  };

  const runModelConnection = async (op: ModelOperation, modelId?: string, reset = false, recoveryRunId?: string, restoreOnFailure = false): Promise<void> => {
    const phase = (value: string) => {
      op.phase = value;
      logger.log('info', `model ${op.operation} id=${op.id} phase=${value} elapsed=${Math.floor((Date.now() - op.startedAt) / 1000)}s`);
    };
    let previousModel: string | undefined;
    op.state = 'running';
    try {
      const runState = await runner.status();
      if (runState.state === 'running' || runState.state === 'recovery_required') throw new Error('Recover the active generation before connecting a model');
      phase('waiting_for_inference');
      await waitForInference(config.timeouts.modelMs);
      if (!ready) throw new Error('Manager is shutting down');
      phase('checking_model_catalog');
      const models = await listRoutedModels();
      const target = runner.resolveTarget(models, modelId ?? managedProcess?.currentModel ?? managedConfig?.defaultModel);
      if (!target) throw new Error('No llama-server model is available');
      if (!managedProcess && models.some(model => model.name !== target.name && model.status !== 'unloaded')) throw new Error('Other llama-server models are resident');
      if (recoveryRunId) await runner.markStrataRecoveryAttempted(recoveryRunId);
      op.model = target.name;
      logger.log('debug', `model ${op.operation} resolved requested=${safeModelId(modelId)} ${modelDetails(target.name)}`);
      if (reset || target.status !== 'loaded') {
        const queue = await comfy.queue();
        if (queue.running.length || queue.pending.length) throw new Error('ComfyUI queue is not empty');
        if (managedProcess && managedProcess.currentModel !== target.name) {
          const current = managedProcess.currentModel;
          await managedProcess.stop();
          if (restoreOnFailure && current && models.some(m => m.name === current && m.status === 'loaded')) {
            previousModel = current;
          }
        }
        if (reset && target.status === 'loaded') {
          phase('llama_unload'); await llama.unload(target.name);
        }
        phase('freeing_comfyui');
        await comfy.free();
        phase('waiting_for_vram');
        await waitForVramRelease(reset ? config.minFreeMiB : undefined);
      }
      phase('llama_load');
      if (!ready) throw new Error('Manager is shutting down');
      await strataProcess?.start(target.name);
      await runner.connect(target.name);
      if (strataHandoff?.model === target.name) strataHandoff.needsReset = false;
      else strataHandoff = undefined;
      op.state = 'complete';
      acceptingInference = true;
      phase('loaded');
    } catch (error) {
      let failure = redactClientError(error);
      // Keep the model reservation until rollback finishes. Never replay the request
      // against the old model or mark the requested switch as successful.
      if (ready && previousModel && managedProcess) {
        phase('restoring_previous_model');
        try {
          await managedProcess.stop();
          await ensureComfyIdle();
          await waitForVramRelease(config.minFreeMiB);
          await ensureComfyIdle();
          if (!ready) throw new Error('Manager is shutting down');
          await strataProcess?.start(previousModel);
          await runner.connect(previousModel);
          if (!ready || managedProcess.currentModel !== previousModel ||
              !(await listRoutedModels()).some(m => m.name === previousModel && m.status === 'loaded')) {
            throw new Error('Restored model is not ready');
          }
          acceptingInference = true;
          strataHandoff = undefined;
          phase('previous_model_restored');
          failure = `Switch failed. Restored previous model ${previousModel}. ${failure}`;
        } catch (rollbackError) {
          phase('previous_model_restore_failed');
          failure = `Switch failed. Could not restore ${previousModel}: ${redactClientError(rollbackError)}. ${failure}`;
        }
      }
      op.state = 'failed';
      op.error = redactClientError(failure);
      logger.log('error', `model ${op.operation} id=${op.id} requested=${safeModelId(modelId)} model=${safeModelId(op.model || undefined)} failed: ${safeError(error)}`);
      if (previousModel) throw new Error(op.error, { cause: error });
      throw error;
    } finally {
      op.elapsedMs = Date.now() - op.startedAt;
      transition = undefined;
    }
  };

  const handleStrataEngineDeath = (handoff: NonNullable<typeof strataHandoff>): void => {
    if (!ready || handoff !== strataHandoff || transition || runner.isBusy || !acceptingInference) return;
    handoff.needsReset = true;
    const op = reserveModelConnection('recover', handoff.model);
    if (handoff.attempted) {
      op.state = 'failed';
      op.phase = 'retry_limit';
      op.error = 'Strata stopped after the automatic recovery attempt. Reconnect the model through /comfy.';
      transition = undefined;
      logger.log('error', op.error);
      return;
    }
    handoff.attempted = true;
    void runModelConnection(op, handoff.model, true, handoff.runId).catch(() => undefined);
  };

  const proxyInference = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const paused = () => sendError(res, 503, !transition && modelOperationState?.state === 'failed'
      ? 'Model operation failed. Reconnect the model through /comfy.'
      : `LLM inference is paused while GPU models are switching${transition ? ` (${activeOperationDetail()})` : ''}`);
    if (ready && generating && transition === 'generation') {
      const pending = inferenceWait.park(res);
      if (pending) await pending;
      if (res.destroyed) return;
    }
    if (!ready || (!automaticConnection && (!acceptingInference || transition))) return paused();

    const rawBody = await readBody(req);
    let body: unknown;
    try { body = JSON.parse(rawBody); }
    catch { throw new HttpError(400, 'Inference request must be valid JSON'); }
    if (!record(body)) throw new HttpError(400, 'Inference request must be a JSON object');
    const requested = body.model;
    if (requested !== undefined && (typeof requested !== 'string' || !requested.trim())) {
      logger.log('error', `model infer rejected: invalid model requested=${safeModelId(requested)}`);
      sendError(res, 400, 'Invalid model'); return;
    }
    const conflict = () => sendError(res, 409, 'Requested model is not connected. Connect it through /comfy first');

    if (requested !== undefined && managedConfig && !Object.hasOwn(managedConfig.models, requested)) {
      sendError(res, 400, unknownManagedModel('infer', requested)); return;
    }

    // Join a switch already in progress, including one reserved during the catalog read.
    // A stale read cannot reserve a new operation or forward to a different server.
    for (;;) {
      if (!ready) return paused();
      const pending = automaticConnection;
      if (pending) {
        if (requested && requested !== pending.modelId) return conflict();
        await pending.task;
        if (managedProcess && managedProcess.currentModel !== pending.modelId) return paused();
        break;
      }
      if (!acceptingInference || transition) return paused();
      const previous = modelOperationState;
      let catalog;
      try {
        catalog = await listRoutedModels();
      } catch (error) {
        if (automaticConnection || previous !== modelOperationState) continue;
        throw error;
      }
      if (automaticConnection || previous !== modelOperationState) continue;
      if (!ready || !acceptingInference || transition) return paused();

      const loaded = catalog.filter(model => model.status === 'loaded');
      if (loaded.length && (!requested || loaded.some(model => model.name === requested))) {
        autoConnectAvailable = false;
        break;
      }
      if (loaded.length && (!managedConfig || config.autoSwitchModels === false)) return conflict();
      if (!loaded.length && !autoConnectAvailable) {
        sendError(res, 503, 'No model is connected. Connect a model through /comfy first'); return;
      }
      if (runner.isBusy || catalog.some(model => model.status !== 'loaded' && model.status !== 'unloaded')) return paused();
      let target;
      try { target = runner.resolveTarget(catalog, requested ?? managedProcess?.currentModel ?? managedConfig?.defaultModel); }
      catch (error) { throw new HttpError(400, redactClientError(error)); }
      if (!target) throw new HttpError(400, 'No model is available');

      autoConnectAvailable = false;
      const op = reserveModelConnection('connect', target.name);
      const task = runModelConnection(op, target.name).finally(() => { automaticConnection = undefined; });
      automaticConnection = { modelId: target.name, task };
      await task;
      if (managedProcess && managedProcess.currentModel !== target.name) return paused();
      break;
    }

    // The connection itself waits for in-flight requests to drain.
    if (!ready || !acceptingInference || transition) return paused();
    if (res.destroyed) return;
    const handoff = strataHandoff;
    inFlight++;
    try {
      const current = managedProcess?.currentModel;
      if (current !== undefined) logger.log('debug', `model infer resolved requested=${safeModelId(requested)} ${modelDetails(current)}`);
      const native = current === undefined ? undefined : config.managedLlm?.models[current]?.model;
      const upstreamBody = native && native !== requested ? JSON.stringify({ ...body, model: native }) : rawBody;
      await forward(req, res, config.llamaServerUrl, path, true, upstreamBody,
        handoff && (!requested || requested === handoff.model) ? () => handleStrataEngineDeath(handoff) : undefined);
    } finally { endInference(); }
  };

  const modelOperation = async (operation: 'load' | 'unload', name: unknown, res: ServerResponse): Promise<void> => {
    if (typeof name !== 'string' || !name.trim()) {
      logger.log('error', `model ${operation} rejected: model is required requested=${safeModelId(name)}`);
      sendError(res, 400, 'model is required'); return;
    }
    if (managedConfig && !Object.hasOwn(managedConfig.models, name)) { sendError(res, 400, unknownManagedModel(operation, name)); return; }
    if (transition || runner.isBusy) { sendError(res, 409, `Cannot ${operation} llama.cpp model "${name}": ${activeOperationDetail()}`); return; }
    autoConnectAvailable = false;
    transition = 'model'; acceptingInference = false;
    const startedAt = Date.now();
    const op: ModelOperation = modelOperationState = { id: randomUUID(), operation, model: name, state: 'accepted', phase: 'preparing', startedAt, elapsedMs: 0 };
    const log = (level: 'info' | 'error', phase: string, detail = '') => {
      op.phase = phase;
      logger.log(level, `model ${operation} model=${safeModelId(name)} state=${op.state} phase=${phase} elapsed=${Math.floor((Date.now() - startedAt) / 1000)}s${detail ? ` ${detail}` : ''}`);
    };
    if (operation === 'unload') {
      try {
        const runState = await runner.status();
        if (runState.state === 'running' || runState.state === 'recovery_required') throw new Error('Recover the active generation before changing models');
        log('info', 'checking_model_catalog');
        const models = await listRoutedModels();
        if (!models.some(model => model.name === name)) throw new Error(`llama-server model not found: ${name}`);
        op.state = 'running'; log('info', 'llama_unload');
        await waitForInference();
        if (!managedProcess || managedProcess.currentModel === name) await llama.unload(name);
        op.state = 'complete'; op.phase = 'unloaded'; op.elapsedMs = Date.now() - startedAt;
        acceptingInference = true; transition = undefined; sendJson(res, 200, { success: true, model: name, status: 'unloaded' });
      } catch (error) {
        op.state = 'failed'; op.elapsedMs = Date.now() - startedAt; op.error = redactClientError(error);
        acceptingInference = false; transition = undefined; log('error', 'failed', `error=${safeError(error)}`);
        sendError(res, 409, `Cannot unload llama.cpp model: ${op.error}`);
      }
      return;
    }
    // Reading the local run journal is a bounded preflight. Preserve the existing
    // recovery guard before acknowledging a model load, and check the reservation
    // again after the await because another operation may have won the race.
    let runState: Awaited<ReturnType<typeof runner.status>>;
    try { runState = await runner.status(); }
    catch (error) {
      transition = undefined; acceptingInference = false;
      op.state = 'failed'; op.phase = 'validation'; op.elapsedMs = Date.now() - startedAt; op.error = redactClientError(error);
      log('error', 'validation', `error=${safeError(error)}`);
      sendError(res, 502, `Cannot load llama.cpp model: ${op.error}`); return;
    }
    if (transition !== 'model' || modelOperationState !== op) { sendError(res, 409, `Cannot load llama.cpp model "${name}": ${activeOperationDetail()}`); return; }
    if (runState.state === 'running' || runState.state === 'recovery_required') {
      transition = undefined; acceptingInference = false;
      op.state = 'failed'; op.phase = 'validation'; op.elapsedMs = Date.now() - startedAt; op.error = 'Recover the active generation before changing models';
      sendError(res, 409, op.error); return;
    }
    sendJson(res, 202, { success: true, model: name, status: 'accepted', operation, modelOperation: { state: op.state, phase: op.phase } });
    const heartbeat = setInterval(() => log('info', op.phase), 10_000);
    heartbeat.unref(); timers.add(heartbeat);
    void (async () => {
      try {
        op.state = 'running';
        log('info', 'validating');
        const runState = await runner.status();
        if (runState.state === 'running' || runState.state === 'recovery_required') throw new Error('Recover the active generation before changing models');
        log('info', 'checking_model_catalog');
        const models = await listRoutedModels();
        const target = models.find(model => model.name === name);
        if (!target) throw new Error(`llama-server model not found: ${name}`);
        logger.log('debug', `model ${operation} resolved requested=${safeModelId(name)} ${modelDetails(target.name)}`);
        if (!managedProcess && models.some(model => model.name !== target.name && model.status !== 'unloaded')) throw new Error('Other llama-server models are resident');
        if (target.status !== 'loaded') {
          const queue = await comfy.queue();
          if (queue.running.length || queue.pending.length) throw new Error('ComfyUI queue is not empty');
        }
        log('info', 'waiting_for_inference');
        await waitForInference();
        if (target.status !== 'loaded') {
          if (managedProcess && managedProcess.currentModel !== target.name) await managedProcess.stop();
          log('info', 'freeing_comfyui'); await comfy.free();
          log('info', 'waiting_for_vram'); await waitForVramRelease();
        }
        log('info', `llama_${operation}`);
        if (!ready) throw new Error('Manager is shutting down');
        await strataProcess?.start(name);
        if (strataHandoff?.model !== name) strataHandoff = undefined;
        await llama[operation](name);
        op.state = 'complete'; op.phase = operation === 'load' ? 'loaded' : 'unloaded'; op.elapsedMs = Date.now() - startedAt;
        acceptingInference = true; transition = undefined; log('info', 'complete');
      } catch (error) {
        op.state = 'failed'; op.elapsedMs = Date.now() - startedAt; op.error = redactClientError(error);
        acceptingInference = false; transition = undefined; log('error', op.phase, `error=${safeError(error)}`);
      } finally { clearInterval(heartbeat); timers.delete(heartbeat); }
    })();
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const path = url.pathname;
      if (!authMatches(req, config.token)) { sendError(res, 401, 'Bearer token required'); return; }
      if (path === '/health' && req.method === 'GET') { sendJson(res, ready ? 200 : 503, { ready }); return; }
      if (path === '/status' && req.method === 'GET') { sendJson(res, 200, await stateWithMetrics(url.searchParams.get('operationId') ?? undefined)); return; }

      if (path === '/offload' && req.method === 'GET') {
        const id = url.searchParams.get('id');
        if (!id) { sendError(res, 400, 'Offload ID is required'); return; }
        const state = offload.get(id);
        if (!state) { sendError(res, 404, 'Unknown offload ID'); return; }
        // A remote agent cannot assume that its wall clock matches the GPU host.
        sendJson(res, 200, { ...state, remainingMs: Math.max(0, state.expiresAt - Date.now()) }); return;
      }
      if (req.method === 'POST' && ['/offload', '/offload/finish', '/offload/cancel', '/offload/hold', '/offload/resume'].includes(path)) {
        let body: unknown;
        try { body = await readJson(req); }
        catch (error) {
          if (error instanceof Error && error.message.includes('10 MiB')) throw error;
          throw new HttpError(400, 'Request body must be valid JSON');
        }
        if (!record(body) || typeof body.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(body.id)) {
          throw new HttpError(400, 'Expected a valid offload ID');
        }
        const id = body.id;
        const previous = offload.get(id);
        if (path === '/offload') {
          const { modelId, durationSeconds } = body;
          const maximum = config.offloadMaxSeconds ?? DEFAULT_OFFLOAD_MAX_SECONDS;
          if (typeof modelId !== 'string' || !modelId.trim() || typeof durationSeconds !== 'number' ||
              !Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > maximum) {
            throw new HttpError(400, `Expected modelId and durationSeconds between 1 and ${maximum}`);
          }
          if (previous) {
            if (!offload.matches(id, modelId, durationSeconds)) throw new HttpError(409, 'The offload ID is already in use');
          } else {
            if (!ready) throw new HttpError(503, 'Manager is unavailable');
            if (transition || runner.isBusy) throw new HttpError(409, `A GPU operation is already active (${activeOperationDetail()})`);
            transition = 'offload';
          }
          const state = await offload.start(id, modelId, durationSeconds);
          sendJson(res, 200, state);
          return;
        }
        if (!previous) throw new HttpError(404, 'Unknown offload ID');
        if (path === '/offload/hold' || path === '/offload/resume') {
          if (path === '/offload/hold' && previous.state === 'offloaded' && previous.mode === 'running' &&
              previous.expiresAt - Date.now() <= 60_000) {
            throw new HttpError(422, 'More than 60 seconds of remaining offload time is required to hold the lease');
          }
          const change = offload.changeMode(id, path === '/offload/hold' ? 'held' : 'running');
          if (!change) throw new HttpError(409, 'The offload lease cannot change mode');
          const state = await change;
          sendJson(res, 200, { ...state, remainingMs: Math.max(0, state.expiresAt - Date.now()) });
          return;
        }
        if (path === '/offload/finish' && body.requireHeld === true) {
          const finished = offload.finishHeld(id);
          if (!finished) throw new HttpError(409, 'Lease is no longer held');
          sendJson(res, 200, await finished);
          return;
        }
        const state = path === '/offload/finish' ? await offload.finish(id) : await offload.cancel(id);
        sendJson(res, 200, state);
        return;
      }

      if (path === '/models/lora/download' && req.method === 'POST') {
        if (!config.loraDownloadsEnabled) { sendError(res, 404, 'LoRA downloads are disabled'); return; }
        if (!loopbackHost(config.listenHost) && !config.token) {
          sendError(res, 403, 'LoRA downloads require a manager token on a non-loopback host'); return;
        }
        if (req.headers.origin !== undefined) { sendError(res, 403, 'Origin requests are not allowed'); return; }
        if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] ?? '')) {
          sendError(res, 415, 'Content-Type must be application/json'); return;
        }
        if (loraDownloadActive) { sendError(res, 409, 'A LoRA download is already in progress'); return; }
        loraDownloadActive = true;
        try {
          let body: unknown;
          try { body = await readJson(req); }
          catch (error) {
            if (error instanceof Error && error.message.includes('10 MiB')) throw new HttpError(413, error.message);
            throw new HttpError(400, 'Request body must be valid JSON');
          }
          if (!record(body) || typeof body.url !== 'string' || !body.url.trim()) {
            sendError(res, 400, 'url is required'); return;
          }
          let directory = config.loraDirectory;
          if (!directory) {
            try { directory = await discoverLoraDirectory(config, fetchImpl); }
            catch (error) {
              logger.log('error', `LoRA directory discovery failed: ${errorCode(error)}`);
              sendError(res, 503, 'Could not find the ComfyUI LoRA directory. Set loraDirectory in manager config.'); return;
            }
          }
          const result = await downloadLoraFile(body.url, directory, config.loraMaxBytes, config.civitaiApiKey, config.hfToken);
          sendJson(res, 200, result);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (error instanceof LoraDownloadError) {
            const status: Record<LoraDownloadError['code'], number> = {
              invalid_url: 400, unsupported_source: 400, unsafe_redirect: 400, not_public: 400,
              not_found: 404, too_large: 413, invalid_file: 422, file_exists: 409,
              timeout: 504, upstream: 502, io: 500,
              hf_access_required: 403, hf_access_denied: 403,
              civitai_key_required: 403, civitai_auth_failed: 403, civitai_forbidden: 403,
            };
            sendError(res, status[error.code], redactClientError(error.message));
          } else {
            logger.log('error', `LoRA download failed: ${errorCode(error)}`);
            sendError(res, 500, 'LoRA download failed');
          }
        } finally { loraDownloadActive = false; }
        return;
      }

      if (path === '/workflows' && req.method === 'GET') {
        if (url.search) { sendError(res, 400, 'Workflow listing does not accept options'); return; }
        await forward(req, res, config.comfyuiUrl, '/userdata?dir=workflows&recurse=true'); return;
      }
      if (path.startsWith('/workflows/')) {
        const workflowPath = storedWorkflowPath(path.slice('/workflows/'.length));
        if (!workflowPath) { sendError(res, 400, 'Workflow path must be a .json file under workflows/'); return; }
        if (req.method === 'GET' && !url.search) {
          await forward(req, res, config.comfyuiUrl, `/userdata/${encodeURIComponent(workflowPath)}`); return;
        }
        if (req.method === 'POST') {
          const overwriteValues = url.searchParams.getAll('overwrite');
          if ([...url.searchParams.keys()].length !== 1 || overwriteValues.length !== 1 || !['true', 'false'].includes(overwriteValues[0]!)) {
            sendError(res, 400, 'POST requires exactly one overwrite=true or overwrite=false option'); return;
          }
          let body: unknown;
          try { body = await readJson(req); }
          catch (error) {
            if (error instanceof Error && error.message.includes('10 MiB')) throw new HttpError(413, error.message);
            throw new HttpError(400, 'Workflow body must be valid JSON');
          }
          if (!record(body)) { sendError(res, 400, 'Workflow body must be a JSON object'); return; }
          await forward(req, res, config.comfyuiUrl, `/userdata/${encodeURIComponent(workflowPath)}?overwrite=${overwriteValues[0]}`, false, JSON.stringify(body)); return;
        }
        sendError(res, 405, 'Method not allowed'); return;
      }

      if (path === '/generate' && req.method === 'POST') {
        const body = await readJson(req);
        if (!record(body) || typeof body.id !== 'string' || !body.id.trim() || body.id.length > 256 || !Array.isArray(body.workflows) || body.workflows.length < 1 || body.workflows.length > 32) {
          sendError(res, 400, 'Expected { id, modelId?, workflows } with 1 to 32 workflows'); return;
        }
        const workflows = body.workflows as Workflow[];
        if (job && job.id === body.id) {
          const modelId = typeof body.modelId === 'string' ? body.modelId : undefined;
          if (job.modelId !== modelId || JSON.stringify(job.workflows) !== JSON.stringify(workflows)) { sendError(res, 409, 'The same job ID has different input'); return; }
          const state = await job.accepted;
          sendJson(res, state.state === 'complete' ? 200 : 202, { ...publicState(state), inferenceRequests: inFlight, vram: await vram?.read().catch(() => undefined) }); return;
        }
        if (transition || runner.isBusy) { sendError(res, 409, `A GPU operation is already active (${activeOperationDetail()})`); return; }
        if (managedProcess && !managedProcess.currentModel) {
          sendError(res, 409, `Connect a ${managedLabel} model before generating`); return;
        }
        autoConnectAvailable = false;
        modelOperationState = undefined;
        transition = 'generation'; acceptingInference = false;
        logger.log('info', `inference paused run=${body.id}`);
        let accept!: (state: RunState) => void;
        let reject!: (error: unknown) => void;
        let acceptedOnce = false;
        const acceptOnce = (state: RunState) => { if (!acceptedOnce) { acceptedOnce = true; accept(state); } };
        const accepted = new Promise<RunState>((resolve, rejectPromise) => { accept = resolve; reject = rejectPromise; });
        let current: Awaited<ReturnType<typeof runner.status>>;
        try { current = await runner.status(); }
        catch (error) {
          // The journal may be unreadable or malformed. Keep inference closed,
          // but release this in-memory reservation so /recover can be retried
          // after the operator repairs the journal.
          acceptingInference = false;
          transition = undefined;
          throw error;
        }
        if (current.state === 'running' || current.state === 'recovery_required') {
          transition = undefined; sendError(res, 409, 'An unfinished job must be recovered first'); return;
        }
        let lastProgressLog = 0;
        const task = runner.generate(workflows, {
          idempotencyKey: body.id,
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
          onProgress: value => {
            const now = Date.now();
            if (now - lastProgressLog < 1_000) return;
            lastProgressLog = now;
            if (config.logLevel === 'debug') {
              const data = record(value) ? value : {};
              const numeric = ['value', 'max', 'progress', 'percentage', 'elapsedMs'].flatMap(key => typeof data[key] === 'number' ? [`${key}=${data[key]}`] : []);
              const state = ['running', 'executing', 'success', 'complete', 'failed'].includes(String(data.state)) ? `state=${data.state}` : '';
              logger.log('debug', `generation progress run=${body.id}${state ? ` ${state}` : ''}${numeric.length ? ` ${numeric.join(' ')}` : ''}`);
            }
          },
          onAccepted: async state => {
            logger.log('info', `generation accepted run=${state.id} workflows=${workflows.length} model=${state.model ?? 'default'}`);
            acceptOnce(state);
            await waitForInference(config.timeouts.modelMs);
          },
        });
        generating = true;
        job = { id: body.id, modelId: typeof body.modelId === 'string' ? body.modelId : undefined, workflows: structuredClone(workflows), accepted, task };
        const startedAt = Date.now();
        const heartbeat = setInterval(() => {
          void (async () => {
            const sample = await vram?.read().catch(() => undefined);
            const mem = record(sample) ? Object.entries(sample).filter(([key, value]) => /free|used|total/i.test(key) && typeof value === 'number').map(([key, value]) => `${key}=${value}`).join(' ') : '';
            logger.log('info', `generation heartbeat run=${body.id} elapsed=${Math.floor((Date.now() - startedAt) / 1000)}s${mem ? ` ${mem}` : ''}`);
          })().catch(() => undefined);
        }, 30_000);
        heartbeat.unref();
        timers.add(heartbeat);
        void task.finally(() => { clearInterval(heartbeat); timers.delete(heartbeat); }).catch(() => undefined);
        void task.then(async state => { acceptOnce(state); await updateGate(state); }).catch(async error => {
          logger.log('error', `generation failed run=${body.id}: ${safeError(error)}`);
          if (!acceptedOnce && job?.id === body.id) job = undefined;
          try {
            await updateGate();
          } catch (gateError) {
            // A malformed or unreadable journal leaves the GPU state unknown.
            // Keep inference closed, but release this reservation so recovery
            // can be retried after the journal is repaired.
            acceptingInference = false;
            transition = undefined;
            generating = false;
            inferenceWait.release();
            logger.log('error', `generation gate remains closed; runner journal could not be read: ${safeError(gateError)}`);
          }
          if (!acceptedOnce) reject(new HttpError(409, error instanceof Error ? error.message : String(error)));
        });
        const state = await accepted;
        sendJson(res, state.state === 'complete' ? 200 : 202, { ...publicState(state), inferenceRequests: inFlight, vram: await vram?.read().catch(() => undefined) });
        return;
      }

      if (path === '/cancel' && req.method === 'POST') {
        const body = await readJson(req);
        if (getTransition() === 'model' || getTransition() === 'offload') { sendError(res, 409, 'Cannot cancel while a model operation is active'); return; }
        const current = await runner.status();
        // A model operation can reserve the gate while status() reads the journal.
        if (getTransition() === 'model' || getTransition() === 'offload') { sendError(res, 409, 'Cannot cancel while a model operation is active'); return; }
        if (record(body) && typeof body.id === 'string' && current.state !== 'idle' && body.id !== current.id) { sendError(res, 409, 'Unknown job ID'); return; }
        // For cancellation of a persisted run after restart, hold the GPU gate
        // until cleanup is confirmed. Active generation already owns its gate.
        const ownsGate = !runner.isBusy && !transition;
        if (ownsGate) { transition = 'generation'; acceptingInference = false; }
        logger.log('info', 'cancellation requested');
        void runner.cancel().then(async () => {
          // A standalone cancellation can finish recovery and restore the LLM.
          // Active generation owns its gate transition and will update it in its task handler.
          if (ownsGate && transition === 'generation') await updateGate();
        }).catch(error => {
          logger.log('error', `cancellation failed: ${safeError(error)}`);
          if (ownsGate && transition === 'generation') { acceptingInference = false; transition = undefined; }
        });
        sendJson(res, 202, await stateWithMetrics()); return;
      }
      if (path === '/recover' && req.method === 'POST') {
        const body = await readJson(req);
        const activeOffload = offload.get();
        if (activeOffload && offload.active) {
          if (record(body) && body.id !== undefined && body.id !== activeOffload.id) throw new HttpError(409, 'Unknown offload ID');
          if (activeOffload.state !== 'recovery_required') throw new HttpError(409, 'Finish the active VRAM offload first');
          const state = await offload.finish(activeOffload.id);
          sendJson(res, state.state === 'recovery_required' ? 503 : 200, state); return;
        }
        const current = await runner.status();
        if (record(body) && typeof body.id === 'string' && current.state !== 'idle' && body.id !== current.id) { sendError(res, 409, 'Unknown job ID'); return; }
        if (transition || runner.isBusy) { sendError(res, 409, `A GPU operation is already active (${activeOperationDetail()})`); return; }
        autoConnectAvailable = false;
        modelOperationState = undefined;
        transition = 'generation'; acceptingInference = false;
        logger.log('info', `recovery begin run=${current.state === 'idle' ? 'none' : current.id}`);
        const task = (async () => {
          if (strataProcess && current.state === 'recovery_required' && current.model) {
            await strataProcess.start(current.model);
          }
          return runner.recover();
        })();
        void task.then(async state => { logger.log('info', `recovery complete run=${state.id} state=${state.state}`); await updateGate(state); }).catch(error => { logger.log('error', `recovery failed: ${safeError(error)}`); acceptingInference = false; transition = undefined; });
        sendJson(res, 202, await stateWithMetrics()); return;
      }
      if (path === '/connect' && req.method === 'POST') {
        const body = await readJson(req);
        if (!record(body) || (body.operationId !== undefined && (typeof body.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(body.operationId)))) {
          sendError(res, 400, 'Expected { modelId?, operationId? }'); return;
        }
        const modelId = typeof body.modelId === 'string' ? body.modelId : undefined;
        if (managedConfig && body.modelId !== undefined && (!modelId || !Object.hasOwn(managedConfig.models, modelId))) {
          sendError(res, 400, unknownManagedModel('connect', body.modelId)); return;
        }
        const operationId = typeof body.operationId === 'string' ? body.operationId : undefined;
        const previous = operationId && recentConnections.get(operationId);
        if (previous) {
          if (previous.operation.operation !== 'connect' || previous.requestedModel !== modelId) { sendError(res, 409, 'The operation ID is already in use'); return; }
          sendJson(res, 202, { operationId }); return;
        }
        if (transition || runner.isBusy) { sendError(res, 409, `A GPU operation is already active (${activeOperationDetail()})`); return; }
        autoConnectAvailable = false;
        const reset = strataHandoff?.needsReset === true && (!modelId || modelId === strataHandoff.model);
        const op = reserveModelConnection('connect', modelId, operationId);
        if (operationId) {
          sendJson(res, 202, { operationId });
          void runModelConnection(op, modelId, reset, undefined, true).catch(() => undefined);
          return;
        }
        await runModelConnection(op, modelId, reset, undefined, true);
        sendJson(res, 200, { ready: true }); return;
      }

      const llamaPath = path.startsWith('/llama/') ? path.slice('/llama'.length) : undefined;
      if (llamaPath && ['true', '1'].includes(url.searchParams.get('autoload') ?? '')) { sendError(res, 400, 'Router autoload is disabled'); return; }
      if (llamaPath === '/models/sse' && req.method === 'GET') {
        sendError(res, 501, 'Model status SSE is unavailable through the manager; use the model catalog polling endpoint'); return;
      }
      if (llamaPath && isInference(llamaPath, req.method ?? 'GET')) { await proxyInference(req, res, `${llamaPath}${url.search}`); return; }
      if (llamaPath && managementPath(llamaPath) && req.method === 'POST') {
        const body = await readJson(req);
        if (!record(body)) { sendError(res, 400, 'Expected a model name'); return; }
        await modelOperation(llamaPath.endsWith('/load') ? 'load' : 'unload', body.model, res); return;
      }
      const catalogOperation = (llamaPath === '/models' || (managedConfig && llamaPath === '/v1/models')) && modelOperationState && (modelOperationState.operation === 'load' || modelOperationState.operation === 'unload') && (
        ['accepted', 'running'].includes(modelOperationState.state) || (modelOperationState.state === 'failed' && modelOperationState.operation === 'load')
      ) ? modelOperationState : undefined;
      if (req.method === 'GET' && (catalogOperation || ((strata || managedLlm) && (llamaPath === '/models' || llamaPath === '/v1/models')))) {
        const operation = catalogOperation;
        let payload: any;
        if (managedProcess) {
          const models = await listRoutedModels();
          payload = { object: 'list', data: models.map(({ name, status }) => ({
            id: name, object: 'model', name, source: 'preset', status: { value: status },
          })) };
        } else {
          const upstream = await fetchImpl(withPrefix(config.llamaServerUrl, `${llamaPath}${url.search}`), {
            headers: config.llamaApiKey ? { authorization: `Bearer ${config.llamaApiKey}` } : undefined,
            redirect: 'error', signal: AbortSignal.timeout(config.timeouts.requestMs),
          });
          const raw = await upstream.text();
          if (!upstream.ok) { res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }); res.end(raw); return; }
          try { payload = JSON.parse(raw); } catch { throw new Error('llama-server returned invalid model catalog JSON'); }
        }
        const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.models) ? payload.models : payload?.data;
        if (!Array.isArray(rows)) throw new Error('llama-server returned no model catalog');
        if (strata && !managedProcess) {
          const [model] = await llama.listModels();
          if (!model) throw new Error('Strata did not report a model');
          const entry = rows.find((row: any) => row?.id === model.name);
          rows.splice(0, rows.length, { ...entry, id: model.name, name: model.name, status: { value: model.status } });
        }
        if (!operation) { sendJson(res, 200, payload); return; }
        if (modelOperationState !== operation || operation.state === 'complete') { sendJson(res, 200, payload); return; }
        const existing = rows.find((row: any) => (row?.name ?? row?.id) === operation.model);
        const status = operation.state === 'failed' ? 'unloaded' : operation.operation === 'load' ? 'loading' : 'unloading';
        if (!existing) rows.push({ id: operation.model, name: operation.model, status: { value: status } });
        const target = existing ?? rows[rows.length - 1];
        const nestedStatus = typeof target.status === 'object' && target.status ? { ...target.status } : { value: status };
        nestedStatus.value = status;
        delete nestedStatus.failed; delete nestedStatus.exit_code; delete nestedStatus.error;
        if (operation.state === 'failed') nestedStatus.failed = true;
        target.status = nestedStatus;
        target.manager_operation = { operation: operation.operation, state: operation.state, phase: operation.phase, elapsedMs: operation.state === 'failed' ? operation.elapsedMs : Date.now() - operation.startedAt, ...(operation.error ? { error: operation.error } : {}) };
        if (operation.error) target.manager_error = operation.error;
        sendJson(res, 200, payload); return;
      }
      if (managedConfig && llamaPath === '/props' && req.method === 'GET') {
        // Pi uses router-level autoload and source=preset to discover selectable models.
        // The manager handles autoload itself. The child router must keep it disabled.
        const name = url.searchParams.get('model');
        if (name === null) {
          const autoload = !!automaticConnection || autoConnectAvailable ||
            (config.autoSwitchModels !== false && !!managedProcess?.currentModel &&
              (await listRoutedModels()).some(model => model.status === 'loaded'));
          logger.log('debug', `model discovery /props current=${safeModelId(managedProcess?.currentModel)} models_autoload=${autoload}`);
          sendJson(res, 200, { role: 'router', models_autoload: autoload }); return;
        }
        const preset = config.managedLlm?.models[name];
        if (name !== managedProcess?.currentModel || preset?.backend !== 'llama.cpp') {
          // Strata and single-model OpenAI servers need not implement llama.cpp metadata.
          sendJson(res, 200, {}); return;
        }
        const query = new URLSearchParams({ model: preset.model, autoload: 'false' });
        await forward(req, res, config.llamaServerUrl, `/props?${query}`); return;
      }
      if (llamaPath && req.method === 'GET' && ['/models', '/v1/models', '/props', '/health'].includes(llamaPath)) {
        await forward(req, res, config.llamaServerUrl, `${llamaPath}${url.search}`); return;
      }
      if (path.startsWith('/comfy/')) {
        const comfyPath = path.slice('/comfy'.length);
        const allowed = (req.method === 'GET' && ['/object_info', '/view'].includes(comfyPath)) ||
          (req.method === 'POST' && comfyPath === '/upload/image');
        if (!allowed) { sendError(res, 404, 'ComfyUI endpoint is not exposed'); return; }
        await forward(req, res, config.comfyuiUrl, `${comfyPath}${url.search}`); return;
      }
      sendError(res, 404, 'Unknown manager endpoint');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.log('error', `request failed: ${safeError(error)}`);
      sendError(res, error instanceof HttpError ? error.status : message.includes('10 MiB') ? 413 : 502, redactClientError(error));
    }
  };

  // Only log known routes and common discovery probes. Other paths may contain credentials.
  const safePaths = new Set([
    '/', '/v1/models', '/models', '/props', '/api/tags',
    '/api/version', '/llama', '/llama/', '/llama/api/tags', '/llama/api/version',
    '/llama/v1/props', '/llama/v1/health', '/llama/v1/models/', '/llama/v1', '/llama/v1/',
    '/health', '/status', '/offload', '/offload/cancel', '/offload/finish',
    '/offload/hold', '/offload/resume', '/generate', '/cancel', '/recover',
    '/connect', '/workflows', '/models/lora/download', '/llama/v1/chat/completions', '/llama/v1/completions',
    '/llama/completion', '/llama/models', '/llama/models/sse', '/llama/v1/models', '/llama/props',
    '/llama/health', '/llama/models/load', '/llama/models/unload', '/comfy/object_info', '/comfy/view',
    '/comfy/upload/image',
  ]);
  const server = createServer((req, res) => {
    const startedAt = Date.now();
    const requestedPath = (req.url ?? '/').split('?')[0]!;
    const path = safePaths.has(requestedPath) ? requestedPath : requestedPath.startsWith('/workflows/') ? '/workflows/<file>' : '<unknown>';
    void handler(req, res).finally(() => logger.log('debug', `http ${req.method ?? 'GET'} ${path} status=${res.statusCode} duration=${Date.now() - startedAt}ms`));
  });
  return {
    server,
    async start() {
      logger.log('info', `manager starting listen=${config.listenHost}:${config.listenPort} llama=${safeEndpoint(config.llamaServerUrl)} comfyui=${safeEndpoint(config.comfyuiUrl)}`);
      if (managedConfig && config.logLevel === 'debug') {
        for (const name of managedModelIds) {
          logger.log('debug', `model registered ${modelDetails(name)} default=${name === managedConfig.defaultModel}`);
        }
      }
      try {
        const state = await runner.status();
        await offload.readJournal();
        if (config.strata && strataProcess && !offload.active) {
          // Recovery must reload the model saved with the interrupted job.
          const resumeModel = state.state === 'running' || state.state === 'recovery_required' ? state.model : undefined;
          await strataProcess.start(resumeModel ?? config.strata.defaultModel);
        }
        if (!vram) vram = await createVramMonitor({ gpu: config.gpu, pollMs: config.timeouts.pollMs, settleMs: config.timeouts.settleMs });
        if (strata && !managedProcess) await router.verifyStrataLifecycle();
        if (!strata && !managedProcess) {
          const response = await fetchImpl(`${config.llamaServerUrl}/props`, {
            headers: config.llamaApiKey ? { authorization: `Bearer ${config.llamaApiKey}` } : undefined,
            signal: AbortSignal.timeout(config.timeouts.requestMs),
          });
          const props = await readResponse(response);
          if (dependencies.verifyAutoload !== false && (!record(props) || props.models_autoload !== false)) {
            throw new Error('llama-server router must run with --no-models-autoload');
          }
        }
        if (state.state === 'running') await runner.markInterrupted();
        const recoveredState = await runner.status();
        acceptingInference = recoveredState.state === 'idle' || ['complete', 'failed', 'cancelled'].includes(recoveredState.state);
        trackStrataHandoff(recoveredState);
        if (offload.active) {
          transition = 'offload';
          await offload.resume();
        }
        ready = true;
        server.listen(config.listenPort, config.listenHost);
        await once(server, 'listening');
        const boundAddress = server.address();
        logger.log('info', `manager ready listen=${config.listenHost}:${boundAddress && typeof boundAddress !== 'string' ? boundAddress.port : config.listenPort}`);
      } catch (error) {
        ready = false;
        await managedProcess?.stop().catch(() => undefined);
        throw error;
      }
    },
    async close() {
      logger.log('info', 'manager shutting down');
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      ready = false;
      inferenceWait.release();
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await offload.close();
      await managedProcess?.stop();
    },
  };
}

async function run(): Promise<void> {
  const options = parseManagerArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`Usage: npm run manager -- [--config FILE] [options]

Manager
  --config FILE                 Read JSON settings (CLI options take precedence)
  -h, --help                    Show this help
  --host HOST                   Listen address (default 127.0.0.1)
  --port PORT                   Listen port (default 8090)
  --state-dir DIR               State directory (default ./.pi-comfy-manager)
  --log-level LEVEL             Log level: silent, error, info, debug (default info)

Inference and ComfyUI
  --model NAME                  Default named managed model
  --llm-backend BACKEND         llama.cpp or strata (default llama.cpp)
  --llama-url URL               LLM server URL (default http://127.0.0.1:8080)
  --comfy-url URL               ComfyUI URL (default http://127.0.0.1:8188)

GPU and VRAM
  --gpu SELECTOR                GPU selector for VRAM monitoring
  --offload-max-seconds SECONDS Maximum temporary VRAM offload (default 3600)
  --min-free-mib MIB            Required free VRAM in MiB
  --generation-min-free-mib MIB Required free VRAM before Comfy generation

Timeouts and polling
  --request-ms MS               HTTP request timeout
  --model-ms MS                 Model operation timeout
  --settle-ms MS                VRAM settle timeout
  --poll-ms MS                  VRAM polling interval
  --generation-ms MS            Generation timeout (0 means unlimited)

LoRA downloads
  --lora-directory DIR          Save LoRA downloads into DIR (auto-detected by default)
  --lora-max-bytes BYTES        Maximum LoRA download size (default 1073741824)

Model selection
  npm run manager -- --config manager.json --model NAME
  npm run models -- list
  npm run models -- switch NAME

Configure named commands in managedLlm or use the existing strata settings.
Set loraDownloadsEnabled to false in JSON to disable LoRA downloads.
Tokens and API keys are read from environment variables.
`);
    return;
  }
  const config = loadManagerConfig(options.configFile, process.cwd(), options.overrides);
  const vram = await createVramMonitor({ gpu: config.gpu, pollMs: config.timeouts.pollMs, settleMs: config.timeouts.settleMs });
  const manager = createManager(config, { vram });
  // A managed server may spend several seconds starting before we listen.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void manager.close().then(() => process.exit(0), () => {
      process.stderr.write(`Manager shutdown failed\n`);
      process.exit(1);
    });
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  await manager.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void run().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
