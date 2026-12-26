import test from 'node:test';
import assert from 'node:assert/strict';
import { loadManagerConfig, parseManagerArgs, parseManagerConfig } from '../src/manager-config.js';
import { loopbackHost } from '../src/manager-config.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('manager defaults to loopback and disables unbounded LLM autoload behavior', () => {
  const config = parseManagerConfig({}, '/host');
  assert.equal(config.listenHost, '127.0.0.1');
  assert.equal(config.listenPort, 8090);
  assert.equal(config.comfyuiUrl, 'http://127.0.0.1:8188');
  assert.equal(config.llamaServerUrl, 'http://127.0.0.1:8080');
  assert.equal(config.stateDir, '/host/.pi-comfy-manager');
  assert.equal(config.logLevel, 'info');
  assert.equal(config.generationMinFreeMiB, undefined);
  assert.equal(config.autoSwitchModels, true);
  assert.equal(parseManagerConfig({ autoSwitchModels: false }).autoSwitchModels, false);
  assert.throws(() => parseManagerConfig({ autoSwitchModels: "false" }), /autoSwitchModels must be a boolean/);
  assert.equal(config.loraDirectory, undefined);
  assert.equal(config.loraMaxBytes, 1024 ** 3);
  assert.equal(config.loraDownloadsEnabled, true);
  assert.equal(parseManagerConfig({}, '/', { HF_TOKEN: ' hf-test ' }).hfToken, 'hf-test');
  assert.equal(parseManagerConfig({ hfTokenEnv: 'ALT_HF' }, '/', { ALT_HF: 'alternate' }).hfToken, 'alternate');
  assert.equal(parseManagerConfig({}, '/', { HF_TOKEN: ' ' }).hfToken, undefined);
  assert.throws(() => parseManagerConfig({ hfToken: 'secret' }), /environment variable/);
  assert.throws(() => parseManagerConfig({ hfTokenEnv: '' }), /hfTokenEnv/);
  assert.equal(parseManagerConfig({}, '/', {}).civitaiApiKey, undefined);
  assert.equal(parseManagerConfig({ logLevel: 'debug' }).logLevel, 'debug');
  assert.throws(() => parseManagerConfig({ logLevel: 'trace' }), /logLevel/);
  assert.throws(() => parseManagerConfig({ logLevel: ['info'] }), /logLevel/);
  assert.equal(config.timeouts.generationMs, 0);
});

test('manager config validates endpoints, VRAM and LoRA download settings', () => {
  assert.throws(() => parseManagerConfig({ comfyuiUrl: 'file:///bad' }), /HTTP/);
  assert.throws(() => parseManagerConfig({ minFreeMiB: -1 }), /minFreeMiB/);
  assert.throws(() => parseManagerConfig({ generationMinFreeMiB: -1 }), /generationMinFreeMiB/);
  assert.throws(() => parseManagerConfig({ generationMinFreeMiB: 1.5 }), /generationMinFreeMiB/);
  assert.equal(parseManagerConfig({ generationMinFreeMiB: 0 }).generationMinFreeMiB, 0);
  assert.equal(parseManagerConfig({ loraDirectory: './models/lora' }, '/host').loraDirectory, '/host/models/lora');
  assert.equal(parseManagerConfig({ loraMaxBytes: 2048 }).loraMaxBytes, 2048);
  assert.equal(parseManagerConfig({ loraDownloadsEnabled: false }).loraDownloadsEnabled, false);
  assert.throws(() => parseManagerConfig({ loraDownloadsEnabled: 'false' }), /loraDownloadsEnabled/);
  assert.throws(() => parseManagerConfig({ loraDownloadsEnabled: null }), /loraDownloadsEnabled/);
  assert.throws(() => parseManagerConfig({ loraDirectory: '' }), /loraDirectory/);
  assert.throws(() => parseManagerConfig({ loraMaxBytes: 0 }), /loraMaxBytes/);
  assert.equal(parseManagerConfig({}, '/', { CIVITAI_API_KEY: 'civitai-private-token' }).civitaiApiKey, 'civitai-private-token');
  assert.equal(parseManagerConfig({ civitaiApiKeyEnv: 'ALT_CIVITAI_KEY' }, '/', { ALT_CIVITAI_KEY: 'alternate-private-token' }).civitaiApiKey, 'alternate-private-token');
  assert.equal(parseManagerConfig({}, '/', { CIVITAI_API_KEY: '  \t ' }).civitaiApiKey, undefined);
  assert.throws(() => parseManagerConfig({ civitaiApiKey: 'json-private-token' }), /environment variable/);
  assert.throws(() => parseManagerConfig({ civitaiApiKeyEnv: '' }), /civitaiApiKeyEnv/);
  assert.equal(parseManagerConfig({ listenHost: '0.0.0.0', loraDirectory: './lora' }).loraDownloadsEnabled, true);
  assert.equal(parseManagerConfig({ listenHost: '0.0.0.0', loraDirectory: './lora' }, '/', { COMFY_MANAGER_TOKEN: '0123456789abcdef' }).token, '0123456789abcdef');
  assert.equal(loopbackHost('127.0.0.1'), true);
  assert.equal(loopbackHost('localhost'), true);
  assert.equal(loopbackHost('::1'), true);
  assert.equal(loopbackHost('0.0.0.0'), false);
  assert.equal(loopbackHost('192.168.1.2'), false);
  assert.equal(parseManagerConfig({ listenHost: '0.0.0.0' }).token, undefined);
  assert.throws(() => parseManagerConfig({ listenHost: '0.0.0.0' }, '/', { COMFY_MANAGER_TOKEN: 'short' }), /16 characters/);
  assert.equal(parseManagerConfig({ listenHost: '0.0.0.0' }, '/', { COMFY_MANAGER_TOKEN: '' }).token, undefined);
  const config = parseManagerConfig({ listenHost: '0.0.0.0', tokenEnv: 'MANAGER_KEY' }, '/', { MANAGER_KEY: '0123456789abcdef' });
  assert.equal(config.token, '0123456789abcdef');
});

