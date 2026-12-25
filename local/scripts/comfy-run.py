#!/usr/bin/env python3
"""comfy-run.py — direct ComfyUI generation via the VRAM manager (no Pi).

Submits an API-form workflow (built from a template + patches) to the manager's
POST /generate, polls /status until terminal, downloads outputs via /comfy/view.

Usage:
  comfy-run.py --template work/templates/wai-illustrious.api.json \
      [--out DIR] [--prefix STR] [--seed INT] [--steps INT] [--cfg FLOAT] \
      [--width INT --height INT] [--prompt TEXT] [--negative TEXT] \
      [--set NODE:INPUT=VALUE ...] [--model-id ID] [--id RUN_ID] [--timeout 900] \
      [--gate 180 | --no-gate]

--set applies after the named shortcuts; value is parsed as JSON if possible,
otherwise taken as a string. Node IDs are template node keys.
Exit codes: 0 complete, 2 generation failed/cancelled, 3 timeout (job may still run),
4 busy/not-ready preflight, 5 recovery_required (run ~/comfy-recover.sh).
Final stdout line: JSON {run_id, state, files}.
Activity gate: always touches gen-monitor/last_busy at generation start and at exit
(atexit), so the idle-time cron gate (gen-trigger.sh) treats real generations as GPU activity.

After a successful job the script holds the process open until the manager reports
managerPhase=llm_ready AND inferenceRequests=0 (default 180s, --gate SEC, --no-gate to skip),
then prints `GATE ready=1|0`. Why: the job reaching state=complete does NOT mean inference is
usable - the model swap-back takes ~40s (measured modelOperation.elapsedMs=41273), and a
completion notification delivered before it makes the next agent turn burn its whole 503 retry
budget. A batch wrapper passes --no-gate for intermediate jobs and leaves the default on the
LAST call, so the batch ends gated. ready=0 does not change the exit code (the job succeeded);
it means "do not start vision/LLM review from this notification yet".
"""
import argparse, atexit, copy, json, os, random, sys, time, urllib.parse, urllib.request

BASE = os.environ.get("COMFY_MANAGER_URL", "http://192.168.0.158:8090")

def manager_token():
    for line in open("/home/ai/kick-pi-web.sh"):
        if "COMFY_MANAGER_TOKEN=" in line:
            return line.split("COMFY_MANAGER_TOKEN=", 1)[1].split()[0].strip('"')
    raise SystemExit("no COMFY_MANAGER_TOKEN in kick-pi-web.sh")

TOKEN = manager_token()

LAST_BUSY = "/home/ai/.hermes-patched/state/gen-monitor/last_busy"

def touch_last_busy():
    """Mark 'GPU generation activity just happened' for the idle gate. Never fatal."""
    try:
        os.makedirs(os.path.dirname(LAST_BUSY), exist_ok=True)
        with open(LAST_BUSY, "w") as fh:
            fh.write(str(int(time.time())))
    except Exception:
        pass

def req(path, method="GET", body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, method=method, data=data,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=timeout) as resp:
        raw = resp.read()
        ct = resp.headers.get("content-type", "")
        return resp.status, (json.loads(raw) if ct.startswith("application/json") else raw)

