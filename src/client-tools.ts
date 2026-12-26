import { Type } from 'typebox';
import type { Static, TSchema } from 'typebox';
import { createHash } from 'node:crypto';
import { ComfyClient } from './comfy.js';
import { ManagerClient, ManagerHttpError, type RunState } from './manager-client.js';
import { projectFile, readProjectJson, writeProjectJson } from './files.js';
import { applyWorkflowPatch, summarizeApiWorkflow, validateApiWorkflow, type WorkflowPatch } from './workflow.js';
import { listComfyPresets, prepareComfyPreset } from './presets.js';
import { validateLoraDownloadUrl } from './lora.js';
import { readProjectImagePreview } from './extension-preview.js';
import type { Workflow } from './types.js';

export type ExtensionContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type ClientToolResult = { content: ExtensionContent[]; details: unknown; terminate?: boolean };
export interface LocalRun { version: 1; id: string; startedAt: number; downloaded: Record<string, string> }
export interface ClientRuntime { manager: ManagerClient; comfy: ComfyClient }
export type ClientToolContext = {
  cwd: string;
  model?: { id?: string };
  signal?: AbortSignal;
  hasUI?: boolean;
  ui?: { notify(message: string, level?: string): void; setStatus?(key: string, value: string | undefined): void };
  abort(): void;
  modelRegistry?: { getProviderAuth?: (provider: string) => Promise<{ auth?: { apiKey?: string; baseUrl?: string }; env?: Record<string, string> } | undefined> };
};
export interface ClientToolDefinition<Args = unknown> {
  name: string;
  label: string;
  executionMode: 'sequential';
  description: string;
  promptGuidelines?: string[];
  parameters: TSchema;
  execute(toolCallId: string, args: Args, signal: AbortSignal | undefined, onUpdate: ((result: ClientToolResult) => void) | undefined, ctx: ClientToolContext): Promise<ClientToolResult>;
}
export interface ClientToolsOptions {
  requireEnabled(cwd: string): void;
  refreshAuth(ctx: ClientToolContext, cwd: string): Promise<ClientRuntime>;
  preview?: boolean;
  clientName?: string;
  bundledPresetRoot?: string;
  resumeHint?: string;
}
const text = (value: unknown): ClientToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], details: value });
const TERMINAL = new Set(['complete', 'failed', 'cancelled']);