test('strata management defaults to external and resolves model args in order', () => {
  assert.equal(parseManagerConfig({ llmBackend: 'strata' }).strata, undefined);
  const config = parseManagerConfig({
    llmBackend: 'strata',
    llamaServerUrl: 'http://localhost:8080/',
    strata: {
      processManagement: 'managed', command: './bin/strata', cwd: './runtime', defaultModel: 'org/model',
      args: ['--host', '127.0.0.1'], presets: { quant: ['--quant', 'q4'] }, profiles: { long: ['--ctx-size', '8192'] },
      models: { 'org/model': { preset: 'quant', profile: 'long', args: ['--threads', '8'] }, 'org/other': { args: ['--threads', '4'] } },
    },
  }, '/host');
  assert.deepEqual(config.strata, {
    processManagement: 'managed', command: './bin/strata', cwd: '/host/runtime', defaultModel: 'org/model',
    startupTimeoutMs: 120_000, stopTimeoutMs: 30_000,
    models: {
      'org/model': { args: ['--host', '127.0.0.1', '--quant', 'q4', '--ctx-size', '8192', '--threads', '8'] },
      'org/other': { args: ['--host', '127.0.0.1', '--threads', '4'] },
    },
  });
});

test('managed strata settings validate endpoint, process options and profile references', () => {
  const managed = { llmBackend: 'strata', strata: { processManagement: 'managed', defaultModel: 'm' } };
  assert.throws(() => parseManagerConfig({ ...managed, llamaServerUrl: 'http://0.0.0.0:8080' }), /loopback HTTP root URL/);
  assert.throws(() => parseManagerConfig({ ...managed, llamaServerUrl: 'https://127.0.0.1:8080' }), /loopback HTTP root URL/);
  assert.throws(() => parseManagerConfig({ llmBackend: 'strata', strata: { processManagement: 'managed' } }), /defaultModel/);
  assert.throws(() => parseManagerConfig({ llmBackend: 'strata', strata: { processManagement: 'managed', defaultModel: 'missing' } }), /configured strata.models entry/);
  assert.throws(() => parseManagerConfig({ llmBackend: 'llama.cpp', strata: { processManagement: 'managed', defaultModel: 'm', models: { m: {} } } }), /requires llmBackend=strata/);
  assert.throws(() => parseManagerConfig({ llmBackend: 'strata', strata: { processManagement: 'automatic' } }), /processManagement/);
  assert.throws(() => parseManagerConfig({ ...managed, strata: { processManagement: 'managed', defaultModel: 'm', args: ['--x', 1] } }), /strata.args/);
  assert.throws(() => parseManagerConfig({ ...managed, strata: { processManagement: 'managed', defaultModel: 'm', models: { m: { preset: 'missing' } } } }), /configured preset/);
  assert.throws(() => parseManagerConfig({ ...managed, strata: { processManagement: 'managed', defaultModel: 'm', models: { constructor: { args: [] } } } }), /invalid model ID/);
});

