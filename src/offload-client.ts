import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { ManagerHttpError, type ManagerClient, type OffloadState } from './manager-client.js';

export const offloadDescription = 'Temporarily unload the current LLM for foreground GPU work. Plan all tools and arguments in advance. Tools run sequentially on the agent side. Use only tools that can run without this LLM. Avoid background processes. Use comfy_generate separately for ComfyUI. duration_seconds is the time limit after unloading. With no tools, wait the full duration. By default restore on completion and stop on error. Only set hold_on_error=true if you can resume independently of this LLM. On failure with later tools and sufficient time left, this keeps the model unloaded. If resumable is true, re-send the same tools with resume=<id> and resume_from=<index of the first tool to run> to continue without re-offloading. The lease self-restores at expiry if never resumed.';

export const offloadParameters = Type.Object({
  duration_seconds: Type.Integer({ minimum: 1 }),
  tools: Type.Optional(Type.Array(Type.Object({
    name: Type.String({ minLength: 1 }),
    arguments: Type.Record(Type.String(), Type.Unknown()),
  }, { additionalProperties: false }), { maxItems: 32 })),
  reload_on_complete: Type.Optional(Type.Boolean()),
  stop_on_error: Type.Optional(Type.Boolean()),
  hold_on_error: Type.Optional(Type.Boolean()),
  resume: Type.Optional(Type.String({ pattern: '^[a-zA-Z0-9_-]{1,64}$' })),
  resume_from: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false });

export type OffloadArgs = Static<typeof offloadParameters>;
interface ToolResult { isError: boolean; output: string }
export interface OffloadHooks {
  validate(tools: NonNullable<OffloadArgs['tools']>): Promise<void>;
  execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>;
}

const outputLimit = 4_000;
const batchOutputLimit = 16_000;
const recoveryWaitMs = 5 * 60_000;
const reconnectWaitMs = 15_000;
const cancellationGraceMs = 30_000;
// A held lease is only useful if a resume round trip can still fit inside it.
const resumableLeaseMs = 60_000;

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, outputLimit);
}

function terminal(state: OffloadState): boolean {
  return state.state === 'complete' || state.state === 'recovery_required';
}

