import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { DEFAULT_OFFLOAD_MAX_SECONDS, MAX_OFFLOAD_SECONDS } from './offload.js';
import type { ManagedLlmModel, ManagerConfig } from './types.js';

function positiveInteger(value: unknown, fallback: number, name: string, allowZero = false): number {
  const number = value ?? fallback;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < (allowZero ? 0 : 1)) {
    throw new Error(`${name} must be a ${allowZero ? 'nonnegative' : 'positive'} integer`);
  }
  return number;
}

function endpoint(value: unknown, fallback: string, name: string): string {
  const input = value ?? fallback;
  if (typeof input !== 'string' || !input.trim()) throw new Error(`${name} must be an HTTP(S) URL`);
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP(S) URL without credentials, query, or fragment`);
  }
  return url.toString().replace(/\/+$/, '');
}

export function loopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value.endsWith('.localhost')) return true;
  if (isIP(value) === 4) return value.split('.')[0] === '127';
  if (isIP(value) === 6) return value === '::1' || value.startsWith('::ffff:127.');
  return false;
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function argsList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error(`${name} must be an array of strings`);
  }
  return [...value] as string[];
}

function validateStrataServerArgs(command: string, args: string[], field: string): void {
  if (!args.includes('--mmap-experts')) return;
  const isServerScript = (path: string) => /(?:^|[\\/])serve[\\/]server\.py$/.test(path);
  const isPython = /(?:^|[\\/])python(?:[0-9.]+)?(?:\.exe)?$/.test(command);
  const invokesServer = isServerScript(command) || (isPython && args.some((arg, i) =>
    isServerScript(arg) || (arg === '-m' && args[i + 1] === 'serve.server')));
  if (invokesServer) {
    throw new Error(`${field} passes --mmap-experts to Strata serve/server.py. Move it to user_args in the engine launch JSON selected by --config.`);
  }
}

function strataConfig(raw: unknown, cwd: string, llamaServerUrl: string): ManagerConfig['strata'] {
  if (raw === undefined) return undefined;
  const value = record(raw, 'strata');
  const management = value.processManagement ?? 'external';
  if (management !== 'external' && management !== 'managed') throw new Error('strata.processManagement must be external or managed');
  if (management === 'external') return undefined;

  const serverUrl = new URL(llamaServerUrl);
  if (!loopbackHost(serverUrl.hostname) || serverUrl.protocol !== 'http:' || serverUrl.pathname !== '/') {
    throw new Error('llamaServerUrl must be a loopback HTTP root URL when strata processManagement is managed');
  }
  const command = value.command ?? 'strata';
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new Error('strata.command must be a nonempty executable path');
  const directory = value.cwd ?? cwd;
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) throw new Error('strata.cwd must be a nonempty directory path');
  const defaultModel = value.defaultModel;
  if (typeof defaultModel !== 'string' || !defaultModel.trim() || defaultModel.includes('\0')) throw new Error('strata.defaultModel must be a nonempty model ID');

  const common = value.args === undefined ? [] : argsList(value.args, 'strata.args');
  const presets = value.presets === undefined ? {} : record(value.presets, 'strata.presets');
  const profiles = value.profiles === undefined ? {} : record(value.profiles, 'strata.profiles');
  const modelConfig = value.models === undefined ? {} : record(value.models, 'strata.models');
  const collections = [presets, profiles];
  const validatedCollections = collections.map((collection, i) => {
    const label = i === 0 ? 'strata.presets' : 'strata.profiles';
    const result = new Map<string, string[]>();
    for (const [name, args] of Object.entries(collection)) {
      if (!name.trim() || name === '__proto__' || name === 'constructor' || name === 'prototype') throw new Error(`${label} contains an invalid name`);
      result.set(name, argsList(args, `${label}.${name}`));
    }
    return result;
  });
  const presetMap = validatedCollections[0]!;
  const profileMap = validatedCollections[1]!;
  const models: Record<string, { args: string[] }> = {};
  for (const [id, config] of Object.entries(modelConfig)) {
    if (!id.trim() || id === '__proto__' || id === 'constructor' || id === 'prototype') throw new Error('strata.models contains an invalid model ID');
    const model = record(config, `strata.models.${id}`);
    let args = [...common];
    if (model.preset !== undefined) {
      if (typeof model.preset !== 'string' || !presetMap.has(model.preset)) throw new Error(`strata.models.${id}.preset must name a configured preset`);
      args.push(...presetMap.get(model.preset)!);
    }
    if (model.profile !== undefined) {
      if (typeof model.profile !== 'string' || !profileMap.has(model.profile)) throw new Error(`strata.models.${id}.profile must name a configured profile`);
      args.push(...profileMap.get(model.profile)!);
    }
    if (model.args !== undefined) args.push(...argsList(model.args, `strata.models.${id}.args`));
    validateStrataServerArgs(command, args, `strata.models.${id} (combined args)`);
    models[id] = { args };
  }
  if (!Object.hasOwn(models, defaultModel)) throw new Error('strata.defaultModel must name a configured strata.models entry');
  return {
    processManagement: 'managed', command, cwd: resolve(cwd, directory), defaultModel,
    startupTimeoutMs: positiveInteger(value.startupTimeoutMs, 120_000, 'strata.startupTimeoutMs'),
    stopTimeoutMs: positiveInteger(value.stopTimeoutMs, 30_000, 'strata.stopTimeoutMs'),
    models,
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${name} must be a nonempty string`);
  }
  return value;
}

