import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_OFFLOAD_MAX_SECONDS = 3600;
export const MAX_OFFLOAD_SECONDS = Math.floor(2_147_483_647 / 1000);
const CANCELLATION_GRACE_MS = 30_000;
const STATES = ['preparing', 'offloaded', 'cancelling', 'restoring', 'complete', 'recovery_required'] as const;

export interface OffloadStatus {
  id: string;
  modelId: string;
  state: typeof STATES[number];
  mode: 'running' | 'held';
  expiresAt: number;
  error?: string;
  cancellationReason?: 'expired' | 'requested';
}

interface OffloadRecord extends OffloadStatus {
  durationSeconds: number;
  restoreMinFreeMiB?: number;
  restoreAt?: number;
}

interface OffloadActions {
  preflight(modelId: string): Promise<void>;
  unload(modelId: string): Promise<void>;
  waitForRelease(): Promise<void>;
  readFreeMiB(): Promise<number | undefined>;
  restore(modelId: string, minFreeMiB?: number): Promise<void>;
  releaseGate(restored: boolean): void;
  reportError(error: unknown): string;
}

export class Offload {
  private readonly journal: string;
  private current?: OffloadRecord;
  private readonly recent = new Map<string, OffloadRecord>();
  private timer?: NodeJS.Timeout;
  private task?: Promise<OffloadStatus>;
  private modeChange?: Promise<OffloadStatus>;
  private cancellationRequested = false;
  private closing = false;

  constructor(private readonly directory: string, private readonly endpoint: string, private readonly actions: OffloadActions) {
    this.journal = join(directory, 'offload.json');
  }

  get active(): boolean { return this.current !== undefined && this.current.state !== 'complete'; }

  get(id?: string): OffloadStatus | undefined {
    const value = id === undefined || id === this.current?.id ? this.current : this.recent.get(id);
    if (!value) return undefined;
    const { durationSeconds, restoreAt, restoreMinFreeMiB, ...status } = value;
    return status;
  }

  matches(id: string, modelId: string, durationSeconds: number): boolean {
    const value = id === this.current?.id ? this.current : this.recent.get(id);
    return value?.modelId === modelId && value.durationSeconds === durationSeconds;
  }

  async readJournal(): Promise<void> {
    let data: string;
    try { data = await readFile(this.journal, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const journal = JSON.parse(data) as { version?: number; endpoint?: string; operation?: OffloadRecord };
    const value = journal?.operation;
    if (journal?.version !== 1 || !value ||
      typeof value.id !== 'string' || !value.id || typeof value.modelId !== 'string' || !value.modelId ||
      !STATES.includes(value.state) || !Number.isSafeInteger(value.expiresAt) ||
      (value.mode !== undefined && value.mode !== 'running' && value.mode !== 'held') ||
      !Number.isSafeInteger(value.durationSeconds) || value.durationSeconds < 1 ||
      value.durationSeconds > MAX_OFFLOAD_SECONDS ||
      (value.state === 'cancelling' && !Number.isSafeInteger(value.restoreAt)) ||
      (value.restoreMinFreeMiB !== undefined && (!Number.isFinite(value.restoreMinFreeMiB) || value.restoreMinFreeMiB < 0))) {
      throw new Error('Invalid VRAM offload journal or mismatched LLM endpoint');
    }
    if (journal.endpoint !== this.endpoint) {
      if (value.state === 'complete') return;
      throw new Error('VRAM offload journal has a mismatched LLM endpoint');
    }
    this.current = { ...value, mode: value.mode ?? 'running' };
  }

  start(id: string, modelId: string, durationSeconds: number): Promise<OffloadStatus> {
    if (this.current?.id === id && this.task) return this.task;
    if (this.get(id)) return Promise.resolve(this.get(id)!);
    if (this.active || this.closing) throw new Error('A VRAM offload is already active');
    const previous = this.current;
    if (previous) {
      this.recent.set(previous.id, previous);
      if (this.recent.size > 64) this.recent.delete(this.recent.keys().next().value!);
    }
    this.cancellationRequested = false;
    this.current = { id, modelId, durationSeconds, state: 'preparing', mode: 'running', expiresAt: Date.now() + durationSeconds * 1000 };
    return this.track(this.prepare(previous));
  }

  changeMode(id: string, mode: OffloadStatus['mode']): Promise<OffloadStatus> | undefined {
    const operation = this.current;
    if (operation?.id !== id || operation.state !== 'offloaded' || operation.mode === mode ||
        operation.expiresAt <= Date.now() || this.task || this.modeChange || this.closing) return;
    const change = this.persist({ ...operation, mode }).then(() => {
      operation.mode = mode;
      return this.get()!;
    });
    this.modeChange = change.finally(() => { this.modeChange = undefined; });
    return this.modeChange;
  }

  async cancel(id: string): Promise<OffloadStatus> {
    if (this.modeChange) await this.modeChange.catch(() => undefined);
    if (this.current?.id !== id) return Promise.resolve(this.get(id)!);
    if (this.current.state === 'preparing') {
      this.cancellationRequested = true;
      return this.task!;
    }
    if (this.current.state !== 'offloaded') return Promise.resolve(this.get()!);
    return this.track(this.beginCancellation(Date.now(), 'requested'));
  }

  // Operator command: reserve restoration synchronously, before another
  // client can resume the held tools. Normal tool completion uses finish().
  finishHeld(id: string): Promise<OffloadStatus> | undefined {
    if (this.current?.id !== id || this.current.state !== 'offloaded' || this.current.mode !== 'held' ||
        this.modeChange || this.task || this.closing) return;
    return this.track(this.restore());
  }

  async finish(id: string): Promise<OffloadStatus> {
    if (this.modeChange) await this.modeChange.catch(() => undefined);
    if (this.current?.id !== id) return this.get(id)!;
    if (this.task) {
      if (this.current.state === 'preparing') this.cancellationRequested = true;
      await this.task;
    }
    if (this.current?.id !== id || this.current.state === 'complete' || this.closing) return this.get(id)!;
    if (this.task) return this.task;
    return this.track(this.restore());
  }

  async resume(): Promise<void> {
    const operation = this.current;
    if (!operation || operation.state === 'complete') return;
    if (operation.state === 'offloaded') {
      if (operation.expiresAt > Date.now()) {
        this.schedule(operation.expiresAt, () => this.expire(operation));
        return;
      }
      if (operation.expiresAt + CANCELLATION_GRACE_MS > Date.now()) {
        await this.track(this.beginCancellation(operation.expiresAt, 'expired'));
        return;
      }
      operation.cancellationReason = 'expired';
    }
    if (operation.state === 'cancelling' && operation.restoreAt! > Date.now()) {
      this.schedule(operation.restoreAt!, () => this.track(this.restore()));
      return;
    }
    await this.finish(operation.id);
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.timer);
    await this.modeChange?.catch(() => undefined);
    await this.task?.catch(() => undefined);
  }

  private track(task: Promise<OffloadStatus>): Promise<OffloadStatus> {
    const tracked = task.finally(() => { if (this.task === tracked) this.task = undefined; });
    this.task = tracked;
    return tracked;
  }

  private async persist(operation = this.current): Promise<void> {
    const data = JSON.stringify({ version: 1, endpoint: this.endpoint, operation });
    await mkdir(this.directory, { recursive: true });
    const temporary = `${this.journal}.${process.pid}.tmp`;
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, this.journal);
  }