export async function runOffload(
  manager: ManagerClient,
  modelId: string,
  args: OffloadArgs,
  hooks: OffloadHooks,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<string> {
  const id = args.resume ?? randomUUID();
  const tools = args.tools ?? [];
  const startIndex = args.resume ? (args.resume_from ?? 0) : 0;
  const results: Array<ToolResult & { name: string; truncated: boolean }> = [];
  let remainingOutput = batchOutputLimit;
  let state: OffloadState | undefined;
  let interrupted = false;
  let error: string | undefined;
  let cancellationReason: OffloadState['cancellationReason'];

  function progress(message: string): void {
    try { onProgress?.(message); } catch { /* Progress reporting must not interrupt recovery. */ }
  }

  async function status(allowMissing = false, waitSignal?: AbortSignal): Promise<OffloadState> {
    const deadline = performance.now() + reconnectWaitMs;
    while (true) {
      waitSignal?.throwIfAborted();
      try { return await manager.offloadStatus(id, waitSignal); }
      catch (cause) {
        const retryable = !(cause instanceof ManagerHttpError) || cause.status >= 500 ||
          (allowMissing && cause.status === 404);
        if (!retryable || performance.now() >= deadline) throw cause;
        await delay(manager.config.timeouts.pollMs, undefined, { signal: waitSignal });
      }
    }
  }

  // Mutations use a stable lease ID. Reconcile an uncertain response before resending.
  async function transition(action: 'startOffload' | 'cancelOffload' | 'finishOffload'): Promise<OffloadState> {
    const request = () => action === 'startOffload'
      ? manager.startOffload(id, modelId, args.duration_seconds)
      : manager[action](id);
    try { return await request(); }
    catch (cause) {
      if (cause instanceof ManagerHttpError && cause.status < 500) throw cause;
      progress('Reconnecting to check the VRAM offload state');
      const current = await status(action === 'startOffload');
      if (action === 'startOffload' || terminal(current) || current.state === 'restoring' ||
          (action === 'cancelOffload' && current.state === 'cancelling')) return current;
      return request();
    }
  }

  async function waitForChange(from: OffloadState['state'], waitSignal?: AbortSignal): Promise<OffloadState> {
    do {
      await delay(Math.min(1000, manager.config.timeouts.pollMs), undefined, { signal: waitSignal });
      const current = await status(false, waitSignal);
      waitSignal?.throwIfAborted();
      state = current;
    } while (state.state === from);
    return state;
  }

  function record(name: string, result: ToolResult): void {
    const output = result.output.slice(0, Math.min(outputLimit, remainingOutput));
    remainingOutput -= output.length;
    results.push({ name, isError: result.isError, output, truncated: output.length < result.output.length });
  }

  let started = false;
  let holdAttempted = false;
  let holdLease = false;
  let resumeIndex = 0;
  let running: Promise<ToolResult> | undefined;
  let runningTool: string | undefined;
  const toolController = new AbortController();
  const abortTools = () => toolController.abort(signal?.reason);
  signal?.addEventListener('abort', abortTools, { once: true });
  try {
    if (!Number.isSafeInteger(args.duration_seconds) || args.duration_seconds <= 0) {
      throw new Error('duration_seconds must be a positive integer');
    }
    if (!Check(offloadParameters, args)) throw new Error('Invalid VRAM offload arguments');
    if (!args.resume && args.resume_from !== undefined) {
      throw new Error('resume_from requires resume');
    }
    if (args.resume && (startIndex >= tools.length || !Number.isSafeInteger(startIndex))) {
      throw new Error('Resuming requires a nonempty tool batch and a resume_from index within that batch');
    }
    for (const tool of tools) {
      const name = tool.name.trim().toLowerCase();
      if (!name || name === 'vram_offload' || name.startsWith('comfy_')) {
        throw new Error(`Tool cannot run during VRAM offload: ${tool.name}`);
      }
    }
    signal?.throwIfAborted();
    await hooks.validate(tools.slice(startIndex));
    signal?.throwIfAborted();
    if (args.resume) {
      let lease: OffloadState;
      try { lease = await manager.resumeOffload(id); }
      catch (cause) {
        if (cause instanceof ManagerHttpError && cause.status === 404)
          throw new Error(`Offload lease '${id}' no longer exists; start a new offload`);
        throw cause;
      }
      if (lease.state !== 'offloaded' || lease.mode !== 'running') {
        throw new Error(`Cannot resume offload '${id}': manager did not confirm the resume`);
      }
      state = lease;
      // Only the owner of the successful resume transition may restore the lease.
      started = true;
    } else {
      progress('Preparing VRAM offload');
      started = true;
      state = await transition('startOffload');
    }
    if (state.state === 'preparing') await waitForChange('preparing', signal);
    if (state.state === 'offloaded') {
      progress('Model offloaded');
      for (let index = startIndex; index < tools.length; index++) {
        const tool = tools[index]!;
        signal?.throwIfAborted();
        // Confirm the lease before each tool, including after a previous tool returns.
        const requestedAt = performance.now();
        state = await status();
        if (state.state !== 'offloaded') { interrupted = true; break; }
        signal?.throwIfAborted();
        // Even a stalled status request must not let the tool run past the lease.
        // Subtract the full round trip to avoid starting work on a stale response.
        const remaining = state.remainingMs === undefined ? args.duration_seconds * 1000
          : state.remainingMs - (performance.now() - requestedAt);
        if (remaining <= 0) { cancellationReason = 'expired'; interrupted = true; break; }
        const deadline = setTimeout(() => {
          cancellationReason = 'expired';
          interrupted = true;
          toolController.abort(new Error('VRAM offload time limit reached'));
        }, remaining);
        const monitor = new AbortController();
        const monitorSignal = AbortSignal.any([monitor.signal, toolController.signal]);
        progress(`Running ${tool.name}`);
        runningTool = tool.name;
        running = Promise.resolve().then(() => {
          toolController.signal.throwIfAborted();
          return hooks.execute(tool.name, tool.arguments, toolController.signal);
        })
          .catch(cause => ({ isError: true, output: errorMessage(cause) }));
        const changed = waitForChange('offloaded', monitorSignal).then(() => undefined);
        try {
          const result = await Promise.race([running, changed]);
          if (!result) { interrupted = true; break; }
          running = undefined;
          record(tool.name, result);
          if (interrupted) break;
          if (result.isError && (args.stop_on_error ?? true)) {
            interrupted = true;
            // A caller using the unloaded model needs it back to decide what to do next.
            const hasMore = index + 1 < tools.length;
            const leaseLeft = state?.state === 'offloaded' &&
              (state?.remainingMs === undefined || state.remainingMs > resumableLeaseMs);
            if (args.hold_on_error && hasMore && leaseLeft && !signal?.aborted) {
              resumeIndex = index + 1;
            }
            break;
          }
        } finally {
          clearTimeout(deadline);
          monitor.abort();
        }
      }
      if (resumeIndex > 0 && !signal?.aborted) {
        // The hold may have succeeded even if its response is lost. A resumed
        // caller can now own restoration, so leave uncertain holds to expiry.
        holdAttempted = true;
        try {
          state = await manager.holdOffload(id);
        } catch (cause) {
          // An explicit refusal permits cleanup. A conflict can mean another
          // caller already changed the lease, so leave its ownership alone.
          if (cause instanceof ManagerHttpError && cause.status < 500 && cause.status !== 409) {
            holdAttempted = false;
          }
          throw cause;
        }
        if (state.state !== 'offloaded' || state.mode !== 'held') {
          throw new Error(`Cannot hold offload '${id}': manager did not confirm the hold`);
        }
        holdLease = true;
      }
      if (!interrupted && (tools.length === 0 || args.reload_on_complete === false) && state.state === 'offloaded') {
        await waitForChange('offloaded', signal);
      }
    }
  } catch (cause) {
    error = errorMessage(cause);
    interrupted = true;
    if (cause instanceof ManagerHttpError && cause.status < 500 && !state) started = false;
  } finally {
    signal?.removeEventListener('abort', abortTools);
  }

  cancellationReason ??= state?.cancellationReason;
  if (running) toolController.abort();
  if (started && !holdAttempted && (!state || !terminal(state))) {
    progress('Restoring the model');
    try {
      if ((signal?.aborted || running) && state?.state !== 'cancelling' && state?.state !== 'restoring') {
        try { state = await transition('cancelOffload'); }
        catch (cause) {
          error = [error, errorMessage(cause)].filter(Boolean).join('\n');
          state = await status();
        }
      }
      cancellationReason ??= state?.cancellationReason;
      const graceDeadline = performance.now() + cancellationGraceMs;
      while (running && state?.state !== 'restoring' && !(state && terminal(state))) {
        const remaining = graceDeadline - performance.now();
        if (remaining <= 0) break;
        const pause = new AbortController();
        let result: ToolResult | undefined;
        try {
          result = await Promise.race([
            running,
            delay(Math.min(remaining, manager.config.timeouts.pollMs), undefined, { signal: pause.signal }),
          ]);
        } finally {
          pause.abort();
        }
        if (result && runningTool) {
          record(runningTool, result);
          running = undefined;
        } else {
          state = await status();
        }
      }
      if (!running && state?.state !== 'restoring' && !(state && terminal(state))) {
        state = await transition('finishOffload');
      }
      const deadline = performance.now() + recoveryWaitMs;
      while (!state || !terminal(state)) {
        if (performance.now() >= deadline) throw new Error('Timed out waiting for model restoration');
        await delay(manager.config.timeouts.pollMs);
        state = await status();
      }
    } catch (cause) {
      error = [error, errorMessage(cause)].filter(Boolean).join('\n');
    }
  }

  cancellationReason ??= state?.cancellationReason;
  return JSON.stringify({
    ...state, id, modelId: state?.modelId || modelId, cancellationReason,
    state: state && terminal(state) ? state.state : started ? 'unknown' : 'failed',
    model_restored: state?.state === 'complete',
    cancelled: signal?.aborted || cancellationReason === 'requested' || undefined,
    timed_out: (cancellationReason === 'expired' && interrupted) || undefined,
    tools_failed: results.some(result => result.isError),
    interrupted: interrupted || undefined,
    resumable: holdLease || undefined,
    resume: holdLease ? id : undefined,
    next_tool_index: holdLease ? resumeIndex : undefined,
    lease_remaining_ms: holdLease ? state?.remainingMs : undefined,
    results,
    error: error ?? state?.error,
  });
}
