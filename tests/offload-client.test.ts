import assert from 'node:assert/strict';
import test from 'node:test';
import { parseConfig } from '../src/config.js';
import { ManagerClient, ManagerHttpError, type OffloadState } from '../src/manager-client.js';
import { runOffload } from '../src/offload-client.js';

function createManager(handler: (state: OffloadState, operation: string) => OffloadState['state']) {
  const requests: string[] = [];
  const state: OffloadState = { id: '', modelId: 'model', state: 'preparing', expiresAt: 1 };
  const client = new ManagerClient(
    parseConfig({ managerUrl: 'http://127.0.0.1:8090', timeouts: { requestMs: 100, pollMs: 1 } }, process.cwd(), {}),
    async (input, init) => {
      const url = new URL(String(input));
      const operation = `${init?.method ?? 'GET'} ${url.pathname}`;
      requests.push(operation);
      state.id = init?.body ? JSON.parse(String(init.body)).id : url.searchParams.get('id')!;
      state.state = handler(state, operation);
      return Response.json(state);
    },
  );
  return { client, requests };
}

test('offload validates the full batch before requesting a lease', async () => {
  const { client, requests } = createManager(() => 'offloaded');
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 10,
    tools: [{ name: 'comfy_generate', arguments: {} }],
  }, {
    validate: async () => assert.fail('forbidden tool reached validator'),
    execute: async () => assert.fail('forbidden tool was executed'),
  }));
  assert.equal(result.state, 'failed');
  assert.match(result.error, /comfy_generate/);
  assert.deepEqual(requests, []);
});

test('offload reconciles a lost start response and restores after sequential tools', async () => {
  const { client, requests } = createManager((state, operation) => {
    if (operation === 'POST /offload') {
      state.state = 'offloaded';
      throw new TypeError('connection lost');
    }
    return operation === 'POST /offload/finish' ? 'restoring'
      : state.state === 'restoring' ? 'complete' : state.state;
  });
  const seen: string[] = [];
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 10,
    tools: [{ name: 'first', arguments: {} }, { name: 'second', arguments: {} }],
  }, {
    validate: async () => { seen.push('validate'); },
    execute: async name => {
      seen.push(name);
      await Promise.resolve();
      seen.push(`done ${name}`);
      return { isError: false, output: 'x'.repeat(5000) };
    },
  }));
  assert.deepEqual(seen, ['validate', 'first', 'done first', 'second', 'done second']);
  assert.equal(result.state, 'complete');
  assert.equal(result.model_restored, true);
  assert.equal(result.results[0].truncated, true);
  assert.deepEqual(requests, [
    'POST /offload', 'GET /offload', 'GET /offload', 'GET /offload',
    'POST /offload/finish', 'GET /offload',
  ]);
});

test('offload waits for the manager deadline on an empty batch', async () => {
  const { client, requests } = createManager((_state, operation) => {
    if (operation === 'POST /offload') return 'offloaded';
    return operation === 'GET /offload' ? 'cancelling' : 'complete';
  });
  const result = JSON.parse(await runOffload(client, 'model', { duration_seconds: 10 }, {
    validate: async tools => assert.deepEqual(tools, []),
    execute: async () => assert.fail('empty batch ran a tool'),
  }));
  assert.equal(result.model_restored, true);
  assert.deepEqual(requests, ['POST /offload', 'GET /offload', 'POST /offload/finish']);
});

test('offload cancels a running tool and waits for it before sending finish', async () => {
  const controller = new AbortController();
  let toolStopped = false;
  const { client, requests } = createManager((state, operation) => {
    if (operation === 'POST /offload') return 'offloaded';
    if (operation === 'POST /offload/cancel') return 'cancelling';
    if (operation === 'POST /offload/finish') {
      assert.equal(toolStopped, true);
      return 'complete';
    }
    return state.state;
  });
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 10,
    tools: [{ name: 'first', arguments: {} }, { name: 'second', arguments: {} }],
  }, {
    validate: async () => {},
    execute: async (name, _args, signal) => {
      assert.equal(name, 'first');
      controller.abort();
      assert.equal(signal.aborted, true);
      await new Promise(resolve => setTimeout(resolve, 10));
      toolStopped = true;
      return { isError: true, output: 'cancelled' };
    },
  }, controller.signal));
  assert.equal(result.cancelled, true);
  assert.equal(result.model_restored, true);
  assert.equal(result.results[0].name, 'first');
  assert.deepEqual(requests.filter(request => request.startsWith('POST')), [
    'POST /offload', 'POST /offload/cancel', 'POST /offload/finish',
  ]);
});

test('manual manager cancellation is reported for a timer-only lease', async () => {
  const { client } = createManager((state, operation) => {
    if (operation === 'POST /offload') return 'offloaded';
    if (operation === 'GET /offload') {
      state.cancellationReason = 'requested';
      return 'cancelling';
    }
    return 'complete';
  });
  const result = JSON.parse(await runOffload(client, 'model', { duration_seconds: 10 }, {
    validate: async () => {},
    execute: async () => assert.fail('empty batch ran a tool'),
  }));
  assert.equal(result.cancelled, true);
  assert.equal(result.cancellationReason, 'requested');
  assert.equal(result.model_restored, true);
});

