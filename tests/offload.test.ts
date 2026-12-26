import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Offload } from '../src/offload.js';

test('offload restart preserves its lease, applies expiry grace, and restores after the deadline', async () => {
  const work = resolve('work');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'offload-journal-'));
  const journal = join(directory, 'offload.json');
  const endpoint = 'http://127.0.0.1:8080';
  let restores = 0;
  let released = false;
  let unloaded = false;
  const actions = {
    async preflight() {},
    async unload() { unloaded = true; },
    async readFreeMiB() { return unloaded ? 24000 : 10000; },
    async waitForRelease() {},
    async restore(modelId: string, minimum?: number) {
      assert.equal(modelId, 'model');
      assert.equal(minimum, 14000);
      restores++;
    },
    releaseGate(restored: boolean) { released = restored; },
    reportError(error: unknown) { return String(error); },
  };
  let offload = new Offload(directory, endpoint, actions);
  async function restart() {
    await offload.close();
    offload = new Offload(directory, endpoint, actions);
    await offload.readJournal();
    await offload.resume();
  }
  try {
    const active = await offload.start('lease', 'model', 600);
    assert.equal(active.state, 'offloaded');
    assert.equal(offload.finishHeld('lease'), undefined);
    await offload.changeMode('lease', 'held');
    const resume = offload.changeMode('lease', 'running');
    assert.ok(resume);
    assert.equal(offload.finishHeld('lease'), undefined);
    await resume;
    await restart();
    assert.deepEqual(offload.get('lease'), active);
    assert.equal(restores, 0);

    await offload.close();
    const data = JSON.parse(await readFile(journal, 'utf8'));
    data.operation.expiresAt = Date.now() - 500;
    await writeFile(journal, JSON.stringify(data));
    await restart();
    assert.equal(offload.get()?.state, 'cancelling');
    assert.equal(offload.get()?.cancellationReason, 'expired');
    assert.equal(restores, 0);

    await restart();
    assert.equal(offload.get()?.state, 'cancelling');
    const cancelling = JSON.parse(await readFile(journal, 'utf8'));
    cancelling.operation.restoreAt = Date.now() - 1;
    await offload.close();
    await writeFile(journal, JSON.stringify(cancelling));
    await restart();

    assert.equal(offload.get()?.state, 'complete');
    assert.equal(restores, 1);
    assert.equal(released, true);
    const changedEndpoint = new Offload(directory, 'http://127.0.0.1:8081', actions);
    await changedEndpoint.readJournal();
    assert.equal(changedEndpoint.get(), undefined);
  } finally {
    await offload.close();
    await rm(directory, { recursive: true, force: true });
  }
});
