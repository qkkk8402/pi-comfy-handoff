import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadLora, LoraDownloadError } from '../src/lora.js';

function safetensors(lora = true): Buffer {
  const header = Buffer.from(JSON.stringify({
    [lora ? 'lora_unet_block.lora_down.weight' : 'model.weight']:
      { dtype: 'F32', shape: [1], data_offsets: [0, 4] },
    ...(lora ? { 'lora_unet_block.lora_up.weight': { dtype: 'F32', shape: [1], data_offsets: [4, 8] } } : {}),
  }));
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.byteLength));
  return Buffer.concat([prefix, header, Buffer.from(lora ? [0, 0, 0, 0, 0, 0, 0, 0] : [0, 0, 0, 0])]);
}

async function inDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(join(process.cwd(), 'work', 'lora-'));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('downloads a public Civitai LoRA, follows only approved HTTPS CDN redirects, and preserves existing files', async () => {
  await inDirectory(async (directory) => {
    const originalFetch = globalThis.fetch;
    const bytes = safetensors();
    let calls = 0;
    globalThis.fetch = (async (input, init) => {
      calls++;
      assert.equal(init?.redirect, 'manual');
      assert.equal(init?.headers, undefined);
      if (calls % 2 === 1) return new Response(null, { status: 307, headers: {
        location: 'https://civitai-delivery-worker-prod.5ac0637cfd0766c97916cefa3764fbdf.r2.cloudflarestorage.com/model.safetensors',
      } });
      assert.equal(new URL(String(input)).hostname, 'civitai-delivery-worker-prod.5ac0637cfd0766c97916cefa3764fbdf.r2.cloudflarestorage.com');
      return new Response(new Blob([new Uint8Array(bytes)]), { headers: { 'content-length': String(bytes.length) } });
    }) as typeof fetch;
    try {
      const result = await downloadLora('https://civitai.com/api/download/models/12345', directory, bytes.length);
      assert.deepEqual(result, { filename: 'model.safetensors', bytes: bytes.length });
      assert.deepEqual(await readFile(join(directory, result.filename)), bytes);
      await assert.rejects(downloadLora('https://civitai.com/api/download/models/12345', directory, bytes.length),
        (error: unknown) => error instanceof LoraDownloadError && error.code === 'file_exists');
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('rejects private URLs, unapproved redirects, oversized bodies, and non-LoRA safetensors without leaving files', async () => {
  await inDirectory(async (directory) => {
    await assert.rejects(downloadLora('https://civitai.com/api/download/models/1?token=secret', directory, 1000),
      (error: unknown) => error instanceof LoraDownloadError && error.code === 'not_public');
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: 'https://attacker.example/file.safetensors' } })) as typeof fetch;
      await assert.rejects(downloadLora('https://huggingface.co/user/repo/resolve/main/file.safetensors', directory, 1000),
        (error: unknown) => error instanceof LoraDownloadError && error.code === 'unsafe_redirect');
      globalThis.fetch = (async () => new Response(new Blob([new Uint8Array(safetensors())]), { headers: { 'content-disposition': 'attachment; filename="safe.safetensors"' } })) as typeof fetch;
      await assert.rejects(downloadLora('https://huggingface.co/user/repo/resolve/main/file.safetensors', directory, 10),
        (error: unknown) => error instanceof LoraDownloadError && error.code === 'too_large');
      globalThis.fetch = (async () => new Response(new Blob([new Uint8Array(safetensors(false))]), { headers: { 'content-disposition': 'attachment; filename="safe.safetensors"' } })) as typeof fetch;
      await assert.rejects(downloadLora('https://huggingface.co/user/repo/resolve/main/file.safetensors', directory, 1000),
        (error: unknown) => error instanceof LoraDownloadError && error.code === 'invalid_file');
    } finally { globalThis.fetch = originalFetch; }
    assert.deepEqual(await readdir(directory), []);
  });
});

test('Hugging Face keeps the original filename across a signed redirect and checks declared size', async t => {
  await inDirectory(async directory => {
    const data = safetensors();
    const url = 'https://huggingface.co/user/repo/resolve/main/水彩.safetensors?download=true';
    let location = 'https://cas-bridge.xethub.hf.co:444/object';
    t.mock.method(globalThis, 'fetch', async (input: URL) => {
      if (input.hostname === 'huggingface.co') return new Response(null, { status: 302, headers: { location } });
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(data.subarray(0, 3));
          controller.enqueue(data.subarray(3));
          controller.close();
        },
      }), { headers: { 'content-length': String(data.length) } });
    });
    await assert.rejects(downloadLora(url, directory, data.length), { code: 'unsafe_redirect' });
    location = 'https://cas-bridge.xethub.hf.co/object?signature=fixture';
    await assert.rejects(downloadLora(url, directory, data.length - 1), { code: 'too_large' });
    assert.deepEqual(await downloadLora(url, directory, data.length), { filename: '水彩.safetensors', bytes: data.length });
    assert.deepEqual(await readFile(join(directory, '水彩.safetensors')), data);
  });
});