  private async prepare(previous?: OffloadRecord): Promise<OffloadStatus> {
    const operation = this.current!;
    let journaled = false;
    try {
      await this.actions.preflight(operation.modelId);
      const before = await this.actions.readFreeMiB();
      await this.persist();
      journaled = true;
      await this.actions.unload(operation.modelId);
      await this.actions.waitForRelease();
      const after = await this.actions.readFreeMiB();
      if (before !== undefined && after !== undefined) operation.restoreMinFreeMiB = Math.max(0, after - before);
      operation.expiresAt = Date.now() + operation.durationSeconds * 1000;
      if (this.cancellationRequested) return await this.beginCancellation(Date.now(), 'requested');
      await this.persist({ ...operation, state: 'offloaded' });
      if (this.cancellationRequested) return await this.beginCancellation(Date.now(), 'requested');
      operation.state = 'offloaded';
      this.schedule(operation.expiresAt, () => this.expire(operation));
      return this.get()!;
    } catch (error) {
      if (journaled) {
        // Once the unload has been attempted, keep the gate closed until a safe restore.
        await this.requireRecovery(error);
        return await this.restore(this.current!.error);
      }
      this.current = previous;
      this.actions.releaseGate(false);
      throw error;
    }
  }

  private schedule(deadline: number, callback: () => Promise<unknown>): void {
    clearTimeout(this.timer);
    if (this.closing) return;
    this.timer = setTimeout(() => { void callback(); }, Math.max(0, deadline - Date.now()));
    this.timer.unref();
  }

  private async expire(operation: OffloadRecord): Promise<void> {
    if (this.modeChange) await this.modeChange.catch(() => undefined);
    if (!this.closing && this.current === operation && operation.state === 'offloaded') {
      await this.track(this.beginCancellation(operation.expiresAt, 'expired'));
    }
  }

  private async beginCancellation(startedAt: number, reason: 'expired' | 'requested'): Promise<OffloadStatus> {
    const operation = this.current!;
    clearTimeout(this.timer);
    operation.state = 'cancelling';
    operation.cancellationReason = reason;
    operation.restoreAt = startedAt + CANCELLATION_GRACE_MS;
    try {
      await this.persist();
      this.schedule(operation.restoreAt, () => this.track(this.restore()));
    } catch (error) {
      await this.requireRecovery(error);
    }
    return this.get()!;
  }

  private async restore(prepareError?: string): Promise<OffloadStatus> {
    clearTimeout(this.timer);
    const operation = this.current!;
    operation.state = 'restoring';
    try {
      await this.persist();
      await this.actions.restore(operation.modelId, operation.restoreMinFreeMiB);
      await this.persist({ ...operation, state: 'complete', error: prepareError });
      operation.state = 'complete';
      operation.error = prepareError;
      this.actions.releaseGate(true);
    } catch (error) {
      await this.requireRecovery(error);
    }
    return this.get()!;
  }

  private async requireRecovery(error: unknown): Promise<void> {
    this.current!.state = 'recovery_required';
    this.current!.error = this.actions.reportError(error);
    await this.persist().catch(persistenceError => { this.actions.reportError(persistenceError); });
  }
}