export function createClientTools(options: ClientToolsOptions): ClientToolDefinition[] {
  const { requireEnabled, refreshAuth } = options;
  const tools: ClientToolDefinition<unknown>[] = [];
  const workflowParameters = Type.Object({
    action: Type.Union([
      Type.Literal('upload'), Type.Literal('nodes'), Type.Literal('inspect'), Type.Literal('create'),
      Type.Literal('patch'), Type.Literal('list'), Type.Literal('get'), Type.Literal('save'),
      Type.Literal('validate'), Type.Literal('presets'),
    ]),
    path: Type.Optional(Type.String()),
    workflow: Type.Optional(Type.Unknown()),
    patches: Type.Optional(Type.Array(Type.Unknown())),
    nodeClass: Type.Optional(Type.String()),
    overwrite: Type.Optional(Type.Boolean()),
  });
  type WorkflowArgs = Static<typeof workflowParameters>;
  const generateParameters = Type.Object({
    path: Type.Optional(Type.String()),
    paths: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 32 })),
    preset: Type.Optional(Type.String()),
    count: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, description: 'Preset only. Increment inputs.seed for each workflow, or choose a random initial seed.' })),
    inputs: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    ...(options.preview === false ? {} : { preview: Type.Optional(Type.Boolean({ description: 'Attach one saved image up to 1 MiB.' })) }),
  });
  type GenerateArgs = Static<typeof generateParameters>;
  const modelParameters = Type.Object({
    action: Type.Union([Type.Literal('list'), Type.Literal('download')]),
    url: Type.Optional(Type.String()),
  });
  type ModelArgs = Static<typeof modelParameters>;
  const clientName = options.clientName ?? 'Pi';
  const resumeHint = options.resumeHint ?? '/comfy メニューから再開できます。';
  tools.push({
    name: 'comfy_workflow', label: 'Work with ComfyUI workflows', executionMode: 'sequential',
    description: 'Project files: upload(path), inspect(path), create(path,workflow), patch(path,patches), validate(path) against live nodes. Use API JSON. Patch objects by op: setInput(nodeId,input,value), addNode(nodeId,node), removeNode(nodeId,disconnect?), connect(sourceNodeId,outputIndex,targetNodeId,input), disconnect(targetNodeId,input). Server JSON (UI preserved): list, get(path), save(path,workflow,overwrite?) under workflows/. Use overwrite=true to replace. nodes(nodeClass?) lists classes or shows specs. presets lists named inputs.',
    parameters: workflowParameters,
    async execute(_id, args: WorkflowArgs, _signal, _update, ctx) {
      requireEnabled(ctx.cwd);
      const needPath = (): string => {
        if (typeof args.path !== 'string' || !args.path.trim()) throw new Error(`path is required for ${args.action}`);
        return args.path;
      };
      switch (args.action) {
        case 'upload': {
          const path = needPath();
          const { comfy } = await refreshAuth(ctx, ctx.cwd);
          return text(await comfy.uploadInput(await projectFile(ctx.cwd, path)));
        }
        case 'nodes': {
          const info = await (await refreshAuth(ctx, ctx.cwd)).comfy.objectInfo();
          if (args.nodeClass !== undefined) {
            if (typeof args.nodeClass !== 'string' || !args.nodeClass.trim()) throw new Error('nodeClass must be a non-empty string');
            if (!Object.hasOwn(info, args.nodeClass)) throw new Error(`Unknown node class: ${args.nodeClass}`);
            return text(info[args.nodeClass]);
          }
          return text({ classes: Object.keys(info).sort(), hint: 'Pass nodeClass to inspect inputs, outputs and model choices.' });
        }
        case 'inspect':
          return text(summarizeApiWorkflow(await readProjectJson(ctx.cwd, needPath())));
        case 'create':
        case 'patch': {
          const pathArg = needPath();
          let workflow = args.workflow;
          if (args.action === 'patch') {
            if (!Array.isArray(args.patches) || !args.patches.length) throw new Error('patches is required for patch');
            workflow = applyWorkflowPatch(await readProjectJson(ctx.cwd, pathArg), args.patches as WorkflowPatch[]);
          } else if (workflow === undefined) {
            throw new Error('workflow is required for create');
          }
          const check = validateApiWorkflow(workflow);
          if (!check.valid) throw new Error(JSON.stringify(check.errors));
          const path = await writeProjectJson(ctx.cwd, pathArg, workflow);
          return text({ path, summary: summarizeApiWorkflow(workflow), validation: 'Structure checked; use action validate to check live node definitions before generating.' });
        }
        case 'list': {
          const { manager } = await refreshAuth(ctx, ctx.cwd);
          return text(await manager.listWorkflows());
        }
        case 'get': {
          const path = needPath();
          const { manager } = await refreshAuth(ctx, ctx.cwd);
          return text(await manager.getWorkflow(path));
        }
        case 'save': {
          const path = needPath();
          if (args.workflow === undefined) throw new Error('workflow is required for save');
          if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be a boolean');
          const { manager } = await refreshAuth(ctx, ctx.cwd);
          return text(await manager.saveWorkflow(path, args.workflow, args.overwrite ?? false));
        }
        case 'validate': {
          const path = needPath();
          const { comfy } = await refreshAuth(ctx, ctx.cwd);
          return text(validateApiWorkflow(await readProjectJson(ctx.cwd, path), await comfy.objectInfo()));
        }
        case 'presets':
          return text(await listComfyPresets(ctx.cwd, options.bundledPresetRoot));
        default:
          throw new Error(`Unknown comfy_workflow action: ${String(args.action)}`);
      }
    },
  });
  tools.push({
    name: 'comfy_generate', label: 'Generate with ComfyUI', executionMode: 'sequential',
    description: `Generate via VRAM manager using preset (+ inputs), API workflow path, or paths. Waits and downloads outputs. Interrupting leaves the job running. ${resumeHint}`,
    promptGuidelines: [
      'Prefer comfy_workflow presets. For custom workflows use nodes, exact installed model filenames and validate before generating.',
      ...(options.preview === false ? [] : ['Use preview for visual review.']),
      'Do not call ComfyUI or llama-server directly.',
    ],
    parameters: generateParameters,
    async execute(toolCallId, args: GenerateArgs, signal, onUpdate, ctx) {
      requireEnabled(ctx.cwd);
      const { manager, comfy } = await refreshAuth(ctx, ctx.cwd);
      const hasPath = args.path !== undefined;
      const hasPaths = args.paths !== undefined;
      const hasPreset = args.preset !== undefined;
      if (Number(hasPath) + Number(hasPaths) + Number(hasPreset) !== 1) throw new Error('Specify exactly one of path, paths, or preset');
      if (args.inputs !== undefined && !hasPreset) throw new Error('inputs can only be used with preset');
      if (hasPath && (!args.path || !args.path.trim())) throw new Error('path must be a non-empty workflow path');
      if (hasPaths && (!args.paths?.length || args.paths.length > 32)) throw new Error('paths must contain between 1 and 32 workflow paths');
      if (hasPreset && (!args.preset || !args.preset.trim())) throw new Error('preset must be a non-empty name');
      const count = args.count ?? 1;
      if (args.count !== undefined && (!hasPreset || !Number.isInteger(count) || count < 1 || count > 8)) {
        throw new Error('count requires a preset and must be between 1 and 8');
      }
      const local = await manager.readLocalRun<LocalRun>();
      if (local) throw new Error(`前回の生成 ${local.id} が未解決です。${resumeHint}`);
      const info = await comfy.objectInfo();
      const workflows: Workflow[] = [];
      if (hasPreset) {
        const seed = args.inputs?.seed ?? Math.floor(Math.random() * 1_000_000_000);
        if (count > 1 && (typeof seed !== 'number' || !Number.isSafeInteger(seed) || !Number.isSafeInteger(seed + (count - 1)))) {
          throw new Error('Batch generation requires a safe integer seed');
        }
        for (let i = 0; i < count; i++) {
          const inputs = count > 1 ? { ...args.inputs, seed: Number(seed) + i } : args.inputs ?? {};
          const workflow = await prepareComfyPreset(ctx.cwd, args.preset!, inputs, options.bundledPresetRoot);
          const checked = validateApiWorkflow(workflow, info);
          if (!checked.valid) throw new Error(`preset ${args.preset}: ${JSON.stringify(checked.errors)}`);
          workflows.push(workflow);
        }
      } else {
        for (const path of args.paths ?? [args.path!]) {
          let workflow: unknown;
          try { workflow = await readProjectJson(ctx.cwd, path); }
          catch (error) { throw new Error(`workflow ${path}: ${errorMessage(error)}`); }
          const checked = validateApiWorkflow(workflow, info);
          if (!checked.valid) throw new Error(`workflow ${path}: ${JSON.stringify(checked.errors)}`);
          workflows.push(workflow as Workflow);
        }
      }
      const id = createHash('sha256').update(`${ctx.cwd}\0${toolCallId}`).digest('hex');
      const record: LocalRun = { version: 1, id, startedAt: Date.now(), downloaded: {} };
      const before = await manager.status();
      if (busy(before)) throw new Error(`VRAM manager run ${before.id ?? ''} must finish before a new generation`);
      if (signal?.aborted) return { ...text({ state: 'cancelled', message: 'Generation was cancelled before submission.' }), terminate: true };
      await manager.saveLocalRun(record);
      emitProgress(onUpdate, { id, state: 'starting', message: `VRAM managerへ生成を依頼しました。完了まで${clientName}は待機します。` });
      try {
        let accepted: RunState;
        let attempted = false;
        while (true) {
          if (signal?.aborted) {
            if (attempted) return interrupted(ctx, { id, state: 'running', phase: 'submitting', completed: [] }, resumeHint);
            await manager.clearLocalRun();
            return { ...text({ id, state: 'cancelled', message: 'Generation was cancelled before submission.' }), terminate: true };
          }
          try {
            attempted = true;
            accepted = await manager.generate({ id, modelId: ctx.model?.id, workflows }, signal);
            break;
          } catch (error) {
            if (signal?.aborted) return interrupted(ctx, { id, state: 'running', phase: 'submitting', completed: [] }, resumeHint);
            if (!retryable(error)) {
              if (definitelyRejected(error)) await manager.clearLocalRun();
              throw error;
            }
            await delay(manager.config.timeouts.pollMs, signal);
          }
        }
        if (accepted.id && accepted.id !== id) throw new Error('VRAM manager accepted a different run ID');
        return await waitForRun(manager, comfy, record, accepted, signal, {
          abort: () => ctx.abort(),
          hasUI: ctx.hasUI,
          ui: ctx.ui,
          onUpdate,
          preview: options.preview === false ? false : (args as { preview?: boolean }).preview ?? false,
          cwd: ctx.cwd,
          resumeHint,
        });
      } catch (error) {
        if (signal?.aborted) return interrupted(ctx, { id, state: 'running', phase: 'waiting', completed: [] }, resumeHint);
        if (definitelyRejected(error)) {
          ctx.abort();
          return { ...text({ id, state: 'failed', error: errorMessage(error) }), terminate: true };
        }
        ctx.abort();
        return { ...text({ id, state: 'recovery_required', error: errorMessage(error), message: `状態が確定できません。${resumeHint}` }), terminate: true };
      }
    },
  });

  tools.push({
    name: 'comfy_model', label: 'Manage ComfyUI LoRAs', executionMode: 'sequential',
    description: 'LoRA only. list reads installed LoRA filenames from ComfyUI LoraLoader. download requires an exact Hugging Face resolve URL or Civitai api/download/models URL explicitly supplied by the user; the manager handles optional Hugging Face and Civitai authentication. Never request API keys or include credentials in URLs.',
    parameters: modelParameters,
    async execute(_id, args: ModelArgs, signal, _update, ctx) {
      requireEnabled(ctx.cwd);
      if (args.action === 'list') {
        if (args.url !== undefined) throw new Error('url is only valid for download');
        const { comfy } = await refreshAuth(ctx, ctx.cwd);
        const info = await comfy.objectInfo();
        const loader = info.LoraLoader;
        if (!loader || typeof loader !== 'object' || Array.isArray(loader)) {
          throw new Error('ComfyUI /object_info does not contain the LoraLoader node');
        }
        const inputs = (loader as Record<string, unknown>).input;
        const required = inputs && typeof inputs === 'object' && !Array.isArray(inputs)
          ? (inputs as Record<string, unknown>).required : undefined;
        const loraName = required && typeof required === 'object' && !Array.isArray(required)
          ? (required as Record<string, unknown>).lora_name : undefined;
        const choices = Array.isArray(loraName) && Array.isArray(loraName[0]) ? loraName[0] : undefined;
        if (!choices || choices.some((item) => typeof item !== 'string')) {
          throw new Error('ComfyUI LoraLoader metadata does not contain a valid lora_name list');
        }
        return text({ loras: [...new Set(choices as string[])].sort() });
      }
      if (args.action !== 'download') throw new Error(`Unknown comfy_model action: ${String(args.action)}`);
      if (typeof args.url !== 'string' || !args.url.trim()) throw new Error('url is required for download');
      const url = validateLoraDownloadUrl(args.url.trim());
      const { manager } = await refreshAuth(ctx, ctx.cwd);
      return text(await manager.downloadLora(url, signal));
    },
  });
  return tools;
}

