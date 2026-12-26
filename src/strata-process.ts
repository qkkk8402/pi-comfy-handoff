import { setTimeout as delay } from 'node:timers/promises';
import { ForegroundProcess, type ProcessExitReporter } from './foreground-process.js';
import type { LlamaRouterClient } from './llama.js';
import type { ManagedStrataConfig } from './types.js';

export class StrataProcess {
  private readonly process: ForegroundProcess;

  constructor(
    private readonly config: ManagedStrataConfig,
    url: string,
    private readonly llama: LlamaRouterClient,
    reportExit?: ProcessExitReporter,
  ) {
    this.process = new ForegroundProcess(config, url, 'managed Strata', (model, signal) => this.waitForServer(model, signal), reportExit);
  }

  get currentModel(): string | undefined { return this.process.currentModel; }

  async start(model: string): Promise<void> {
    if (!Object.hasOwn(this.config.models, model)) throw new Error(`Unknown managed Strata model: ${model}`);
    await this.process.start(model, { ...this.config, args: this.config.models[model]!.args });
  }

  stop(): Promise<void> { return this.process.stop(); }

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

}