function managedLlmConfig(raw: unknown, cwd: string, serverUrl: string, selected: unknown): ManagerConfig['managedLlm'] {
  if (raw === undefined) return undefined;
  const value = record(raw, 'managedLlm');
  const url = new URL(serverUrl);
  if (!loopbackHost(url.hostname) || url.protocol !== 'http:' || url.pathname !== '/') {
    throw new Error('llamaServerUrl must be a loopback HTTP root URL when managedLlm is configured');
  }
  const source = record(value.models, 'managedLlm.models');
  const models: Record<string, ManagedLlmModel> = Object.create(null);
  for (const [id, rawModel] of Object.entries(source)) {
    requiredString(id, 'managedLlm.models key');
    const key = `managedLlm.models.${id}`;
    const item = record(rawModel, key);
    const backend = item.backend;
    if (backend !== 'llama.cpp' && backend !== 'strata' && backend !== 'openai') {
      throw new Error(`${key}.backend must be llama.cpp, strata, or openai`);
    }
    const env = item.env === undefined ? undefined : Object.fromEntries(
      Object.entries(record(item.env, `${key}.env`)).map(([name, setting]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof setting !== 'string' || setting.includes('\0')) {
          throw new Error(`${key}.env must contain valid environment names and string values`);
        }
        return [name, setting];
      }),
    );
    const command = requiredString(item.command, `${key}.command`);
    const args = item.args === undefined ? [] : argsList(item.args, `${key}.args`);
    if (backend === 'strata') validateStrataServerArgs(command, args, `${key}.args`);
    models[id] = {
      backend,
      command,
      cwd: resolve(cwd, requiredString(item.cwd ?? cwd, `${key}.cwd`)),
      args,
      env,
      model: requiredString(item.model ?? id, `${key}.model`),
    };
  }
  const defaultModel = checkedModel(value.defaultModel, models, 'managedLlm.defaultModel');
  return {
    defaultModel: selected === undefined ? defaultModel : checkedModel(selected, models, '--model'),
    startupTimeoutMs: positiveInteger(value.startupTimeoutMs, 120_000, 'managedLlm.startupTimeoutMs'),
    stopTimeoutMs: positiveInteger(value.stopTimeoutMs, 30_000, 'managedLlm.stopTimeoutMs'),
    models,
  };
}

function checkedModel(raw: unknown, models: object, name: string): string {
  const model = requiredString(raw, name);
  if (!Object.hasOwn(models, model)) throw new Error(`${name} must name a configured model: ${model}`);
  return model;
}