test('Hugging Face follows its AWS CDN redirect and rejects lookalike or cross-provider hosts', async t => {
  await inDirectory(async directory => {
    const data = safetensors();
    const original = 'https://huggingface.co/user/repo/resolve/main/style.safetensors';
    let location = 'https://us.aws.cdn.hf.co/xet-bridge-us/123?signature=fixture';
    const requests = t.mock.method(globalThis, 'fetch', async (input: URL) => {
      if (input.hostname === 'huggingface.co') return new Response(null, { status: 302, headers: { location } });
      return new Response(new Uint8Array(data));
    });
    assert.deepEqual(await downloadLora(original, directory, data.length), { filename: 'style.safetensors', bytes: data.length });
    assert.deepEqual(await readFile(join(directory, 'style.safetensors')), data);
    for (const host of ['us.aws.cdn.hf.co.attacker.example', 'not-us.aws.cdn.hf.co', 'b2.civitai.com']) {
      location = `https://${host}/file.safetensors`;
      requests.mock.resetCalls();
      await assert.rejects(downloadLora(original, directory, data.length), { code: 'unsafe_redirect' });
      assert.equal(requests.mock.callCount(), 1);
    }
  });
});

test('Civitai preserves bracketed attachment names but rejects path components', async t => {
  await inDirectory(async directory => {
    const data = safetensors();
    const url = 'https://civitai.com/api/download/models/1558543';
    let filename: string;
    t.mock.method(globalThis, 'fetch', async (input: URL) => {
      if (input.hostname === 'civitai.com') return new Response(null, { status: 307, headers: { location: 'https://b2.civitai.com/object' } });
      return new Response(new Uint8Array(data), { headers: { 'content-disposition': `attachment; filename="${filename}"` } });
    });
    for (filename of ['../escape.safetensors', '..\\escape.safetensors', 'folder/name.safetensors']) {
      await assert.rejects(downloadLora(url, directory, data.length), { code: 'invalid_file' });
    }
    assert.deepEqual(await readdir(directory), []);
    for (filename of ['Abstract Painting - Style [LoRA] - Pony V6 XL.safetensors', '[Style] ink.safetensors']) {
      assert.deepEqual(await downloadLora(url, directory, data.length), { filename, bytes: data.length });
      assert.deepEqual(await readFile(join(directory, filename)), data);
    }
  });
});

