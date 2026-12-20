import { startInProcess } from './in-process-manager.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import extension from '../src/extension.js';

const comfyTools = ['comfy_workflow', 'comfy_generate', 'comfy_model', 'vram_offload'];

function harness(initial: string[] = [...comfyTools, 'read', 'bash']) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const events = new Map<string, Function[]>();
  let active = [...initial];
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, handler: Function) => events.set(name, [...(events.get(name) ?? []), handler]),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active = [...names]; },
  };
  extension(pi);
  return { tools, commands, events, get active() { return active; } };
}

function context(cwd: string, options: { idle?: boolean; choice?: string } = {}) {
  const messages: string[] = [];
  const calls: string[] = [];
  return {
    cwd, isIdle: () => options.idle ?? true, hasUI: true, model: { id: 'model' }, signal: new AbortController().signal,
    abort() {}, ui: {
      notify: (message: string) => messages.push(message),
      select: async (_message: string, choices: string[]) => { calls.push(...choices); return options.choice; },
      input: async () => undefined,
    }, messages, calls,
  };
}

test('disabled tools are removed on startup and next turn, other tools stay active, all entry points avoid HTTP', async t => {
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'toggle-disabled-'));
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ enabled: false }));
    const h = harness();
    assert.deepEqual([...h.tools.keys()], comfyTools);
    const ctx = context(cwd);
    let httpCalls = 0;
    t.mock.method(globalThis, 'fetch', async () => { httpCalls++; throw new TypeError('unexpected HTTP request'); });
    for (const event of ['session_start', 'before_agent_start']) await h.events.get(event)![0]!({}, ctx);
    assert.deepEqual(h.active, ['read', 'bash']);
    assert.deepEqual(await h.events.get('input')![0]!({}, ctx), { action: 'continue' });
    await h.commands.get('comfy')!.handler('status', ctx);
    assert.ok(ctx.messages.some(message => message.includes('無効')));
    assert.deepEqual(ctx.calls, []);
    for (const [name, args] of [
      ['comfy_workflow', { action: 'upload', path: 'x' }],
      ['comfy_workflow', { action: 'nodes' }],
      ['comfy_workflow', { action: 'inspect' }],
      ['comfy_workflow', { action: 'list' }],
      ['comfy_workflow', { action: 'validate', path: 'x' }],
      ['comfy_workflow', { action: 'presets' }],
      ['vram_offload', { duration_seconds: 10 }],
      ['comfy_generate', { path: 'x' }],
      ['comfy_model', { action: 'list' }],
      ['comfy_model', { action: 'download', url: 'https://civitai.com/api/download/models/12345' }],
    ] as const) {
      await assert.rejects(h.tools.get(name).execute('id', args, undefined, undefined, ctx), /disabled/);
    }
    assert.equal(httpCalls, 0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('server workflow tool normalizes listing paths, preserves UI JSON, controls overwrite and exposes manager errors', async t => {
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'server-workflow-tool-'));
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ managerUrl: 'http://manager.example:8090' }));
    const h = harness();
    const uiWorkflow = { nodes: [{ id: 1, type: 'SaveImage', widgets_values: ['image'] }], links: [], extra: { note: 'keep UI format' } };
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      let body: unknown;
      if (typeof init?.body === 'string') body = JSON.parse(init.body);
      requests.push({ url, method, body });
      if (url.endsWith('/workflows') && method === 'GET') return Response.json(['sub folder/a.json', 'readme.txt', 'nested/b.json']);
      if (url.endsWith('/workflows/workflows%2Fsub%20folder%2Fa.json') && method === 'GET') return Response.json(uiWorkflow);
      if (method === 'POST' && url.includes('conflict.json') && url.endsWith('?overwrite=false')) return Response.json({ error: { message: 'file exists' } }, { status: 409 });
      if (method === 'POST' && url.endsWith('?overwrite=false')) return Response.json({ saved: true });
      if (method === 'POST' && url.endsWith('?overwrite=true')) return Response.json({ saved: true, overwritten: true });
      if (url.endsWith('/workflows/workflows%2Funauthorized.json')) return Response.json({ error: { message: 'unauthorized' } }, { status: 401 });
      if (url.endsWith('/workflows/workflows%2Fmissing.json')) return Response.json({ error: { message: 'workflow missing' } }, { status: 404 });
      return Response.json({ error: { message: `unexpected ${method} ${url}` } }, { status: 500 });
    });
    const ctx = context(cwd);
    const tool = h.tools.get('comfy_workflow');
    const listResult = await tool.execute('list', { action: 'list' }, undefined, undefined, ctx);
    assert.deepEqual(listResult.details, ['workflows/sub folder/a.json', 'workflows/nested/b.json']);
    const path = (listResult.details as string[])[0]!;
    const getResult = await tool.execute('get', { action: 'get', path }, undefined, undefined, ctx);
    assert.deepEqual(getResult.details, uiWorkflow);
    await tool.execute('save-default', { action: 'save', path, workflow: uiWorkflow }, undefined, undefined, ctx);
    await tool.execute('save-overwrite', { action: 'save', path, workflow: uiWorkflow, overwrite: true }, undefined, undefined, ctx);
    assert.deepEqual(requests.slice(0, 4).map(({ url, method }) => [url, method]), [
      ['http://manager.example:8090/workflows', 'GET'],
      ['http://manager.example:8090/workflows/workflows%2Fsub%20folder%2Fa.json', 'GET'],
      ['http://manager.example:8090/workflows/workflows%2Fsub%20folder%2Fa.json?overwrite=false', 'POST'],
      ['http://manager.example:8090/workflows/workflows%2Fsub%20folder%2Fa.json?overwrite=true', 'POST'],
    ]);
    assert.deepEqual(requests[2]!.body, uiWorkflow);
    assert.deepEqual(requests[3]!.body, uiWorkflow);
    await assert.rejects(tool.execute('unauthorized', { action: 'get', path: 'workflows/unauthorized.json' }, undefined, undefined, ctx), /HTTP 401: unauthorized/);
    await assert.rejects(tool.execute('missing', { action: 'get', path: 'workflows/missing.json' }, undefined, undefined, ctx), /HTTP 404: workflow missing/);
    await assert.rejects(tool.execute('conflict', { action: 'save', path: 'workflows/conflict.json', workflow: uiWorkflow }, undefined, undefined, ctx), /HTTP 409: file exists/);
    await tool.execute('conflict-overwrite', { action: 'save', path: 'workflows/conflict.json', workflow: uiWorkflow, overwrite: true }, undefined, undefined, ctx);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('disabled menu enables all ComfyUI tools and keeps unrelated active tools', async () => {
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'toggle-enable-'));
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ enabled: false, outputDir: 'renders' }));
    const h = harness(['read', 'bash']);
    const ctx = context(cwd, { choice: 'ComfyUIツールを有効にする' });
    await h.commands.get('comfy').handler('', ctx);
    assert.deepEqual(h.active, ['read', 'bash', ...comfyTools]);
    assert.equal(JSON.parse(await readFile(join(cwd, '.pi/comfyui.json'), 'utf8')).outputDir, 'renders');
    assert.equal(JSON.parse(await readFile(join(cwd, '.pi/comfyui.json'), 'utf8')).enabled, true);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('enabled menu refuses a toggle while Pi is busy', async t => {
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'toggle-busy-'));
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ enabled: true }));
    t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
    const h = harness();
    const ctx = context(cwd, { idle: false, choice: 'ComfyUIツールを無効にする' });
    await h.commands.get('comfy').handler('', ctx);
    assert.ok(ctx.messages.some(message => message.includes('アイドル状態')));
    assert.ok(h.active.includes('comfy_generate'));
    assert.equal(JSON.parse(await readFile(join(cwd, '.pi/comfyui.json'), 'utf8')).enabled, true);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('enabled menu disables tools, restart removes them, and explicit enable restores them', async t => {
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'toggle-cycle-'));
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ enabled: true }));
    t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
    const first = harness(['read', 'comfy_workflow', 'comfy_generate']);
    await first.commands.get('comfy')!.handler('', context(cwd, { choice: 'ComfyUIツールを無効にする' }));
    assert.deepEqual(first.active, ['read']);
    assert.equal(JSON.parse(await readFile(join(cwd, '.pi/comfyui.json'), 'utf8')).enabled, false);

    const restarted = harness();
    await restarted.events.get('session_start')![0]!({}, context(cwd));
    assert.deepEqual(restarted.active, ['read', 'bash']);
    await restarted.commands.get('comfy')!.handler('', context(cwd, { choice: 'ComfyUIツールを有効にする' }));
    assert.deepEqual(restarted.active, ['read', 'bash', ...comfyTools]);
    assert.equal(JSON.parse(await readFile(join(cwd, '.pi/comfyui.json'), 'utf8')).enabled, true);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('workflow actions validate required fields and persist local edits without HTTP', async t => {
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'workflow-actions-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected HTTP request'); });
  const tool = harness().tools.get('comfy_workflow');
  const run = (action: string, args: object = {}) =>
    tool.execute('id', { action, ...args }, undefined, undefined, context(cwd));
  for (const action of ['upload', 'inspect', 'create', 'patch', 'get', 'save', 'validate']) {
    await assert.rejects(run(action), /path is required/);
  }
  const path = 'workflow.json';
  await assert.rejects(run('unknown', { path }), /Unknown comfy_workflow action/);
  await assert.rejects(run('create', { path }), /workflow is required/);
  await assert.rejects(run('save', { path }), /workflow is required/);
  await assert.rejects(run('patch', { path, patches: [] }), /patches is required/);
  await run('create', { path, workflow: { '1': { class_type: 'Fixture', inputs: { prompt: 'before' } } } });
  await run('patch', { path, patches: [{ op: 'setInput', nodeId: '1', input: 'prompt', value: 'after' }] });
  assert.equal((await run('inspect', { path })).details.nodeCount, 1);
  assert.equal(JSON.parse(await readFile(join(cwd, path), 'utf8'))['1'].inputs.prompt, 'after');
});