test('deadline during execution aborts the tool and prevents later tools from running', async () => {
  let checks = 0;
  const { client, requests } = createManager((state, operation) => {
    if (operation === 'POST /offload') return 'offloaded';
    if (operation === 'GET /offload') {
      if (++checks === 1) return 'offloaded';
      state.cancellationReason = 'expired';
      return 'cancelling';
    }
    return 'complete';
  });
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 10,
    tools: [{ name: 'first', arguments: {} }, { name: 'second', arguments: {} }],
  }, {
    validate: async () => {},
    execute: async (name, _args, signal) => {
      assert.equal(name, 'first');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { isError: true, output: 'tool stopped' };
    },
  }));
  assert.equal(result.timed_out, true);
  assert.equal(result.model_restored, true);
  assert.equal(result.results[0].name, 'first');
  assert.deepEqual(requests, ['POST /offload', 'GET /offload', 'GET /offload', 'POST /offload/finish']);
});

test('a manager preflight refusal never executes tools or sends cleanup for a rejected lease', async () => {
  let requests = 0;
  const manager = new ManagerClient(
    parseConfig({ managerUrl: 'http://127.0.0.1:8090' }, process.cwd(), {}),
    async () => {
      requests++;
      return Response.json({ error: 'Inference remains active' }, { status: 409 });
    },
  );
  const result = JSON.parse(await runOffload(manager, 'model', {
    duration_seconds: 10, tools: [{ name: 'gpu_task', arguments: {} }],
  }, {
    validate: async () => {},
    execute: async () => assert.fail('preflight was refused'),
  }));
  assert.equal(requests, 1);
  assert.equal(result.state, 'failed');
  assert.equal(result.model_restored, false);
  assert.match(result.error, /Inference remains active/);
});

test('an uncooperative tool does not trigger finish while the manager cancels the lease', async () => {
  let checks = 0;
  const { client, requests } = createManager((state, operation) => {
    if (operation === 'POST /offload') return 'offloaded';
    assert.equal(operation, 'GET /offload');
    checks++;
    if (checks === 1) return 'offloaded';
    state.cancellationReason = 'expired';
    if (checks === 2) return 'cancelling';
    if (checks === 3) return 'restoring';
    return 'complete';
  });
  let toolSignal: AbortSignal | undefined;
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 10,
    tools: [{ name: 'first', arguments: {} }],
  }, {
    validate: async () => {},
    execute: (_name, _args, signal) => {
      toolSignal = signal;
      return new Promise(() => {});
    },
  }));
  assert.equal(toolSignal?.aborted, true);
  assert.equal(result.timed_out, true);
  assert.equal(result.model_restored, true);
  assert.deepEqual(requests.filter(request => request.startsWith('POST')), ['POST /offload']);
});

test('a stale response cannot start a GPU tool after the host deadline', async () => {
  const { client } = createManager((state, operation) => {
    state.remainingMs = 0;
    return operation === 'POST /offload/finish' ? 'complete' : 'offloaded';
  });
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 60, tools: [{ name: 'gpu_task', arguments: {} }],
  }, {
    validate: async () => {},
    execute: async () => assert.fail('lease already expired'),
  }));
  assert.equal(result.timed_out, true);
  assert.equal(result.model_restored, true);
  assert.deepEqual(result.results, []);
});

test('stop_on_error controls whether the rest of a batch runs before restoration', async () => {
  for (const stop of [true, false]) {
    const { client } = createManager((_state, operation) =>
      operation === 'POST /offload/finish' ? 'complete' : 'offloaded');
    const result = JSON.parse(await runOffload(client, 'model', {
      duration_seconds: 60, stop_on_error: stop,
      tools: [{ name: 'first', arguments: {} }, { name: 'next', arguments: {} }],
    }, {
      validate: async () => {},
      execute: async name => ({ isError: name === 'first', output: name }),
    }));
    assert.equal(result.results.length, stop ? 1 : 2);
    assert.equal(result.tools_failed, true);
    assert.equal(result.model_restored, true);
    assert.equal(result.resumable, undefined);
  }
});

test('a failed mid-plan tool holds the lease and reports the resume point', async () => {
  const { client, requests } = createManager((state, operation) => {
    state.mode = operation === 'POST /offload/hold' ? 'held' : 'running';
    return 'offloaded';
  });
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 3600, hold_on_error: true,
    tools: [{ name: 'first', arguments: {} }, { name: 'next', arguments: {} }],
  }, {
    validate: async () => {},
    execute: async name => ({ isError: name === 'first', output: name }),
  }));
  assert.deepEqual(requests, ['POST /offload', 'GET /offload', 'POST /offload/hold']);
  assert.equal(result.mode, 'held');
  assert.equal(result.resumable, true);
  assert.equal(result.resume, result.id);
  assert.equal(result.next_tool_index, 1);
  assert.equal(result.model_restored, false);
});