export interface ConnectWaitContext extends WaitStatusContext { signal?: AbortSignal; resumeHint?: string; ui: { notify(message: string, level?: string): void; setStatus?(key: string, value: string | undefined): void } }

export async function connectAndWait(
  manager: ManagerClient, modelId: string | undefined, operationId: string,
  ctx: ConnectWaitContext, ownsStatus: () => boolean,
): Promise<void> {
  const report = (status: string, message: string, level: 'info' | 'warning') => {
    if (!ownsStatus()) return;
    setStatus(ctx, status);
    ctx.ui.notify(message, level);
  };
  const connected = (model?: string) => report(
    `LLM接続完了${model ? ` · ${model}` : ''}`,
    `LLMに接続しました${model ? `（${model}）` : ''}。`, 'info',
  );

  setStatus(ctx, 'LLM接続を依頼中');
  let lastError: unknown;
  try {
    const response = await manager.connect(modelId, operationId);
    if (response.ready === true && !response.operationId) {
      connected(modelId);
      return;
    }
  } catch (error) {
    if (definitelyRejected(error)) {
      report('LLM接続失敗', `LLM接続に失敗しました。\n${errorMessage(error)}`, 'warning');
      return;
    }
    // The request can succeed on the host even when its response is lost.
    lastError = error;
  }

  const pollMs = manager.config.timeouts.pollMs;
  const started = Date.now();
  let deadline = started + 30_000;
  let observed = false;
  let retry = pollMs;
  while (ownsStatus() && !ctx.signal?.aborted && Date.now() < deadline) {
    try {
      const op = (await manager.status(operationId)).modelOperation;
      if (!ownsStatus() || ctx.signal?.aborted) break;
      if (op?.id === operationId && op.operation === 'connect') {
        if (op.state === 'complete') { connected(op.model || modelId); return; }
        if (op.state === 'failed') {
          report('LLM接続失敗', `LLM接続に失敗しました。${op.error ? `\n${op.error}` : ''}`, 'warning');
          return;
        }
        if (!observed) { observed = true; deadline = Date.now() + 10 * 60_000; }
        const elapsed = Math.floor((op.elapsedMs ?? Date.now() - started) / 1000);
        setStatus(ctx, `LLM接続 ${displayOperationPhase(op.phase ?? op.state)} · ${elapsed}秒`);
        retry = pollMs;
      } else {
        setStatus(ctx, 'LLM接続状態を確認中');
      }
    } catch (error) {
      if (!ownsStatus()) return;
      lastError = error;
      setStatus(ctx, 'LLM接続状態を確認中 · 応答待ち');
    }
    try { await delay(Math.min(retry, Math.max(0, deadline - Date.now())), ctx.signal); }
    catch { break; }
    retry = Math.max(pollMs, Math.min(15_000, retry * 2));
  }
  report('LLM接続結果未確認',
    `LLM接続の結果を確認できませんでした。ホスト側で処理が続いている可能性があります。${ctx.resumeHint ?? '/comfy status で確認してください。'}${lastError ? `\n${errorMessage(lastError)}` : ''}`, 'warning');
}