test('Pi validates nested calls and hands off to the manager without sending command arguments', async t => {
  const { createManager } = await import('../src/manager.js');
  const { parseManagerConfig } = await import('../src/manager-config.js');
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'offload-pi-'));
  let loaded = true;
  const events: string[] = [];
  const sample = () => ({ source: 'nvidia' as const, device: '0', totalMiB: 100, usedMiB: loaded ? 80 : 0, freeMiB: loaded ? 20 : 100 });
  const manager = createManager(parseManagerConfig({ stateDir: cwd, logLevel: 'silent' }, cwd, {}), {
    fetchImpl: async () => Response.json({ models_autoload: false }),
    comfy: { queue: async () => ({ running: [], pending: [] }) } as any,
    llama: {
      listModels: async () => [{ name: 'model', status: loaded ? 'loaded' : 'unloaded' }],
      unload: async () => { events.push('unload'); loaded = false; },
      load: async () => { events.push('load'); loaded = true; },
    } as any,
    vram: { read: async () => sample(), waitForRelease: async () => sample() },
  });
  t.after(async () => { await manager.close(); await rm(cwd, { recursive: true, force: true }); });
  const request = await startInProcess(manager);
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit = {}) => {
    requests.push(String(init.body ?? ''));
    return request(url, init);
  });
  const tool = harness().tools.get('vram_offload');
  const ctx = {
    ...context(cwd),
    tools: [{ name: 'bash', parameters: { type: 'object', required: ['command'], properties: { command: { type: 'string' } } } }],
    async executeTool(name: string, input: { command: string }) {
      assert.equal(loaded, false);
      assert.equal(input.command, 'private_command');
      const blocked = await fetch('http://manager/llama/v1/chat/completions', { method: 'POST' });
      assert.equal(blocked.status, 503);
      events.push(name);
      return { isError: false, result: { content: [{ type: 'text', text: 'done' }] } };
    },
  };
  const invoke = (input: object) => tool.execute('id', { duration_seconds: 5, tools: [{ name: 'bash', arguments: input }] }, undefined, undefined, ctx);
  assert.match((await invoke({})).details.error, /Invalid arguments/);
  assert.equal(requests.length, 0);
  const result = await invoke({ command: 'private_command' });
  assert.deepEqual(events, ['unload', 'bash', 'load']);
  assert.equal(result.details.results[0].output, 'done');
  assert.equal(result.details.model_restored, true);
  assert.ok(requests.every(body => !body.includes('private_command')));
  const timer = await tool.execute('id', { duration_seconds: 1 }, undefined, undefined, ctx);
  assert.equal(timer.details.cancellationReason, 'expired');
  assert.equal(timer.details.model_restored, true);
  assert.deepEqual(events, ['unload', 'bash', 'load', 'unload', 'load']);
});