def coerce(v):
    try:
        return json.loads(v)
    except Exception:
        return v

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--template", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--prefix", default="comfy-run")
    ap.add_argument("--id", default=None)
    ap.add_argument("--model-id", default=None)
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--steps", type=int, default=None)
    ap.add_argument("--cfg", type=float, default=None)
    ap.add_argument("--width", type=int, default=None)
    ap.add_argument("--height", type=int, default=None)
    ap.add_argument("--prompt", default=None)
    ap.add_argument("--negative", default=None)
    ap.add_argument("--set", action="append", default=[], metavar="NODE:INPUT=VALUE")
    ap.add_argument("--count", type=int, default=1, help="images in one job (1-8); distinct seeds")
    ap.add_argument("--timeout", type=int, default=900)
    ap.add_argument("--gate", type=int, default=180, metavar="SEC",
                    help="after the job completes, wait up to SEC for the manager to report llm_ready "
                         "before exiting (default 180; 0 = skip). In a multi-job batch wrapper pass "
                         "--no-gate for every intermediate job and leave the default on the LAST call.")
    ap.add_argument("--no-gate", dest="gate", action="store_const", const=0,
                    help="skip the post-generation LLM-readiness gate")
    args = ap.parse_args()
    atexit.register(touch_last_busy)  # even on error/SystemExit: treat the attempt as activity

    wf = json.load(open(args.template))
    if not isinstance(wf, dict) or not all(isinstance(v, dict) and "class_type" in v for v in wf.values()):
        raise SystemExit("template must be API-form workflow JSON ({nodeId:{class_type,inputs}})")

    def patch(nid, key, value):
        node = wf.get(nid)
        if node is None:
            raise SystemExit(f"template has no node {nid}")
        if key not in node.get("inputs", {}):
            print(f"warning: node {nid} has no input {key}; setting anyway", file=sys.stderr)
        node.setdefault("inputs", {})[key] = value

    samplers = [nid for nid, n in wf.items() if n.get("class_type") in ("KSampler", "KSamplerAdvanced")]
    latents = [nid for nid, n in wf.items() if n.get("class_type") == "EmptyLatentImage"]
    clips = [nid for nid, n in wf.items() if n.get("class_type") == "CLIPTextEncode"]
    saves = [nid for nid, n in wf.items() if n.get("class_type") == "SaveImage"]

    seed = args.seed if args.seed is not None else random.randrange(1_000_000_000)
    for nid in samplers:
        if "seed" in wf[nid]["inputs"]:
            patch(nid, "seed", seed)
        if args.steps is not None: patch(nid, "steps", args.steps)
        if args.cfg is not None: patch(nid, "cfg", args.cfg)
    for nid in latents:
        if args.width is not None: patch(nid, "width", args.width)
        if args.height is not None: patch(nid, "height", args.height)
    for nid in saves:
        patch(nid, "filename_prefix", args.prefix)
    # prompt/negative: only when exactly one positive-ish target can be inferred
    if args.prompt is not None and len(clips) >= 1:
        patch(clips[0], "text", args.prompt)
    if args.negative is not None and len(clips) >= 2:
        patch(clips[-1], "text", args.negative)
    for spec in args.set:
        try:
            nid, rest = spec.split(":", 1)
            key, value = rest.split("=", 1)
        except ValueError:
            raise SystemExit(f"--set needs NODE:INPUT=VALUE, got {spec}")
        patch(nid, key, coerce(value))

    st, s = req("/status")
    phase, state = s.get("managerPhase"), s.get("state")
    if phase != "llm_ready":
        raise SystemExit(f"preflight: managerPhase={phase} state={state}; not ready (run ~/comfy-recover.sh first)")
    if state in ("running", "accepted", "preparing", "recovery_required"):
        if state == "recovery_required":
            print(json.dumps({"run_id": None, "state": state})); raise SystemExit(5)
        print(f"preflight: GPU busy (state={state})", file=sys.stderr)
        raise SystemExit(4)

    run_id = args.id or f"comfy-run-{time.strftime('%Y%m%d-%H%M%S')}"
    n = max(1, min(args.count, 8))
    graphs = []
    for i in range(n):
        g = copy.deepcopy(wf)
        for nid in samplers:
            if "seed" in g[nid]["inputs"]:
                g[nid]["inputs"]["seed"] = seed + i if args.seed is not None else random.randrange(1_000_000_000)
        graphs.append(g)
    body = {"id": run_id, "workflows": graphs}
    if args.model_id: body["modelId"] = args.model_id
    touch_last_busy()  # mark attempt start; atexit covers completion
    st, resp = req("/generate", "POST", body)
    print(f"POST /generate -> {st}", flush=True)
    if st not in (200, 202):
        print(json.dumps(resp, ensure_ascii=False)[:600])
        raise SystemExit(2)

    out_dir = args.out or f"/home/ai/.hermes-patched/cache/scratch/comfy-run/{run_id}"
    import os; os.makedirs(out_dir, exist_ok=True)

    deadline = time.time() + args.timeout
    final, last_phase = None, None
    while time.time() < deadline:
        time.sleep(10)
        _, s = req("/status")
        state, p = s.get("state"), s.get("phase")
        if p != last_phase:
            print(f"[poll] state={state} phase={p}", flush=True)
            last_phase = p
        if state == "complete" and s.get("completed"):
            final = s; break
        if state in ("failed", "cancelled"):
            print(json.dumps({"run_id": run_id, "state": state, "error": str(s.get("error"))[:400], "files": []}))
            raise SystemExit(2)
        if state == "recovery_required":
            print(json.dumps({"run_id": run_id, "state": state, "error": str(s.get("error"))[:400], "files": []}))
            raise SystemExit(5)
    if final is None:
        print(json.dumps({"run_id": run_id, "state": "timeout", "files": []}))
        raise SystemExit(3)

    files = []
    for done in final["completed"]:
        for o in done.get("outputs", []):
            q = urllib.parse.urlencode({"filename": o["filename"], "subfolder": o.get("subfolder", ""), "type": o.get("type", "output")})
            st, raw = req("/comfy/view?" + q, timeout=120)
            if st != 200:
                print(f"warning: view failed {st} for {o}", file=sys.stderr); continue
            p = os.path.join(out_dir, o["filename"])
            open(p, "wb").write(raw)
            files.append(p)
            print(f"saved {p} ({len(raw)} bytes)", flush=True)
    print(json.dumps({"run_id": run_id, "state": "complete", "files": files}, ensure_ascii=False), flush=True)

    if args.gate > 0:
        # Hold the job open until inference is actually usable again, so a completion
        # notification never wakes an agent turn into the model swap-back window.
        deadline = time.time() + args.gate
        ready = False
        while time.time() < deadline:
            try:
                _, s2 = req("/status", timeout=15)
                phase = s2.get("managerPhase")
                queued = s2.get("inferenceRequests")
                if phase == "llm_ready" and queued == 0:
                    ready = True
                    break
                print(f"[gate] not ready: managerPhase={phase} inferenceRequests={queued}", flush=True)
            except Exception as exc:
                print(f"[gate] /status unreadable: {type(exc).__name__}: {exc}", flush=True)
            time.sleep(min(10, max(1, int(deadline - time.time()))))
        print(f"GATE ready={1 if ready else 0} "
              f"{'llm inference usable' if ready else 'unconfirmed - do not start vision/LLM review from this exit yet'}",
              flush=True)

if __name__ == "__main__":
    main()