test('resume skips completed tools and finishes normally', async () => {
  const { client, requests } = createManager((state, operation) => {
    state.mode = 'running';
    return operation === 'POST /offload/finish' ? 'complete' : 'offloaded';
  });
  const executed: string[] = [];
  const result = JSON.parse(await runOffload(client, 'stale', {
    duration_seconds: 60, resume: 'lease1', resume_from: 1,
    tools: [{ name: 'first', arguments: {} }, { name: 'next', arguments: {} }],
  }, {
    validate: async tools => assert.deepEqual(tools.map(tool => tool.name), ['next']),
    execute: async name => { executed.push(name); return { isError: false, output: name }; },
  }));
  assert.equal(result.modelId, 'model');
  assert.deepEqual(executed, ['next']);
  assert.equal(result.model_restored, true);
  assert.deepEqual(requests, [
    'POST /offload/resume', 'GET /offload', 'POST /offload/finish',
  ]);
});

test('resume fails cleanly when the lease is gone', async () => {
  const { client } = createManager(() => { throw new ManagerHttpError(404, 'gone'); });
  const result = JSON.parse(await runOffload(client, '', {
    duration_seconds: 60, resume: 'lease1', resume_from: 0,
    tools: [{ name: 'next', arguments: {} }],
  }, { validate: async () => {}, execute: async () => assert.fail('must not run') }));
  assert.equal(result.state, 'failed');
  assert.match(result.error, /no longer exists/);
});

test('invalid resumed tools fail before taking over the lease', async () => {
  const { client, requests } = createManager(() => 'offloaded');
  const result = JSON.parse(await runOffload(client, '', {
    duration_seconds: 120, resume: 'lease1', resume_from: 1,
    tools: [{ name: 'done', arguments: {} }, { name: 'next', arguments: {} }],
  }, {
    validate: async tools => {
      assert.deepEqual(tools.map(tool => tool.name), ['next']);
      throw new Error('Invalid arguments for next');
    },
    execute: async () => assert.fail('must not run'),
  }));
  assert.equal(result.error, 'Invalid arguments for next');
  assert.deepEqual(requests, []);
});

test('a conflicting or uncertain resume never retries or cleans up another owner’s lease', async () => {
  for (const failure of [new ManagerHttpError(409, 'already running'), new TypeError('connection lost')]) {
    const { client, requests } = createManager(() => { throw failure; });
    const result = JSON.parse(await runOffload(client, 'model', {
      duration_seconds: 120, resume: 'lease1', tools: [{ name: 'next', arguments: {} }],
    }, {
      validate: async () => {},
      execute: async () => assert.fail('must not run'),
    }));
    assert.equal(result.state, 'failed');
    assert.deepEqual(requests, ['POST /offload/resume']);
  }
});

test('a lost hold response never retries or restores a potentially resumed lease', async () => {
  const { client, requests } = createManager((state, operation) => {
    if (operation === 'POST /offload/hold') {
      state.mode = 'held';
      throw new TypeError('connection lost');
    }
    return 'offloaded';
  });
  const result = JSON.parse(await runOffload(client, 'model', {
    duration_seconds: 120, hold_on_error: true,
    tools: [{ name: 'first', arguments: {} }, { name: 'next', arguments: {} }],
  }, {
    validate: async () => {},
    execute: async name => ({ isError: name === 'first', output: name }),
  }));
  assert.equal(result.resumable, undefined);
  assert.match(result.error, /connection lost/);
  assert.deepEqual(requests, ['POST /offload', 'GET /offload', 'POST /offload/hold']);
});

test('invalid resume indices and empty resume batches never reach the manager', async () => {
  const tool = { name: 'next', arguments: {} };
  for (const args of [
    { resume_from: 0, tools: [tool] },
    { resume: 'lease1' },
    { resume: 'lease1', tools: [] },
    { resume: 'lease1', resume_from: 1, tools: [tool] },
  ]) {
    const { client, requests } = createManager(() => 'offloaded');
    const result = JSON.parse(await runOffload(client, 'model', { duration_seconds: 120, ...args }, {
      validate: async () => assert.fail('invalid resume reached validation'),
      execute: async () => assert.fail('must not run'),
    }));
    assert.equal(result.state, 'failed');
    assert.match(result.error, /resume/);
    assert.deepEqual(requests, []);
  }
});

for (const [status, reason] of [[404, 'route unavailable'], [422, 'insufficient time remaining']] as const) {
  test(`a refused hold restores the model (${reason})`, async () => {
    const { client, requests } = createManager((_state, operation) => {
      if (operation === 'POST /offload/hold') throw new ManagerHttpError(status, reason);
      return operation === 'POST /offload/finish' ? 'complete' : 'offloaded';
    });
    const result = JSON.parse(await runOffload(client, 'model', {
      duration_seconds: 120, hold_on_error: true,
      tools: [{ name: 'first', arguments: {} }, { name: 'next', arguments: {} }],
    }, {
      validate: async () => {},
      execute: async name => ({ isError: name === 'first', output: name }),
    }));
    assert.equal(result.model_restored, true);
    assert.equal(result.resumable, undefined);
    assert.deepEqual(requests, ['POST /offload', 'GET /offload', 'POST /offload/hold', 'POST /offload/finish']);
  });
}