export async function waitForRun(
  manager: ManagerClient, comfy: ComfyClient, local: LocalRun, initial: RunState, signal: AbortSignal | undefined,
  ctx: RunWaitContext,
): Promise<ReturnType<typeof text>> {
  try { return await waitForRunImpl(manager, comfy, local, initial, signal, ctx); }
  finally { setWaitStatus(ctx, undefined); }
}

interface WaitStatusContext {
  hasUI?: boolean;
  ui?: { setStatus?: (key: string, value: string | undefined) => void };
}

interface RunWaitContext extends WaitStatusContext {
  abort(): void;
  onUpdate?: (result: ReturnType<typeof text>) => void;
  preview?: boolean;
  cwd?: string;
  resumeHint?: string;
}

export async function waitForRecovery(
  manager: ManagerClient, initial: RunState, signal: AbortSignal | undefined,
  ctx: WaitStatusContext,
): Promise<RunState> {
  let state = initial;
  let retry = manager.config.timeouts.pollMs;
  const started = Date.now();
  try {
    while (state.managerPhase === 'generation') {
      if (signal?.aborted) return state;
      updateWaitStatus(ctx, { ...state, phase: 'recovering' }, started);
      await delay(manager.config.timeouts.pollMs, signal);
      if (signal?.aborted) return state;
      try {
        const current = await manager.status();
        if (current.id !== state.id) throw new Error(`VRAM manager is tracking a different run (${current.id || 'idle'})`);
        state = current;
        retry = manager.config.timeouts.pollMs;
      } catch (error) {
        if (signal?.aborted) return state;
        if (!retryable(error)) throw error;
        await delay(retry, signal);
        retry = Math.min(15_000, Math.max(retry * 2, manager.config.timeouts.pollMs));
      }
    }
    return state;
  } finally { setWaitStatus(ctx, undefined); }
}

