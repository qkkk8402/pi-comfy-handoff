import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import extension from '../src/extension.js';

function harness() {
  const tools = new Map<string, any>();
  extension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: () => undefined,
    on: () => undefined,
  } as any);
  return tools;
}

function context(cwd: string) {
  return { cwd, model: { id: 'test-model' }, ui: { notify() {} }, isIdle: () => true };
}

test('comfy_model lists installed LoraLoader choices and downloads only an explicitly supplied model URL without credentials', async t => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'comfy-model-'));
  const calls: Array<{ url: string; method: string; body?: unknown; signal?: AbortSignal | null }> = [];
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ managerUrl: 'http://manager.example:8090' }));
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body, signal: init?.signal });
      if (url.endsWith('/comfy/object_info')) return Response.json({
        LoraLoader: { input: { required: { lora_name: [['zeta.safetensors', 'alpha.safetensors', 'zeta.safetensors']] } } },
      });
      if (url.endsWith('/models/lora/download')) return Response.json({ filename: 'custom.safetensors', bytes: 1234 });
      return Response.json({ error: 'unexpected request' }, { status: 404 });
    });
    const tools = harness();
    const tool = tools.get('comfy_model');
    const ctx = context(cwd);
    const listed = await tool.execute('list', { action: 'list' }, undefined, undefined, ctx);
    assert.deepEqual(listed.details, { loras: ['alpha.safetensors', 'zeta.safetensors'] });

    const downloaded = await tool.execute('download', {
      action: 'download', url: 'https://huggingface.co/example/styles/resolve/main/custom.safetensors?download=true',
    }, undefined, undefined, ctx);
    assert.deepEqual(downloaded.details, { filename: 'custom.safetensors', bytes: 1234 });
    await tool.execute('civitai-download', {
      action: 'download', url: 'https://civitai.com/api/download/models/12345?type=Model&format=SafeTensor',
    }, undefined, undefined, ctx);
    assert.deepEqual(calls.map(({ url, method }) => [url, method]), [
      ['http://manager.example:8090/comfy/object_info', 'GET'],
      ['http://manager.example:8090/models/lora/download', 'POST'],
      ['http://manager.example:8090/models/lora/download', 'POST'],
    ]);
    assert.deepEqual(calls[1]?.body, { url: 'https://huggingface.co/example/styles/resolve/main/custom.safetensors?download=true' });
    assert.deepEqual(calls[2]?.body, { url: 'https://civitai.com/api/download/models/12345?type=Model&format=SafeTensor' });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('comfy_model rejects invalid download URLs and embedded credentials before manager access', async t => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'comfy-model-url-'));
  try {
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await writeFile(join(cwd, '.pi/comfyui.json'), JSON.stringify({ managerUrl: 'http://manager.example:8090' }));
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ filename: 'x.safetensors', bytes: 1 }); });
    const tool = harness().get('comfy_model');
    const ctx = context(cwd);
    await assert.rejects(tool.execute('missing', { action: 'download' }, undefined, undefined, ctx), /url is required/);
    for (const url of [
      'https://example.com/model.safetensors',
      'http://huggingface.co/example/styles/resolve/main/custom.safetensors',
      'https://huggingface.co/example/styles/blob/main/custom.safetensors',
      'https://huggingface.co/example/styles/resolve/main/custom.ckpt',
      'https://huggingface.co/example/styles/resolve/main/custom.safetensors?token=secret',
      'https://civitai.com/api/download/models/12345?token=secret',
      'https://civitai.com/api/download/models/not-a-model-id',
    ]) {
      await assert.rejects(tool.execute('invalid', { action: 'download', url }, undefined, undefined, ctx));
    }
    assert.equal(calls, 0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