export function parseManagerConfig(raw: Record<string, unknown>, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): ManagerConfig {
  const llmBackend = raw.llmBackend === undefined ? 'llama.cpp' : raw.llmBackend;
  if (llmBackend !== 'llama.cpp' && llmBackend !== 'strata') throw new Error('llmBackend must be llama.cpp or strata');
  const logLevel = raw.logLevel ?? 'info';
  if (typeof logLevel !== 'string' || !['silent', 'error', 'info', 'debug'].includes(logLevel)) throw new Error('logLevel must be silent, error, info, or debug');
  const timeouts = raw.timeouts;
  if (timeouts !== undefined && (!timeouts || typeof timeouts !== 'object' || Array.isArray(timeouts))) {
    throw new Error('timeouts must be an object');
  }
  const values = (timeouts ?? {}) as Record<string, unknown>;
  const offloadMaxSeconds = positiveInteger(raw.offloadMaxSeconds, DEFAULT_OFFLOAD_MAX_SECONDS, 'offloadMaxSeconds');
  if (offloadMaxSeconds > MAX_OFFLOAD_SECONDS) throw new Error(`offloadMaxSeconds must be at most ${MAX_OFFLOAD_SECONDS}`);
  const minFreeMiB = raw.minFreeMiB;
  if (minFreeMiB !== undefined && (typeof minFreeMiB !== 'number' || !Number.isSafeInteger(minFreeMiB) || minFreeMiB < 0)) {
    throw new Error('minFreeMiB must be a nonnegative integer');
  }
  const generationMinFreeMiB = raw.generationMinFreeMiB;
  if (generationMinFreeMiB !== undefined && (typeof generationMinFreeMiB !== 'number' || !Number.isSafeInteger(generationMinFreeMiB) || generationMinFreeMiB < 0)) {
    throw new Error('generationMinFreeMiB must be a nonnegative integer');
  }
  const listenHost = raw.listenHost ?? '127.0.0.1';
  if (typeof listenHost !== 'string' || !listenHost.trim()) throw new Error('listenHost must be a hostname or IP address');
  const tokenEnv = raw.tokenEnv ?? 'COMFY_MANAGER_TOKEN';
  if (typeof tokenEnv !== 'string' || !tokenEnv.trim()) throw new Error('tokenEnv must be a nonempty environment variable name');
  const token = env[tokenEnv] || undefined;
  if (token !== undefined && token.length < 16) throw new Error(`${tokenEnv} must contain at least 16 characters`);
  if (raw.civitaiApiKey !== undefined) throw new Error('civitaiApiKey must be provided through an environment variable, not JSON');
  const civitaiApiKeyEnv = raw.civitaiApiKeyEnv ?? 'CIVITAI_API_KEY';
  if (typeof civitaiApiKeyEnv !== 'string' || !civitaiApiKeyEnv.trim()) throw new Error('civitaiApiKeyEnv must be a nonempty environment variable name');
  const civitaiApiKey = env[civitaiApiKeyEnv]?.trim() || undefined;
  if (raw.hfToken !== undefined) throw new Error('hfToken must be provided through an environment variable, not JSON');
  const hfTokenEnv = raw.hfTokenEnv ?? 'HF_TOKEN';
  if (typeof hfTokenEnv !== 'string' || !hfTokenEnv.trim()) throw new Error('hfTokenEnv must be a nonempty environment variable name');
  const hfToken = env[hfTokenEnv]?.trim() || undefined;
  const loraDirectory = raw.loraDirectory;
  if (loraDirectory !== undefined && (typeof loraDirectory !== 'string' || !loraDirectory.trim())) {
    throw new Error('loraDirectory must be a nonempty directory path');
  }
  const loraDownloadsEnabled = raw.loraDownloadsEnabled === undefined ? true : raw.loraDownloadsEnabled;
  if (typeof loraDownloadsEnabled !== 'boolean') throw new Error('loraDownloadsEnabled must be a boolean');
  const gpu = raw.gpu;
  if (gpu !== undefined && (typeof gpu !== 'string' || !gpu.trim())) throw new Error('gpu must be a device selector string');
  const llamaServerUrl = endpoint(raw.llamaServerUrl, 'http://127.0.0.1:8080', 'llamaServerUrl');
  const strata = strataConfig(raw.strata, cwd, llamaServerUrl);
  if (strata && llmBackend !== 'strata') throw new Error('strata.processManagement managed requires llmBackend=strata');
  const managedLlm = managedLlmConfig(raw.managedLlm, cwd, llamaServerUrl, raw.startupModel);
  const autoSwitchModels = raw.autoSwitchModels === undefined ? true : raw.autoSwitchModels;
  if (typeof autoSwitchModels !== 'boolean') throw new Error('autoSwitchModels must be a boolean');
  if (managedLlm && strata) throw new Error('Configure either managedLlm or managed Strata');
  if (raw.startupModel !== undefined && !managedLlm) {
    if (!strata) throw new Error('--model requires managedLlm or managed Strata');
    strata.defaultModel = checkedModel(raw.startupModel, strata.models, '--model');
  }
  return {
    llmBackend,
    strata,
    managedLlm,
    autoSwitchModels,
    listenHost,
    logLevel: logLevel as ManagerConfig['logLevel'],
    listenPort: (() => {
      const port = positiveInteger(raw.listenPort, 8090, 'listenPort');
      if (port > 65535) throw new Error('listenPort must be between 1 and 65535');
      return port;
    })(),
    comfyuiUrl: endpoint(raw.comfyuiUrl, 'http://127.0.0.1:8188', 'comfyuiUrl'),
    llamaServerUrl,
    stateDir: resolve(cwd, typeof raw.stateDir === 'string' ? raw.stateDir : './.pi-comfy-manager'),
    loraDirectory: loraDirectory ? resolve(cwd, loraDirectory) : undefined,
    loraDownloadsEnabled,
    loraMaxBytes: positiveInteger(raw.loraMaxBytes, 1024 ** 3, 'loraMaxBytes'),
    gpu: gpu as string | undefined,
    offloadMaxSeconds,
    minFreeMiB,
    generationMinFreeMiB,
    comfyApiKey: env[typeof raw.comfyApiKeyEnv === 'string' ? raw.comfyApiKeyEnv : 'COMFYUI_API_KEY'],
    llamaApiKey: env[typeof raw.llamaApiKeyEnv === 'string' ? raw.llamaApiKeyEnv : 'LLAMA_API_KEY'],
    civitaiApiKey, hfToken,
    token,
    timeouts: {
      requestMs: positiveInteger(values.requestMs, 30_000, 'requestMs'),
      modelMs: positiveInteger(values.modelMs, 300_000, 'modelMs'),
      generationMs: positiveInteger(values.generationMs, 0, 'generationMs', true),
      settleMs: positiveInteger(values.settleMs, 30_000, 'settleMs'),
      pollMs: positiveInteger(values.pollMs, 1_000, 'pollMs'),
    },
  };
}