async function waitForRunImpl(
  manager: ManagerClient, comfy: ComfyClient, local: LocalRun, initial: RunState, signal: AbortSignal | undefined,
  ctx: RunWaitContext,
): Promise<ReturnType<typeof text>> {
  let state = initial;
  let retry = manager.config.timeouts.pollMs;
  const started = local.startedAt;
  let announcedPhase = '';
  const reportProgress = (next: RunState) => {
    updateWaitStatus(ctx, next, started);
    const key = `${next.state}:${next.phase ?? ''}`;
    if (key === announcedPhase) return;
    announcedPhase = key;
    emitProgress(ctx.onUpdate, {
      id: local.id,
      state: next.state,
      phase: next.phase,
      message: `ComfyUI generation ${next.state}${next.phase ? ` · ${next.phase}` : ''}`,
    });
  };
  while (!TERMINAL.has(state.state) || state.managerPhase === 'generation') {
    if (state.state === 'recovery_required') {
      ctx.abort();
      return { ...text(state), terminate: true };
    }
    if (signal?.aborted) return interrupted(ctx, state, ctx.resumeHint);
    reportProgress(state);
    await delay(manager.config.timeouts.pollMs, signal);
    if (signal?.aborted) return interrupted(ctx, state, ctx.resumeHint);
    try {
      state = await manager.status();
      if (state.id !== local.id) throw new Error(`VRAM manager is tracking a different run (${state.id || 'idle'})`);
      retry = manager.config.timeouts.pollMs;
    } catch (error) {
      if (!retryable(error)) {
        ctx.abort();
        return { ...text({ id: local.id, state: 'recovery_required', error: errorMessage(error) }), terminate: true };
      }
      reportProgress({ id: local.id, state: 'running', phase: 'manager_unavailable' });
      await delay(retry, signal);
      retry = Math.min(15_000, Math.max(retry * 2, manager.config.timeouts.pollMs));
    }
  }

  const completed: Array<{ promptId: string; outputs: Array<Record<string, unknown>> }> = [];
  try {
    for (const result of state.completed ?? []) {
      const outputs: Array<Record<string, unknown>> = [];
      for (const [index, ref] of result.outputs.entries()) {
        const key = `${result.promptId}:${index}`;
        let path = local.downloaded[key];
        if (!path) {
          const downloaded = await comfy.downloadOutput(result.promptId, ref, index, signal);
          if (!downloaded.path) throw new Error('Output directory is not configured');
          path = downloaded.path;
        }
        local.downloaded[key] = path;
        await manager.saveLocalRun(local);
        outputs.push({ ...ref, path });
      }
      completed.push({ promptId: result.promptId, outputs });
    }
    await manager.clearLocalRun();
    const details = { ...state, completed, ...(ctx.preview ? { previewIncluded: false } : {}) };
    const response = text(details);
    if (ctx.preview && ctx.cwd) {
      for (const item of completed) {
        for (const output of item.outputs) {
          if (typeof output.path !== 'string') continue;
          const preview = await readProjectImagePreview(ctx.cwd, output.path);
          if (!preview) continue;
          const withPreview = text({ ...details, previewIncluded: true });
          withPreview.content.push({ type: 'image', data: preview.data, mimeType: preview.mimeType });
          return withPreview;
        }
      }
    }
    return response;
  } catch (error) {
    if (signal?.aborted) return interrupted(ctx, state, ctx.resumeHint);
    updateWaitStatus(ctx, { ...state, phase: 'download_retry' }, started);
    ctx.abort();
    return { ...text({ ...state, state: 'recovery_required', error: errorMessage(error) }), terminate: true };
  }
}

