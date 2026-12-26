import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export type ProcessExitReporter = (model: string, code: number | null, signal: NodeJS.Signals | null) => void;

/** Own one foreground server. Never adopt a process already using the configured port. */
export class ForegroundProcess {
  private child?: ChildProcess;
  private model?: string;
  private startup?: AbortController;
  private stopping?: Promise<void>;

  constructor(
    private readonly config: { startupTimeoutMs: number; stopTimeoutMs: number },
    private readonly url: string,
    private readonly name: string,
    private readonly waitForServer: (model: string, signal: AbortSignal) => Promise<void>,
    private readonly reportExit?: ProcessExitReporter,
  ) {}

  private get label(): string { return this.name[0]!.toUpperCase() + this.name.slice(1); }

  get currentModel(): string | undefined { return this.model; }

  async start(model: string, launch: { command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv }): Promise<void> {
    if (this.startup || this.stopping) throw new Error(`${this.label} is changing state`);
    if (this.model === model) return;
    if (this.child) await this.stop();
    const startup = this.startup = new AbortController();
    const { signal } = startup;
    const timer = setTimeout(() => startup.abort(new Error(
      `${this.label} did not report model ${model} within ${this.config.startupTimeoutMs}ms`,
    )), this.config.startupTimeoutMs);
    try {
      await this.checkPort();
      signal.throwIfAborted();
      const child = this.child = spawn(launch.command, launch.args, {
        cwd: launch.cwd, env: launch.env ? { ...process.env, ...launch.env } : undefined, detached: process.platform !== 'win32', stdio: 'ignore',
      });
      const clear = () => {
        if (this.child === child) { this.child = undefined; this.model = undefined; }
      };
      child.once('error', error => {
        if (!child.pid) clear();
        startup.abort(new Error(`Could not start ${this.name}: ${error.message}`, { cause: error }));
      });
      child.once('exit', (code, sig) => {
        const unexpected = this.child === child && !this.stopping;
        clear();
        if (unexpected) this.reportExit?.(model, code, sig);
        startup.abort(new Error(`${this.label} exited before readiness (${sig ?? code})`));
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

  async stop(): Promise<void> {
    this.startup?.abort(new Error(`${this.label} startup was interrupted`));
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
    throw new Error(`${this.label} process did not exit after SIGKILL`);
  }

  private async checkPort(): Promise<void> {
    const url = new URL(this.url);
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80) });
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error(`Refusing to start ${this.name}: ${url.host} is already listening`));
      });
      socket.once('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve();
        else reject(error);
      });
      socket.setTimeout(1000, () => socket.destroy(new Error(`${this.label} port check timed out`)));
    });
  }
}