test('Civitai API keys are sent only to the first validated API request', async t => {
  await inDirectory(async directory => {
    const data = safetensors();
    const key = 'civitai-secret-test-key';
    const requests = t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
      if (input.hostname === 'civitai.com') {
        assert.equal(input.pathname, '/api/download/models/12345');
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`);
        return new Response(null, { status: 307, headers: { location: 'https://b2.civitai.com/model.safetensors?signature=fixture' } });
      }
      assert.equal(input.hostname, 'b2.civitai.com');
      assert.equal(init?.headers, undefined);
      return new Response(new Uint8Array(data));
    });
    const result = await downloadLora('https://civitai.com/api/download/models/12345', directory, data.length, key);
    assert.deepEqual(result, { filename: 'model.safetensors', bytes: data.length });
    assert.equal(requests.mock.callCount(), 2);
  });
});

test('Civitai authentication failures have safe key guidance without exposing secrets or response details', async t => {
  await inDirectory(async directory => {
    const key = 'very-secret-civitai-key';
    let responseStatus = 401;
    const fetchMock = t.mock.method(globalThis, 'fetch', async (_input: URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('authorization');
      if (!authorization) assert.equal(init?.headers, undefined);
      else assert.equal(authorization, `Bearer ${key}`);
      return new Response(JSON.stringify({ error: `private response contains ${key}` }), {
        status: responseStatus,
      });
    });
    const url = 'https://civitai.com/api/download/models/12345';
    for (const [apiKey, status, expectedCode] of [
      [undefined, 401, 'civitai_key_required'],
      [undefined, 403, 'civitai_key_required'],
      [key, 401, 'civitai_auth_failed'],
      [key, 403, 'civitai_forbidden'],
    ] as const) {
      responseStatus = status;
      fetchMock.mock.resetCalls();
      await assert.rejects(downloadLora(url, directory, 1024, apiKey), (error: unknown) => {
        assert.ok(error instanceof LoraDownloadError);
        assert.equal(error.code, expectedCode);
        if (expectedCode === 'civitai_key_required') assert.equal(error.message, 'Set CIVITAI_API_KEY in the manager environment and retry.');
        else assert.match(error.message, /Civitai/);
        assert.equal(`${error.name} ${error.message} ${error.stack ?? ''}`.includes(key), false);
        assert.equal(`${error.name} ${error.message}`.includes('private response contains'), false);
        return true;
      });
      assert.equal(fetchMock.mock.callCount(), 1);
    }
  });
});

test('a Civitai key is never sent to Hugging Face', async t => {
  await inDirectory(async directory => {
    const data = safetensors();
    const key = 'never-send-this-civitai-key';
    const requests = t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
      if (input.hostname === 'huggingface.co') {
        assert.equal(init?.headers, undefined);
        return new Response(null, { status: 302, headers: { location: 'https://cas-bridge.xethub.hf.co/object?signature=fixture' } });
      }
      assert.equal(input.hostname, 'cas-bridge.xethub.hf.co');
      assert.equal(init?.headers, undefined);
      return new Response(new Uint8Array(data));
    });
    const result = await downloadLora('https://huggingface.co/user/repo/resolve/main/style.safetensors', directory, data.length, key);
    assert.deepEqual(result, { filename: 'style.safetensors', bytes: data.length });
    assert.equal(requests.mock.callCount(), 2);
  });
});

test('Civitai cannot reflect a key into a redirect or saved filename', async t => {
  await inDirectory(async directory => {
    const key = 'fixture-civitai-secret';
    const url = 'https://civitai.com/api/download/models/12345';
    const requests = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
      status: 307, headers: { location: `https://b2.civitai.com/model.safetensors?token=${key}` },
    }));
    await assert.rejects(downloadLora(url, directory, 1024, key), { code: 'unsafe_redirect' });
    assert.equal(requests.mock.callCount(), 1);
    requests.mock.mockImplementationOnce(async () => new Response(new Uint8Array(safetensors()), {
      headers: { 'content-disposition': `attachment; filename="${key}.safetensors"` },
    }));
    await assert.rejects(downloadLora(url, directory, 1024, key), { code: 'invalid_file' });
    assert.deepEqual(await readdir(directory), []);
  });
});

test('HF retries denied anonymous resolve once with HF_TOKEN and strips auth before redirect', async t => {
  await inDirectory(async directory => {
    const url = 'https://huggingface.co/user/repo/resolve/main/file.safetensors';
    const data = safetensors();
    const calls: Array<[string, string | null]> = [];
    t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
      calls.push([input.href, new Headers(init?.headers).get('authorization')]);
      if (calls.length === 1) return new Response(null, { status: 401 });
      if (calls.length === 2) return new Response(null, { status: 302, headers: { location: 'https://cas-bridge.xethub.hf.co/blob' } });
      return new Response(new Uint8Array(data));
    });
    await downloadLora(url, directory, data.length, 'civitai', 'hf-test');
    assert.deepEqual(calls, [[url, null], [url, 'Bearer hf-test'], ['https://cas-bridge.xethub.hf.co/blob', null]]);
  });
});

test('HF denied, missing and public downloads are distinguished without revealing a token', async t => {
  await inDirectory(async directory => {
    const url = 'https://huggingface.co/user/repo/resolve/main/file.safetensors';
    let status = 403;
    const data = safetensors();
    const requests = t.mock.method(globalThis, 'fetch', async () =>
      status === 200 ? new Response(new Uint8Array(data)) : new Response('hf-test', { status }));
    await assert.rejects(downloadLora(url, directory, 1024), { code: 'hf_access_required' });
    await assert.rejects(downloadLora(url, directory, 1024, undefined, 'hf-test'), (e: LoraDownloadError) =>
      e.code === 'hf_access_denied' && !e.message.includes('hf-test'));
    status = 404;
    await assert.rejects(downloadLora(url, directory, 1024, undefined, 'hf-test'), { code: 'not_found' });
    status = 200;
    await downloadLora(url, directory, 1024, undefined, 'hf-test');
    assert.equal(requests.mock.callCount(), 5);
  });
});