export function loadManagerConfig(file: string | undefined = undefined, cwd = process.cwd(), overrides: Record<string, unknown> = {}): ManagerConfig {
  const target = file ? resolve(file) : resolve(cwd, 'comfy-manager.json');
  let raw: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(readFileSync(target, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Manager config must be a JSON object');
    raw = value as Record<string, unknown>;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || file !== undefined) throw error;
  }
  return parseManagerConfig(mergeManagerConfig(raw, overrides), cwd);
}

export interface ManagerCliOptions {
  help: boolean;
  configFile?: string;
  overrides: Record<string, unknown>;
}

const cliOptions: Record<string, { key: string; type: 'string' | 'number' }> = {
  '--host': { key: 'listenHost', type: 'string' },
  '--port': { key: 'listenPort', type: 'number' },
  '--llama-url': { key: 'llamaServerUrl', type: 'string' },
  '--model': { key: 'startupModel', type: 'string' },
  '--llm-backend': { key: 'llmBackend', type: 'string' },
  '--comfy-url': { key: 'comfyuiUrl', type: 'string' },
  '--state-dir': { key: 'stateDir', type: 'string' },
  '--lora-directory': { key: 'loraDirectory', type: 'string' },
  '--lora-max-bytes': { key: 'loraMaxBytes', type: 'number' },
  '--gpu': { key: 'gpu', type: 'string' },
  '--offload-max-seconds': { key: 'offloadMaxSeconds', type: 'number' },
  '--min-free-mib': { key: 'minFreeMiB', type: 'number' },
  '--generation-min-free-mib': { key: 'generationMinFreeMiB', type: 'number' },
  '--request-ms': { key: 'requestMs', type: 'number' },
  '--model-ms': { key: 'modelMs', type: 'number' },
  '--settle-ms': { key: 'settleMs', type: 'number' },
  '--poll-ms': { key: 'pollMs', type: 'number' },
  '--generation-ms': { key: 'generationMs', type: 'number' },
  '--log-level': { key: 'logLevel', type: 'string' },
};

export function parseManagerArgs(args: string[]): ManagerCliOptions {
  const result: ManagerCliOptions = { help: false, overrides: {} };
  const timeouts: Record<string, number> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { result.help = true; continue; }
    if (arg === '--config') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error('--config requires a file path');
      result.configFile = value;
      continue;
    }
    const option = Object.hasOwn(cliOptions, arg) ? cliOptions[arg] : undefined;
    if (!option) throw new Error(`Unknown argument: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    if (option.type === 'number') {
      if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${arg} must be a nonnegative integer`);
      if (arg === '--port' && (Number(value) < 1 || Number(value) > 65535)) throw new Error('--port must be between 1 and 65535');
      (arg.endsWith('-ms') ? timeouts : result.overrides)[option.key] = Number(value);
    } else result.overrides[option.key] = value;
  }
  if (Object.keys(timeouts).length) result.overrides.timeouts = timeouts;
  return result;
}

function mergeManagerConfig(raw: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const rawTimeouts = raw.timeouts;
  const overrideTimeouts = overrides.timeouts;
  for (const [name, value] of [['timeouts', rawTimeouts], ['CLI timeouts', overrideTimeouts]] as const) {
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(`${name} must be an object`);
  }
  const merged = { ...raw, ...overrides };
  if (rawTimeouts !== undefined || overrideTimeouts !== undefined) {
    merged.timeouts = { ...(rawTimeouts as Record<string, unknown> | undefined), ...(overrideTimeouts as Record<string, unknown> | undefined) };
  }
  return merged;
}
