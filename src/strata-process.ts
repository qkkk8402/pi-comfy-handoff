import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { LlamaRouterClient } from './llama.js';
import type { ManagedStrataConfig } from './types.js';

/** Own one foreground server. Never adopt a process already using the configured port. */
export class StrataProcess {
  private child?: ChildProcess;
  private model?: string;
  private startup?: AbortController;
  private stopping?: Promise<void>;

  constructor(
    private readonly config: ManagedStrataConfig,
    private readonly url: string,
    private readonly llama: LlamaRouterClient,
  ) {}

  get currentModel(): string | undefined { return this.model; }

  async start(model: string): Promise<void> {
    if (!Object.hasOwn(this.config.models, model)) throw new Error(`Unknown managed Strata model: ${model}`);
    if (this.startup || this.stopping) throw new Error('Managed Strata is changing state');
    if (this.model === model) return;
    if (this.child) await this.stop();
    const startup = this.startup = new AbortController();
    const { signal } = startup;
    const timer = setTimeout(() => startup.abort(new Error(
      `Managed Strata did not report model ${model} within ${this.config.startupTimeoutMs}ms`,
    )), this.config.startupTimeoutMs);
    try {
      await this.checkPort();
      signal.throwIfAborted();
      const child = this.child = spawn(this.config.command, this.config.models[model]!.args, {
        cwd: this.config.cwd, detached: process.platform !== 'win32', stdio: 'ignore',
      });
      const clear = () => {
        if (this.child === child) { this.child = undefined; this.model = undefined; }
      };
      child.once('error', error => {
        if (!child.pid) clear();
        startup.abort(new Error(`Could not start managed Strata: ${error.message}`, { cause: error }));
      });
      child.once('exit', (code, sig) => {
        clear();
        startup.abort(new Error(`Managed Strata exited before readiness (${sig ?? code})`));
      });
      const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      await Promise.race([this.waitForServer(model, signal), aborted]);
      signal.throwIfAborted();
      this.model = model;
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      this.startup = undefined;
    }
  }

  private async waitForServer(model: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const models = await this.llama.listModels().catch(() => undefined);
      signal.throwIfAborted();
      if (models) {
        if (models.length !== 1 || models[0]?.name !== model) {
          throw new Error(`Expected managed Strata model ${model}, received ${models[0]?.name ?? 'none'}`);
        }
        if (models[0].status !== 'unloaded') throw new Error('Managed Strata must start unloaded (use --lazy)');
        await this.llama.verifyStrataLifecycle();
        return;
      }
      await delay(150, undefined, { signal });
    }
  }

  async stop(): Promise<void> {
    this.startup?.abort(new Error('Managed Strata startup was interrupted'));
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child?.pid) return;
    this.model = undefined;
    this.stopping = this.stopChild(child);
    try { await this.stopping; } finally { this.stopping = undefined; }
  }

  private async stopChild(child: ChildProcess): Promise<void> {
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid!, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      const timeout = signal === 'SIGTERM' ? this.config.stopTimeoutMs : 2000;
      const timer = new AbortController();
      try {
        if (await Promise.race([exited.then(() => true), delay(timeout, false, { signal: timer.signal })])) return;
      } finally { timer.abort(); }
    }
    throw new Error('Managed Strata process did not exit after SIGKILL');
  }

  private async checkPort(): Promise<void> {
    const url = new URL(this.url);
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80) });
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error(`Refusing to start managed Strata: ${url.host} is already listening`));
      });
      socket.once('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve();
        else reject(error);
      });
      socket.setTimeout(1000, () => socket.destroy(new Error('Managed Strata port check timed out')));
    });
  }
}