test('manager CLI options override JSON while preserving unoverridden values', () => {
  const workDir = join(process.cwd(), 'work');
  mkdirSync(workDir, { recursive: true });
  const dir = mkdtempSync(join(workDir, 'pi-manager-'));
  try {
    const file = join(dir, 'manager.json');
    writeFileSync(file, JSON.stringify({ listenHost: '0.0.0.0', listenPort: 9000, minFreeMiB: 300, generationMinFreeMiB: 9000, timeouts: { requestMs: 5000, modelMs: 6000 } }));
    const args = parseManagerArgs(['--config', file, '--host', '127.0.0.1', '--port', '8091', '--poll-ms', '250', '--generation-min-free-mib', '12000', '--lora-directory', './loras', '--lora-max-bytes', '4096', '--log-level', 'debug']);
    const config = loadManagerConfig(args.configFile, dir, args.overrides);
    assert.equal(config.listenHost, '127.0.0.1');
    assert.equal(config.listenPort, 8091);
    assert.equal(config.minFreeMiB, 300);
    assert.equal(config.generationMinFreeMiB, 12000);
    assert.equal(config.timeouts.requestMs, 5000);
    assert.equal(config.timeouts.modelMs, 6000);
    assert.equal(config.timeouts.pollMs, 250);
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.loraDirectory, join(dir, 'loras'));
    assert.equal(config.loraMaxBytes, 4096);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('manager CLI parser reports missing, unknown and invalid options', () => {
  assert.throws(() => parseManagerArgs(['--port']), /--port requires a value/);
  assert.throws(() => parseManagerArgs(['--generation-min-free-mib', '-1']), /nonnegative integer/);
  assert.throws(() => parseManagerArgs(['--wat']), /Unknown argument/);
  assert.throws(() => parseManagerArgs(['constructor', 'value']), /Unknown argument/);
  assert.throws(() => parseManagerArgs(['--port', 'abc']), /nonnegative integer/);
  assert.throws(() => parseManagerArgs(['--port', '65536']), /between 1 and 65535/);
  assert.throws(() => parseManagerConfig({ listenPort: 65536 }), /between 1 and 65535/);
  assert.equal(parseManagerArgs(['--help']).help, true);
});

test('temporary VRAM offload has a configurable positive timeout within the Node timer range', () => {
  assert.equal(parseManagerConfig({}).offloadMaxSeconds, 3600);
  assert.equal(parseManagerConfig({ offloadMaxSeconds: 7200 }).offloadMaxSeconds, 7200);
  for (const offloadMaxSeconds of [0, -1, 1.5, 2147484]) {
    assert.throws(() => parseManagerConfig({ offloadMaxSeconds }), /offloadMaxSeconds/);
  }
});

test('named managed models validate launch settings and allow a CLI default override', () => {
  const raw = { managedLlm: { defaultModel: 'adaptive', models: {
    adaptive: { backend: 'llama.cpp', command: './serve.sh', cwd: './citri', args: ['--no-models-autoload'], model: 'native', env: { MODE: 'adaptive' } },
    strata: { backend: 'strata', command: 'strata' },
  } } };
  const { overrides } = parseManagerArgs(['--model', 'strata']);
  const parsed = parseManagerConfig({ ...raw, ...overrides }, '/host');
  assert.equal(parsed.managedLlm?.defaultModel, 'strata');
  assert.deepEqual(parsed.managedLlm?.models.adaptive, {
    backend: 'llama.cpp', command: './serve.sh', cwd: '/host/citri', args: ['--no-models-autoload'], model: 'native', env: { MODE: 'adaptive' },
  });
  assert.equal(parsed.managedLlm?.models.strata?.model, 'strata');
  assert.throws(() => parseManagerConfig({ ...raw, startupModel: 'missing' }), /--model must name a configured model/);
  assert.throws(() => parseManagerConfig({ ...raw, llamaServerUrl: 'http://192.168.1.2:8080' }), /loopback HTTP root URL/);
  assert.throws(() => parseManagerConfig({ startupModel: 'x' }), /--model requires/);
  assert.throws(() => parseManagerConfig({ managedLlm: { defaultModel: 'bad', models: { bad: { backend: 'openai', command: '/bin/true', env: { MODE: 3 } } } } }), /valid environment names and string values/);
});

test('rejects --mmap-experts passed to the Strata Python server at configuration time', () => {
  const prefix = ['-B', 'serve/server.py', '--engine', 'strata', '--config', './engine.json'];
  const command = '/opt/Strata/python/bin/python3';
  const args = [...prefix, '--mmap-experts'];
  const model = { backend: 'strata', command, args };
  const mixed = (m: typeof model) => ({ managedLlm: { defaultModel: 'm', models: { m } } });
  assert.throws(() => parseManagerConfig(mixed(model)), /managedLlm.models.m.args.*--mmap-experts.*user_args.*--config/);
  assert.throws(() => parseManagerConfig(mixed({ ...model, args: ['-m', 'serve.server', '--mmap-experts'] })), /user_args/);
  assert.doesNotThrow(() => parseManagerConfig(mixed({ ...model, args: prefix })));
  assert.doesNotThrow(() => parseManagerConfig(mixed({ ...model, command: './wrapper.sh' })));

  const legacy = { llmBackend: 'strata', strata: {
    processManagement: 'managed', defaultModel: 'm', command, args: prefix,
    profiles: { mmap: ['--mmap-experts'] }, models: { m: { profile: 'mmap' } },
  } };
  assert.throws(() => parseManagerConfig(legacy), /strata.models.m.*--mmap-experts.*user_args/);
});