function interrupted(ctx: { abort(): void; hasUI?: boolean; ui?: { setStatus?: (key: string, value: string | undefined) => void } }, state: RunState, resumeHint?: string): ReturnType<typeof text> {
  ctx.abort();
  const hint = resumeHint ? ` ${resumeHint}` : ' 状態確認から再開してください。';
  return { ...text({ ...state, state: 'recovery_required', phase: 'waiting_on_host', message: `クライアントの待機を中断しました。ホスト生成は継続中です。${hint}` }), terminate: true };
}
function emitProgress(onUpdate: RunWaitContext['onUpdate'], value: unknown): void {
  try { onUpdate?.(text(value)); }
  catch { /* Progress rendering must not affect the host job. */ }
}
function setWaitStatus(ctx: WaitStatusContext, value: string | undefined): void {
  try { if (ctx.hasUI) ctx.ui?.setStatus?.('comfy', value); }
  catch { /* The UI may close before the host job finishes. */ }
}


function busy(state: RunState): boolean { return state.state === 'running' || state.state === 'recovery_required'; }
function retryable(error: unknown): boolean {
  return error instanceof ManagerHttpError ? error.status === 429 || error.status >= 500
    : error instanceof TypeError || (error instanceof Error && error.name === 'AbortError');
}
function definitelyRejected(error: unknown): boolean { return error instanceof ManagerHttpError && error.status >= 400 && error.status < 500 && error.status !== 429; }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function displayOperationPhase(phase: string): string {
  const labels: Record<string, string> = {
    preparing: '準備中', waiting_for_inference: '推論完了待ち', checking_model_catalog: 'モデル一覧確認中',
    llama_unload: 'LLMモデル解放中', freeing_comfyui: 'ComfyUIメモリ解放中', waiting_for_vram: 'VRAM解放待ち',
    llama_load: 'LLMモデル読込中', loaded: 'モデル読込済み', retry_limit: '復旧再試行上限',
    retrying_llm_restore: 'LLM復元を再試行中', accepted: '受付済み', running: '実行中', complete: '完了', failed: '失敗',
  };
  return labels[phase] ?? phase;
}
export function setStatus(ctx: WaitStatusContext, value: string | undefined): void {
  try { if (ctx.hasUI) ctx.ui?.setStatus?.('comfy-operation', value); }
  catch { /* The UI may close before the host operation finishes. */ }
}
export function updateWaitStatus(ctx: WaitStatusContext, state: RunState, started: number): void {
  const elapsed = Math.floor((Date.now() - started) / 60_000);
  const phase = state.phase ? ` · ${state.phase}` : '';
  try { if (ctx.hasUI) ctx.ui?.setStatus?.('comfy', `生成待機 ${elapsed}分${phase}`); }
  catch { /* The UI may close before the host operation finishes. */ }
}
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('Aborted')); return; }
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason ?? new Error('Aborted')); };
    function done() { signal?.removeEventListener('abort', abort); resolve(); }
    signal?.addEventListener('abort', abort, { once: true });
  });
}
