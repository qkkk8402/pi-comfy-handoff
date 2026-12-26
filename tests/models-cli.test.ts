import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/models-cli.js', import.meta.url));

function runCli(...args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], {
      env: { ...process.env, COMFY_MANAGER_TOKEN: 'cli-test-token' },
      timeout: 10_000,
    }, (error, stdout, stderr) => {
      if (!error) resolve({ code: 0, stdout, stderr });
      else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
      else reject(error);
    });
  });
}

interface ManagerRequest {
  method: string | undefined;
  url: URL;
  authorization: string | undefined;
  body: string;
}

async function mockManager(
  t: TestContext,
  reply: (request: ManagerRequest) => [status: number, body: object],
) {
  const requests: ManagerRequest[] = [];
  const server = createServer((req, res) => {
    req.setEncoding('utf8');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const request = {
        method: req.method,
        url: new URL(req.url ?? '/', 'http://manager.test'),
        authorization: req.headers.authorization,
        body,
      };
      requests.push(request);
      const [status, payload] = reply(request);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { requests, url: `http://127.0.0.1:${address.port}` };
}

test('models CLI lists model names and statuses using the manager token', async t => {
  const manager = await mockManager(t, () => [200, { data: [
    { name: 'current-model', status: { value: 'loaded' } },
    { name: 'available-model', status: 'unloaded' },
  ] }]);
  const result = await runCli('list', '--url', manager.url);
  assert.deepEqual(result, { code: 0, stdout: 'current-model\tloaded\navailable-model\tunloaded\n', stderr: '' });
  assert.deepEqual(manager.requests.map(({ method, url, authorization }) => [method, url.pathname, authorization]), [
    ['GET', '/llama/models', 'Bearer cli-test-token'],
  ]);
});

for (const state of ['complete', 'failed'] as const) {
  test(`models CLI reports a ${state} switch operation`, async t => {
    const manager = await mockManager(t, ({ url }) => {
      if (url.pathname === '/connect') return [202, { ready: false }];
      if (url.pathname !== '/status') return [404, {}];
      return [200, { state: 'idle', modelOperation: {
        id: url.searchParams.get('operationId'),
        operation: 'connect',
        state,
        model: 'available-model',
        error: 'model load failed',
      } }];
    });
    const result = await runCli('switch', 'available-model', '--url', manager.url);
    assert.equal(result.code, state === 'complete' ? 0 : 1);
    if (state === 'complete') {
      assert.match(result.stdout, /available-model/);
      assert.equal(result.stderr, '');
    } else {
      assert.match(result.stderr, /model load failed/);
    }
    assert.deepEqual(manager.requests.map(({ method, url }) => [method, url.pathname]), [
      ['POST', '/connect'],
      ['GET', '/status'],
    ]);
    const { modelId, operationId } = JSON.parse(manager.requests[0]!.body);
    assert.equal(modelId, 'available-model');
    assert.equal(typeof operationId, 'string');
    assert.ok(operationId);
    assert.equal(manager.requests[1]!.url.searchParams.get('operationId'), operationId);
  });
}

test('models CLI prints manager HTTP errors and exits unsuccessfully', async t => {
  const manager = await mockManager(t, () => [401, { error: { message: 'Bearer token required' } }]);
  const result = await runCli('list', '--url', manager.url);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /HTTP 401.*Bearer token required/);
});

test('models CLI requires a model name for switch', async () => {
  const result = await runCli('switch');
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /npm run models -- switch MODEL/);
});

test('models CLI accepts native router catalogs with IDs', async t => {
  const manager = await mockManager(t, () => [200, { models: [{ id: 'native-id', status: 'loaded' }] }]);
  const result = await runCli('list', '--url', manager.url);
  assert.deepEqual(result, { code: 0, stdout: 'native-id\tloaded\n', stderr: '' });
});
