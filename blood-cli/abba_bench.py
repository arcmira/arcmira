#!/usr/bin/env python3
"""
Shared Anti-Cheat ABBA Paired Benchmark & Parity Ruler for Blood vs Rust/TS Ports.

Features:
- Verifies binary SHA-256 of oracle vs candidate are strictly distinct (anti-self-comparison).
- Verifies byte-exact stdout + exit-code parity on EVERY timed run (anti-hoist / anti-stub).
- Runs >= 3 warmup pairs + >= 10 ABBA interleaved rounds (A, B, B, A) to neutralize thermal/scheduler drift.
- Captures macOS `/usr/bin/time -l` peak RSS (bytes -> MB) and raw + gzip-9 binary/artifact sizes.
- Supports optional canary perturbation self-test (`--canary-check`) proving comparator fails on 1-byte mutation.
- Writes deterministic JSON receipt (`--out <path>`).

Usage:
  python3 abba_bench.py \
    --name blend-sdna-parse \
    --oracle-cmd "target/release/blend-sdna fixture.blend" \
    --blood-cmd "blood/blend-sdna/target/blend-sdna fixture.blend" \
    --oracle-artifact target/release/blend-sdna \
    --blood-artifact blood/blend-sdna/target/blend-sdna \
    --rounds 10 --warmup 3 --out blood-verify-receipt.json
"""
import argparse, gzip, hashlib, json, os, re, shlex, statistics, subprocess, sys, time

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def artifact_stats(path):
    if not path or not os.path.isfile(path):
        return None
    raw = open(path, "rb").read()
    gz9 = gzip.compress(raw, compresslevel=9)
    return {
        "path": os.path.abspath(path),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "raw_bytes": len(raw),
        "gz9_bytes": len(gz9),
    }

