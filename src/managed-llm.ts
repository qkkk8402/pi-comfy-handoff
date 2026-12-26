import { setTimeout as delay } from 'node:timers/promises';
import { ForegroundProcess, type ProcessExitReporter } from './foreground-process.js';
import { LlamaRouterClient, type LlamaRouterOptions } from './llama.js';
import type { LlamaAdapter, ManagedLlmConfig, ManagedLlmModel, ModelState } from './types.js';

export class ManagedLlm implements LlamaAdapter {
  private readonly process: ForegroundProcess;
  private readonly routers: Record<'llama.cpp' | 'strata', LlamaRouterClient>;

  constructor(
    private readonly config: ManagedLlmConfig,
    private readonly url: string,
    private readonly options: LlamaRouterOptions & { reportExit?: ProcessExitReporter; onModelMismatch?: (name: string, reported: string[]) => void },
  ) {
    this.routers = {
      'llama.cpp': new LlamaRouterClient(url, { ...options, backend: 'llama.cpp' }),
      strata: new LlamaRouterClient(url, { ...options, backend: 'strata' }),
    };
    this.process = new ForegroundProcess(config, url, 'managed LLM', (name, signal) => this.waitForServer(name, signal), options.reportExit);
  }

  get currentModel(): string | undefined { return this.process.currentModel; }

  stop(): Promise<void> { return this.process.stop(); }

  async listModels(): Promise<ModelState[]> {
    const current = this.currentModel;
    let actual: ModelState | undefined;
    if (current !== undefined) {
      const preset = this.config.models[current]!;
      try {
        const observed = preset.backend === 'openai'
          ? await this.openAiModels()
          : await this.routers[preset.backend].listModels();
        actual = observed.find(model => model.name === preset.model);
        if (!actual && this.currentModel === current) {
          this.options.onModelMismatch?.(current, observed.map(model => model.name));
          throw new Error(`Managed LLM no longer reports model ${preset.model}`);
        }
      } catch (error) {
        if (this.currentModel === current) throw error;
      }
    }
    return Object.keys(this.config.models).map(name =>
      name === current && name === this.currentModel && actual
        ? { ...actual, name }
        : { name, status: 'unloaded' },
    );
  }

  async load(name: string): Promise<void> {
    const preset = this.config.models[name];
    if (!preset) throw new Error(`Unknown managed LLM model: ${name}`);
    await this.process.start(name, preset);
    if (preset.backend !== 'openai') await this.routers[preset.backend].load(preset.model);
  }

  async unload(name: string): Promise<void> {
    if (this.currentModel !== name) return;
    const preset = this.config.models[name]!;
    if (preset.backend === 'openai') await this.stop();
    else await this.routers[preset.backend].unload(preset.model);
  }

  private async waitForServer(name: string, signal: AbortSignal): Promise<void> {
    const preset = this.config.models[name]!;
    for (;;) {
      signal.throwIfAborted();
      const models = await (preset.backend === 'openai'
        ? this.openAiModels(signal)
        : this.routers[preset.backend].listModels()).catch(() => undefined);
      signal.throwIfAborted();
      if (models) {
        this.checkInitialModels(name, preset, models);
        if (preset.backend === 'strata') await this.routers.strata.verifyStrataLifecycle();
        if (preset.backend === 'llama.cpp') {
          const props = await this.request('/props', signal) as { models_autoload?: unknown } | null;
          if (props?.models_autoload !== false) throw new Error('Managed llama.cpp router must run with --no-models-autoload');
        }
        return;
      }
      await delay(150, undefined, { signal });
    }
  }

  private checkInitialModels(name: string, preset: ManagedLlmModel, models: ModelState[]): void {
    if (!models.some(model => model.name === preset.model)) {
      this.options.onModelMismatch?.(name, models.map(model => model.name));
      throw new Error(`Managed LLM preset ${name} must report model ${preset.model}`);
    }
    if (preset.backend === 'openai' && models.length !== 1) {
      throw new Error(`Managed OpenAI preset ${name} must report exactly one model`);
    }
    if (preset.backend !== 'openai' && models.some(model => model.status !== 'unloaded')) {
      throw new Error(`Managed LLM preset ${name} must start unloaded`);
    }
  }

  private async openAiModels(signal?: AbortSignal): Promise<ModelState[]> {
    const body = await this.request('/v1/models', signal) as { data?: unknown } | null;
    if (!Array.isArray(body?.data)) throw new Error('Managed OpenAI server returned no model catalog');
    return body.data.map((row: { id?: unknown } | null) => {
      if (typeof row?.id !== 'string' || !row.id) throw new Error('Managed OpenAI server returned an invalid model ID');
      return { name: row.id, status: 'loaded' };
    });
  }

  private async request(path: string, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.options.requestMs ?? 30_000);
    const response = await (this.options.fetchImpl ?? fetch)(`${this.url}${path}`, {
      headers: this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : undefined,
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Managed LLM ${path} returned HTTP ${response.status}`);
    }
    return response.json();
  }
}
