import { setTimeout as delay } from 'node:timers/promises';
import type { ManagerClient, RunState } from './manager-client.js';

// A gate being open does not prove that a model is resident. Check the
// catalog as well before telling automation to start the next inference.
export function inspectHandoff(s: RunState, now = Date.now()) {
  const lease = s.offload;
  const stalled = lease?.state === 'offloaded' && lease.expiresAt < now;
  const recoveryId = lease?.state === 'recovery_required' ? lease.id
    : s.state === 'recovery_required' ? s.id : undefined;
  const idle = s.managerPhase === 'llm_ready' && s.inferenceRequests === 0 && (s.waitingInference ?? 0) === 0 &&
    (!lease || lease.state === 'complete') &&
    ['idle', 'complete', 'failed', 'cancelled'].includes(s.state);
  return { idle, stalled, recoveryId };
}

export async function waitReady(manager: ManagerClient, seconds: number) {
  const signal = AbortSignal.timeout(seconds * 1000);
  try {
    while (true) {
      const state = await manager.status(undefined, signal);
      const check = inspectHandoff(state);
      if (check.recoveryId) throw new Error(`Recovery required: /comfy recover ${check.recoveryId}`);
      if (check.idle) {
        const models = await manager.listModels(signal);
        const loaded = models.filter(m => m.status === 'loaded').map(m => m.name);
        if (loaded.length && inspectHandoff(await manager.status(undefined, signal)).idle) return { ready: true, loaded };
      }
      await delay(manager.config.timeouts.pollMs, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error('LLM readiness timed out. Check /comfy doctor.');
    throw error;
  }
}

export async function controlOffload(manager: ManagerClient, action: string, id?: string) {
  const { offload, managerPhase } = await manager.status();
  if (action === 'status' && !id) return { managerPhase, offload: offload ?? null };
  if (!id || offload?.id !== id) throw new Error('Check the active ID with /offload status');
  if (action === 'cancel' && ['preparing', 'offloaded'].includes(offload.state)) return manager.cancelOffload(id);
  // finish skips the cancellation grace period. Only a held plan has no running tool.
  if (action === 'finish' && offload.state === 'offloaded' && offload.mode === 'held') return manager.finishHeldOffload(id);
  if (offload.state === 'preparing' || offload.state === 'offloaded') {
    throw new Error(`Offload ${id} is ${offload.state === 'preparing' ? 'preparing' : 'running'}. To stop it, use /offload cancel ${id}. Only held leases support finish.`);
  }
  if (offload.state === 'recovery_required') throw new Error(`Restore failed. Use /comfy recover ${id}`);
  throw new Error(`Offload ${id} is ${offload.state}. Check /offload status`);
}

export async function repair(manager: ManagerClient, connect: () => Promise<unknown>) {
  const state = await manager.status();
  const { recoveryId, idle } = inspectHandoff(state);
  if (state.state === 'running' || state.inferenceRequests !== 0 ||
      ['generation', 'model'].includes(String(state.managerPhase)) ||
      (state.offload && !['complete', 'recovery_required'].includes(state.offload.state))) {
    throw new Error('GPU is busy. Check /comfy status before retrying.');
  }
  if (recoveryId) {
    await manager.recover(recoveryId);
    return { action: 'recovery_requested', id: recoveryId, next: '/comfy status' };
  }
  if (!idle && state.managerPhase !== 'paused') throw new Error('Unknown GPU state. Check /comfy doctor.');
  const models = await manager.listModels();
  if (idle && models.some(m => m.status === 'loaded')) return { action: 'none', ready: true };
  if (models.some(m => !['loaded', 'unloaded'].includes(m.status))) throw new Error('Model transition in progress');
  return connect();
}

// A scheduled check must never choose a new model or end a live lease.
// The host rechecks the ID and GPU reservation on POST /recover.
export async function monitor(manager: ManagerClient, reserveRecovery?: () => Promise<boolean>) {
  const state = await manager.status();
  const health = inspectHandoff(state);
  const summary = {
    ...health, managerPhase: state.managerPhase, state: state.state,
    offload: state.offload?.state, mode: state.offload?.mode,
    unhealthy: Boolean(health.recoveryId || health.stalled || state.managerPhase === 'paused'),
  };
  const recoverablePhase = state.managerPhase === 'paused' ||
    (state.managerPhase === 'offload' && state.offload?.state === 'recovery_required');
  if (!reserveRecovery || !health.recoveryId || state.state === 'running' ||
      state.inferenceRequests !== 0 || !recoverablePhase ||
      (state.offload && !['complete', 'recovery_required'].includes(state.offload.state))) return summary;
  if (!await reserveRecovery()) return { ...summary, action: 'cooldown' };
  await manager.recover(health.recoveryId);
  return { ...summary, action: 'recovery_requested' };
}