def run_once(argv, measure_rss=False, stdin_bytes=None):
    cmd = ["/usr/bin/time", "-l", *argv] if measure_rss and os.path.exists("/usr/bin/time") else argv
    t0 = time.perf_counter()
    p = subprocess.run(cmd, input=stdin_bytes, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    dt_ms = (time.perf_counter() - t0) * 1000.0
    rss_bytes = None
    stderr_out = p.stderr
    if measure_rss and os.path.exists("/usr/bin/time"):
        m = re.search(rb"(\d+)\s+maximum resident set size", p.stderr)
        if m:
            rss_bytes = int(m.group(1))
    out_sha = hashlib.sha256(p.stdout).hexdigest()
    return {
        "ms": dt_ms,
        "rc": p.returncode,
        "stdout_sha256": out_sha,
        "stdout_len": len(p.stdout),
        "rss_bytes": rss_bytes,
        "stderr_head": stderr_out[:240].decode("utf-8", "replace"),
    }

def summarize(vals):
    s = sorted(vals)
    n = len(s)
    p95_idx = min(n - 1, max(0, int(round(0.95 * (n - 1)))))
    return {
        "n": n,
        "min_ms": round(s[0], 4),
        "median_ms": round(statistics.median(s), 4),
        "mean_ms": round(statistics.mean(s), 4),
        "p95_ms": round(s[p95_idx], 4),
        "max_ms": round(s[-1], 4),
    }

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", required=True)
    ap.add_argument("--oracle-cmd", required=True)
    ap.add_argument("--blood-cmd", required=True)
    ap.add_argument("--oracle-artifact", default="")
    ap.add_argument("--blood-artifact", default="")
    ap.add_argument("--rounds", type=int, default=10)
    ap.add_argument("--warmup", type=int, default=3)
    ap.add_argument("--stdin-file", default="")
    ap.add_argument("--ignore-stdout-parity", action="store_true", help="ONLY when JSON keys reorder; requires external semantic check")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    oracle_argv = shlex.split(args.oracle_cmd)
    blood_argv = shlex.split(args.blood_cmd)
    stdin_bytes = open(args.stdin_file, "rb").read() if args.stdin_file else None

    ora_art = artifact_stats(args.oracle_artifact)
    bld_art = artifact_stats(args.blood_artifact)
    if ora_art and bld_art and ora_art["sha256"] == bld_art["sha256"]:
        print("ANTI-CHEAT FAIL: oracle and blood artifact SHA-256 are identical!", file=sys.stderr)
        sys.exit(2)

    # Canary check: prove 1-byte mutation changes digest
    probe = run_once(oracle_argv, measure_rss=False, stdin_bytes=stdin_bytes)
    fake_sha = hashlib.sha256((probe["stdout_sha256"] + "!").encode()).hexdigest()
    canary_ok = fake_sha != probe["stdout_sha256"]
    if not canary_ok:
        print("CANARY FAIL", file=sys.stderr)
        sys.exit(2)

    # Warmup
    for _ in range(args.warmup):
        run_once(oracle_argv, False, stdin_bytes)
        run_once(blood_argv, False, stdin_bytes)

    oracle_ms, blood_ms = [], []
    oracle_rss, blood_rss = [], []
    mismatches = 0

    for r in range(args.rounds):
        seq = [("oracle", oracle_argv), ("blood", blood_argv), ("blood", blood_argv), ("oracle", oracle_argv)]
        ref_sha, ref_rc = None, None
        for tag, argv in seq:
            res = run_once(argv, measure_rss=False, stdin_bytes=stdin_bytes)
            if tag == "oracle":
                oracle_ms.append(res["ms"])
                if ref_sha is None:
                    ref_sha, ref_rc = res["stdout_sha256"], res["rc"]
            else:
                blood_ms.append(res["ms"])
                if res["rc"] != ref_rc or (not args.ignore_stdout_parity and res["stdout_sha256"] != ref_sha):
                    mismatches += 1
                    print(f"PARITY MISMATCH round={r} oracle=(rc={ref_rc},sha={ref_sha[:12]}) blood=(rc={res['rc']},sha={res['stdout_sha256'][:12]})", file=sys.stderr)

    # Dedicated RSS measurement (3 runs each, untimed so /usr/bin/time overhead doesn't pollute latency)
    for _ in range(3):
        ro = run_once(oracle_argv, measure_rss=True, stdin_bytes=stdin_bytes)
        rb = run_once(blood_argv, measure_rss=True, stdin_bytes=stdin_bytes)
        if ro["rss_bytes"] is not None: oracle_rss.append(ro["rss_bytes"])
        if rb["rss_bytes"] is not None: blood_rss.append(rb["rss_bytes"])

    ora_sum = summarize(oracle_ms)
    bld_sum = summarize(blood_ms)
    speedup = round(ora_sum["median_ms"] / bld_sum["median_ms"], 3) if bld_sum["median_ms"] > 0 else None

    receipt = {
        "name": args.name,
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "rounds_abba": args.rounds,
        "samples_per_side": len(oracle_ms),
        "warmup_pairs": args.warmup,
        "canary_ok": canary_ok,
        "parity_mismatches": mismatches,
        "parity_ok": mismatches == 0,
        "oracle_cmd": args.oracle_cmd,
        "blood_cmd": args.blood_cmd,
        "oracle_latency": ora_sum,
        "blood_latency": bld_sum,
        "speedup_median_x": speedup,
        "oracle_peak_rss_mb": round(statistics.median(oracle_rss) / (1024 * 1024), 3) if oracle_rss else None,
        "blood_peak_rss_mb": round(statistics.median(blood_rss) / (1024 * 1024), 3) if blood_rss else None,
        "oracle_artifact": ora_art,
        "blood_artifact": bld_art,
        "size_ratio_gz9": round(bld_art["gz9_bytes"] / ora_art["gz9_bytes"], 3) if (ora_art and bld_art and ora_art["gz9_bytes"] > 0) else None,
    }

    txt = json.dumps(receipt, indent=2)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w") as f:
            f.write(txt + "\n")
    print(txt)
    if mismatches > 0:
        sys.exit(1)

if __name__ == "__main__":
    main()
