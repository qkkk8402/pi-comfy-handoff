import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { observeInferenceResponse } from '../src/inference-metrics.js';
import { parseManagerConfig } from '../src/manager-config.js';
import { createManager } from '../src/manager.js';
import { startInProcess } from './in-process-manager.js';

test('inference metrics allow only known finite nonnegative counters', () => {
  const metrics = observeInferenceResponse(Response.json({}));
  metrics.write(Buffer.from(JSON.stringify({
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: -1, other: 15 },
    timings: { predicted_per_second: 12.4, draft_n: 32, draft_n_accepted: 14, predicted_ms: 'secret', unknown: 28 },
    choices: [{ text: 'private data' }],
  })));
  assert.deepEqual(metrics.finish(), {
    stream: false,
    usage: { prompt_tokens: 100, completion_tokens: 20 },
    timings: { predicted_per_second: 12.4, draft_n: 32, draft_n_accepted: 14 },
  });
});

test('inference metrics record separate timing and usage events after clipping a long stream', () => {
  const metrics = observeInferenceResponse(new Response('', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
  metrics.write(Buffer.from('data: ' + 'x'.repeat(200_000)));
  metrics.write(Buffer.from('\r\n\r\ndata: {"timings":{"predicted_'));
  metrics.write(Buffer.from('n":10}}\r\n\r\ndata: {"usage":\r\ndata: {"completion_tokens":10}}\r\n\r\ndata: [DONE]\r\n\r\n'));
  assert.deepEqual(metrics.finish(), { stream: true, usage: { completion_tokens: 10 }, timings: { predicted_n: 10 } });
});

test('inference metrics discard oversized JSON samples', () => {
  const metrics = observeInferenceResponse(Response.json({}));
  metrics.write(Buffer.from('{"usage":{"prompt_tokens":10},"text":"'));
  metrics.write(Buffer.from('x'.repeat(200_000) + '"}'));
  assert.deepEqual(metrics.finish(), { stream: false });
});

test('manager preserves the inference stream and emits numeric metrics only when enabled', async () => {
  const old = process.env.COMFY_INFERENCE_METRICS;
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(join('work', 'inference-metrics-'));
  const chunks = [
    'data: {"choices":[{"text":"private-completion"}]}\n\n',
    'data: {"timings":{"predicted_per_second":12.4,"secret":"private-metadata"}}\n\n',
    'data: {"usage":{"completion_tokens":2}}\n\ndata: [DONE]\n\n',
  ];
  const sent = JSON.stringify({ messages: [{ content: 'private-prompt' }] });
  try {
    for (const enabled of ['0', '1']) {
      process.env.COMFY_INFERENCE_METRICS = enabled;
      const logs: string[] = [];
      const manager = createManager(parseManagerConfig({ stateDir: directory }), {
        vram: {
          async read() { return undefined; },
          async waitForRelease() { throw new Error('Unexpected VRAM operation'); },
        },
        logSink: line => logs.push(line),
        fetchImpl: async (url, options) => {
          if (String(url).endsWith('/props')) return Response.json({ models_autoload: false });
          if (String(url).endsWith('/models')) return Response.json({ models: [{ name: 'test', status: 'loaded' }] });
          assert.equal(options?.body, sent);
          const encoder = new TextEncoder();
          return new Response(new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      try {
        const request = await startInProcess(manager);
        const response = await request('http://manager.test/llama/v1/chat/completions?private-query', { method: 'POST', body: sent });
        const result = await response.text();
        assert.equal(response.status, 200, result);
        assert.equal(result, chunks.join(''));
        const metrics = logs.filter(line => line.includes('inference_metrics '));
        if (enabled === '0') assert.deepEqual(metrics, []);
        else {
          assert.equal(metrics.length, 1);
          assert.match(metrics[0]!, /"completion_tokens":2/);
          assert.match(metrics[0]!, /"predicted_per_second":12.4/);
          assert.doesNotMatch(metrics[0]!, /private-/);
        }
      } finally {
        await manager.close();
      }
    }
  } finally {
    if (old === undefined) delete process.env.COMFY_INFERENCE_METRICS;
    else process.env.COMFY_INFERENCE_METRICS = old;
    await rm(directory, { recursive: true, force: true });
  }
});
