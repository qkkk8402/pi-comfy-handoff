import type { ServerResponse } from 'node:http';

// Only parked HTTP connections are retained. The body stays unread and the
// ordinary routing and admission checks run once, after the gate reopens.
export class InferenceWait {
  private readonly pending = new Set<() => void>();
  private readonly timeoutMs: number;

  constructor(raw = process.env.COMFY_INFERENCE_WAIT_MS ?? '0') {
    if (!/^\d+$/.test(raw) || Number(raw) > 3_600_000) {
      throw new Error('COMFY_INFERENCE_WAIT_MS must be an integer between 0 and 3600000');
    }
    this.timeoutMs = Number(raw);
  }

  get size() { return this.pending.size; }

  park(res: ServerResponse): Promise<void> | undefined {
    if (!this.timeoutMs || res.destroyed || this.size >= 8) return;
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.pending.delete(wake);
        res.off('close', wake);
        resolve();
      };
      const timer = setTimeout(wake, this.timeoutMs);
      this.pending.add(wake);
      res.once('close', wake);
    });
  }

  release(): void {
    for (const wake of this.pending) wake();
  }
}
