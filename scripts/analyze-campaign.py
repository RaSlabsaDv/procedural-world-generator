"""Derive report tables and figures from original Architecture Race exports.

Reads (never modifies) the raw JSON exports listed in <session>/runs.csv plus the
startup/offline evidence files, and writes CSV/Markdown tables and PNG/SVG figures.
Only measured, successful trials from eligible experiments and eligible compared
pairs enter distributions. Quartiles use sorted index (n-1)*p with linear
interpolation, matching the app (docs/specs/ARCHITECTURE_RACE_V1.md).

    python3 scripts/analyze-campaign.py local-coursework/S1 local-coursework/analysis \
        [--startup local-coursework/startup/startup-*.json] [--offline local-coursework/offline/offline-*.json]
"""
import argparse
import csv
import json
from collections import defaultdict
from pathlib import Path

import numpy as np

LOCAL, REMOTE = "#2a78d6", "#eb6834"  # validated categorical slots 1-2 (light surface)
INK, MUTED, GRID, SURFACE = "#1f1f1e", "#5f5e58", "#e4e3de", "#fcfcfb"
LABELS = {
    "en": dict(local="Local", remote="Remote", localWasm="Local (WASM)", remoteServer="Remote (server)",
               sizeAxis="Map size (cells, log scale)", computeAxis="Core computation, s (log scale)",
               requestAxisLog="Request to data ready, s (log scale)", requestAxis="Request to data ready, s",
               iterAxis="Erosion iterations", ratioAxis="Remote / Local request time (paired median)",
               shareAxis="Share of request time, % (solid: Core computation · hatched: combined overhead)",
               shareOf="{share}% of {total} s", above="above 1: Local faster", below="below 1: Remote faster",
               f2="Core computation time vs map size (32 erosion iterations)", f3="Time until usable data vs map size",
               f4="Time until usable data vs erosion work (128² map)",
               f5="Core computation share of one median-request call (32 iterations)", f6="Paired latency ratio vs map size"),
    # Ukrainian report figures carry their title in the document caption, not in the image.
    "uk": dict(local="Local", remote="Remote", localWasm="Local (WASM)", remoteServer="Remote (сервер)",
               sizeAxis="Розмір карти, клітинок (логарифмічна шкала)", computeAxis="Час обчислення ядра, с (лог. шкала)",
               requestAxisLog="Час до готових даних, с (лог. шкала)", requestAxis="Час до готових даних, с",
               iterAxis="Кількість ітерацій ерозії", ratioAxis="Remote / Local, час запиту (медіана пар)",
               shareAxis="Частка часу запиту, %  (суцільна — ядро, штрихована — накладні витрати)",
               shareOf="{share} % від {total} с", above="вище 1: швидший Local", below="нижче 1: швидший Remote",
               f2="", f3="", f4="", f5="", f6=""),
}
SIZE_CASES = ["S64", "S128", "S256", "S512"]
ITER_CASES = ["I0", "S128", "I64"]  # S128 is the shared 128x128, 32-iteration point


def quart(values):
    a = np.sort(np.asarray(values, dtype=float))
    if a.size == 0:
        return dict(n=0, median=None, q1=None, q3=None, iqr=None, min=None, max=None)
    q1, med, q3 = np.quantile(a, [0.25, 0.5, 0.75], method="linear")
    return dict(n=int(a.size), median=med, q1=q1, q3=q3, iqr=q3 - q1, min=a[0], max=a[-1])


def load_session(session_dir):
    series = []
    with open(session_dir / "runs.csv", newline="") as f:
        for row in csv.DictReader(f):
            exported = json.loads((session_dir / "raw" / row["file"]).read_text())
            assert exported["specialNumbers"] == [], "special numbers need restoring"
            series.append((row, exported["experiment"]))
    return series


def analyze_series(row, exp):
    eligible_experiment = exp["assessment"]["status"] == "eligible" and exp["complete"]
    pair_ok = {
        v["pairId"]: v["status"] == "compared" and v["assessment"]["status"] == "eligible"
        for v in exp["verifications"]
    }
    measured = [t for t in exp["trials"] if t["phase"] == "measured"]
    included = [
        t for t in measured
        if eligible_experiment and t["status"] == "success" and pair_ok.get(t["pairId"], False)
    ]
    by_pair = defaultdict(dict)
    for t in included:
        by_pair[t["pairId"]][t["mode"]] = t
    pairs = [p for p in by_pair.values() if "local" in p and "remote" in p]
    max_err = max((v["comparison"]["maxAbsoluteError"] for v in exp["verifications"] if v.get("comparison")), default=None)
    audit = dict(
        experimentId=exp["metadata"]["experimentId"], caseId=row["caseId"], network=row["networkProfile"],
        seed=row["seed"], status=exp["status"], eligibility=exp["assessment"]["status"],
        measuredCalls=len(measured), successfulCalls=sum(t["status"] == "success" for t in measured),
        includedCalls=len(included), comparedPairs=sum(v["status"] == "compared" for v in exp["verifications"]),
        maxAbsoluteError=max_err, coreBuildIds=f'{exp["metadata"]["coreBuildIds"]["local"]}|{exp["metadata"]["coreBuildIds"]["remote"]}',
        workload=exp["trials"][0]["identity"]["workload"] if exp["trials"] else None,
    )
    return included, pairs, audit


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("out")
    ap.add_argument("--startup")
    ap.add_argument("--offline")
    ap.add_argument("--lang", choices=["en", "uk"], default="en", help="figure label language")
    args = ap.parse_args()
    session, out = Path(args.session), Path(args.out)
    (out / "figures").mkdir(parents=True, exist_ok=True)
    (out / "tables").mkdir(parents=True, exist_ok=True)

    summary, ratios, audits, samples = [], [], [], {}
    for row, exp in load_session(session):
        included, pairs, audit = analyze_series(row, exp)
        audits.append(audit)
        key = (row["caseId"], int(row["width"]), int(row["iterations"]), int(row["seed"]), row["networkProfile"])
        for mode in ("local", "remote"):
            trials = [t for t in included if t["mode"] == mode]
            metrics = {
                "computeMs": [t["computeMs"] for t in trials],
                "requestMs": [t["requestMs"] for t in trials],
                "overheadMs": [t["requestMs"] - t["computeMs"] for t in trials],
            }
            samples[key + (mode,)] = metrics
            for metric, values in metrics.items():
                summary.append(dict(zip(["caseId", "size", "iterations", "seed", "network"], key), mode=mode, metric=metric, **quart(values)))
        r_req = [p["remote"]["requestMs"] / p["local"]["requestMs"] for p in pairs]
        r_cmp = [p["local"]["computeMs"] / p["remote"]["computeMs"] for p in pairs]
        for name, values in (("remoteToLocalRequest", r_req), ("localToRemoteCompute", r_cmp)):
            ratios.append(dict(zip(["caseId", "size", "iterations", "seed", "network"], key), ratio=name, **quart(values)))

    def write_csv(name, rows):
        with open(out / "tables" / name, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            w.writeheader()
            for r in rows:
                w.writerow({k: (round(v, 4) if isinstance(v, float) else v) for k, v in r.items()})

    write_csv("summary.csv", summary)
    write_csv("paired-ratios.csv", ratios)
    write_csv("audit.csv", audits)

    def stat(case, seed, net, mode, metric):
        return next(s for s in summary if (s["caseId"], s["seed"], s["network"], s["mode"], s["metric"]) == (case, seed, net, mode, metric))

    def ratio(case, seed, net, name):
        return next(s for s in ratios if (s["caseId"], s["seed"], s["network"], s["ratio"]) == (case, seed, net, name))

    seeds = sorted({s["seed"] for s in summary}, reverse=True)
    sizes = {s["caseId"]: (s["size"], s["iterations"]) for s in summary}
    fmt = lambda v: f"{v:,.0f}" if v >= 100 else f"{v:,.1f}"
    md = ["# Campaign tables (derived; original exports are authoritative)", ""]
    md.append(f"Session `{session.name}`. Medians with [Q1–Q3] in ms; n = included measured calls per cell. "
              "Quartiles: sorted index (n−1)·p, linear interpolation.\n")
    md.append("## Audit\n")
    md.append(f"{len(audits)} series; {sum(a['eligibility'] == 'eligible' for a in audits)} eligible; "
              f"{sum(a['includedCalls'] for a in audits)} of {sum(a['measuredCalls'] for a in audits)} measured calls included; "
              f"max absolute numeric error across all compared pairs: {max(a['maxAbsoluteError'] for a in audits)}; "
              f"build IDs: {', '.join(sorted({a['coreBuildIds'] for a in audits}))}.\n")
    for seed in seeds:
        for net in ("N0", "N1"):
            md += [f"## Seed {seed}, network {net}\n",
                   "| Case | Size | Iter. | Local compute | Local request | Remote compute | Remote request | Remote/Local request (paired median) | n |",
                   "|---|---|---:|---:|---:|---:|---:|---:|---:|"]
            for case in ["S64", "S128", "S256", "S512", "I0", "I64"]:
                cells = []
                for mode in ("local", "remote"):
                    for metric in ("computeMs", "requestMs"):
                        s = stat(case, seed, net, mode, metric)
                        cells.append(f"{fmt(s['median'])} [{fmt(s['q1'])}–{fmt(s['q3'])}]")
                rr = ratio(case, seed, net, "remoteToLocalRequest")
                n = stat(case, seed, net, "local", "requestMs")["n"]
                size, it = sizes[case]
                md.append(f"| {case} | {size}² | {it} | " + " | ".join(cells) + f" | {rr['median']:.2f} [{rr['q1']:.2f}–{rr['q3']:.2f}] | {n} |")
            md.append("")
    md.append("Paired ratio > 1 means Local reached usable data sooner in that pair. "
              "Median of per-pair ratios, not ratio of medians.\n")

    # ---------- figures ----------
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams.update({
        "figure.facecolor": SURFACE, "axes.facecolor": SURFACE, "savefig.facecolor": SURFACE,
        "axes.edgecolor": MUTED, "axes.labelcolor": INK, "text.color": INK,
        "xtick.color": MUTED, "ytick.color": MUTED, "font.size": 10,
        "axes.spines.top": False, "axes.spines.right": False, "axes.grid": True,
        "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
        "legend.frameon": False,
    })
    seed = 42
    T = LABELS[args.lang]
    dec = (lambda v, d: f"{v:.{d}f}".replace(".", ",")) if args.lang == "uk" else (lambda v, d: f"{v:.{d}f}")

    def save(fig, name):
        fig.tight_layout()
        for ext in ("png", "svg"):
            fig.savefig(out / "figures" / f"{name}.{ext}", dpi=200)
        plt.close(fig)

    def series(cases, net, mode, metric, xkey):
        xs, med, lo, hi = [], [], [], []
        for c in cases:
            s = stat(c, seed, net, mode, metric)
            xs.append(sizes[c][0] ** 2 if xkey == "cells" else sizes[c][1])
            med.append(s["median"]), lo.append(s["median"] - s["q1"]), hi.append(s["q3"] - s["median"])
        return np.array(xs), np.array(med) / 1000, np.array([lo, hi]) / 1000

    def line(ax, x, y, err, color, label, dashed=False):
        ax.errorbar(x, y, yerr=err, color=color, lw=2, ls="--" if dashed else "-", marker="o", ms=6,
                    mec=SURFACE, mew=1.5, capsize=3, elinewidth=1, label=label)
        ax.annotate(label, (x[-1], y[-1]), xytext=(8, 0), textcoords="offset points", va="center", color=INK, fontsize=9)

    size_ticks = ([64 ** 2, 128 ** 2, 256 ** 2, 512 ** 2], ["64²", "128²", "256²", "512²"])

    # F2: Core computation vs map size.
    fig, ax = plt.subplots(figsize=(7, 4.2))
    for mode, color, label in (("local", LOCAL, T["localWasm"]), ("remote", REMOTE, T["remoteServer"])):
        line(ax, *series(SIZE_CASES, "N0", mode, "computeMs", "cells"), color, label)
    ax.set(xscale="log", yscale="log", xlabel=T["sizeAxis"], ylabel=T["computeAxis"], title=T["f2"])
    ax.set_xticks(*size_ticks); ax.legend(loc="upper left"); ax.set_xlim(right=512 ** 2 * 2.2)
    save(fig, "f2-compute-vs-size")

    # F3: Request time vs size; Local plus Remote under N0 and N1.
    fig, ax = plt.subplots(figsize=(7, 4.2))
    line(ax, *series(SIZE_CASES, "N0", "local", "requestMs", "cells"), LOCAL, T["local"])
    line(ax, *series(SIZE_CASES, "N0", "remote", "requestMs", "cells"), REMOTE, T["remote"] + " · N0")
    line(ax, *series(SIZE_CASES, "N1", "remote", "requestMs", "cells"), REMOTE, T["remote"] + " · N1", dashed=True)
    ax.set(xscale="log", yscale="log", xlabel=T["sizeAxis"], ylabel=T["requestAxisLog"], title=T["f3"])
    ax.set_xticks(*size_ticks); ax.legend(loc="upper left"); ax.set_xlim(right=512 ** 2 * 2.6)
    save(fig, "f3-request-vs-size")

    # F4: Iteration axis at 128².
    fig, ax = plt.subplots(figsize=(7, 4.2))
    line(ax, *series(ITER_CASES, "N0", "local", "requestMs", "iter"), LOCAL, T["local"])
    line(ax, *series(ITER_CASES, "N0", "remote", "requestMs", "iter"), REMOTE, T["remote"] + " · N0")
    line(ax, *series(ITER_CASES, "N1", "remote", "requestMs", "iter"), REMOTE, T["remote"] + " · N1", dashed=True)
    ax.set(xlabel=T["iterAxis"], ylabel=T["requestAxis"], title=T["f4"])
    ax.set_xticks([0, 32, 64]); ax.set_ylim(0, 1.6); ax.set_xlim(-4, 80); ax.legend(loc="center right", bbox_to_anchor=(1, 0.45))
    save(fig, "f4-request-vs-iterations")

    # F5: share of Core computation in one real call: the trial with the median requestMs
    # (independently computed medians are never stacked as if they decomposed one request).
    def median_trial(case, net, mode):
        m = samples[(case, sizes[case][0], sizes[case][1], seed, net, mode)]
        order = np.argsort(m["requestMs"])
        i = order[(len(order) - 1) // 2]
        return m["computeMs"][i], m["requestMs"][i]

    rows5 = []
    for case in SIZE_CASES:
        for label, net, mode, color in ((T["local"], "N0", "local", LOCAL), (T["remote"] + " · N0", "N0", "remote", REMOTE),
                                        (T["remote"] + " · N1", "N1", "remote", REMOTE)):
            c, r = median_trial(case, net, mode)
            rows5.append((f"{sizes[case][0]}²  {label}", c / r * 100, color, r))
    fig, ax = plt.subplots(figsize=(7.6, 5.2))
    y = np.arange(len(rows5))[::-1] + np.repeat(np.arange(len(SIZE_CASES))[::-1] * 0.6, 3)
    for yi, (label, share, color, total) in zip(y, rows5):
        ax.barh(yi, share, color=color, height=0.8, edgecolor=SURFACE, linewidth=2)
        ax.barh(yi, 100 - share, left=share, color=color, alpha=0.25, hatch="//", height=0.8, edgecolor=SURFACE, linewidth=2)
        ax.text(101.5, yi, T["shareOf"].format(share=f"{share:.0f}", total=dec(total / 1000, 2)), va="center", fontsize=8.5, color=INK)
    ax.set_yticks(y, [r[0] for r in rows5], fontsize=8.5)
    ax.set_xlim(0, 125); ax.set_xticks([0, 25, 50, 75, 100])
    ax.set(xlabel=T["shareAxis"], title=T["f5"])
    ax.grid(axis="y", visible=False)
    save(fig, "f5-compute-share")

    # F6: paired ratio vs size per network.
    fig, ax = plt.subplots(figsize=(7, 4.2))
    for net, dashed in (("N0", False), ("N1", True)):
        xs, med, lo, hi = [], [], [], []
        for c in SIZE_CASES:
            r = ratio(c, seed, net, "remoteToLocalRequest")
            xs.append(sizes[c][0] ** 2); med.append(r["median"]); lo.append(r["median"] - r["q1"]); hi.append(r["q3"] - r["median"])
        line(ax, np.array(xs), np.array(med), np.array([lo, hi]), INK if not dashed else MUTED, f"{net}", dashed)
    ax.axhline(1, color=MUTED, lw=1)
    ax.text(64 ** 2, 1.06, T["above"], color=MUTED, fontsize=9)
    ax.text(64 ** 2, 0.85, T["below"], color=MUTED, fontsize=9, va="top")
    ax.set(xscale="log", yscale="log", xlabel=T["sizeAxis"], ylabel=T["ratioAxis"], title=T["f6"])
    ax.set_xticks(*size_ticks); ax.set_xlim(right=512 ** 2 * 1.8); ax.legend(loc="center left", bbox_to_anchor=(0, 0.42))
    save(fig, "f6-paired-ratio")

    # ---------- startup / offline ----------
    if args.startup:
        st = json.loads(Path(args.startup).read_text())
        rows = []
        def add(scn, label, values):
            q = quart(values)
            rows.append(dict(scenario=scn, metric=label, n=q["n"], median=q["median"], min=q["min"], max=q["max"]))
        for scn in ("C1", "C2"):
            reps = st["scenarios"][scn]
            add(scn, "goto→offline-ready ms (external)", [r["gotoToReadyMs"] for r in reps])
            add(scn, "initMs (worker+runtime)", [r["runtime"]["initMs"] for r in reps])
            add(scn, "first Local computeMs", [r["firstLocal"]["computeMs"] for r in reps])
            add(scn, "first Local requestMs", [r["firstLocal"]["requestMs"] for r in reps])
            add(scn, "second Local requestMs", [r["secondLocal"]["requestMs"] for r in reps])
            add(scn, "network body bytes", [r["transfer"]["bodyBytes"] for r in reps])
            add(scn, "network requests", [r["transfer"]["requests"] for r in reps])
        reps = st["scenarios"]["C3"]
        add("C3", "API process start→ready ms", [r["processStartToReadyMs"] for r in reps])
        add("C3", "first Remote computeMs", [r["firstRemote"]["computeMs"] for r in reps])
        add("C3", "first Remote requestMs", [r["firstRemote"]["requestMs"] for r in reps])
        add("C3", "second Remote computeMs", [r["secondRemote"]["computeMs"] for r in reps])
        add("C3", "second Remote requestMs", [r["secondRemote"]["requestMs"] for r in reps])
        write_csv("startup.csv", rows)
        md += ["## Startup scenarios (separate from the warm campaign)\n",
               f"Fixed request {st['request']}; loopback, no throttling; browser {st.get('browser')}.\n",
               "| Scenario | Metric | n | Median | Min | Max |", "|---|---|---:|---:|---:|---:|"]
        for r in rows:
            md.append(f"| {r['scenario']} | {r['metric']} | {r['n']} | {r['median']:,.1f} | {r['min']:,.1f} | {r['max']:,.1f} |")
        md.append("")
    if args.offline:
        off = json.loads(Path(args.offline).read_text())
        md += ["## Offline availability\n", "| Step | Outcome | Evidence |", "|---|---|---|"]
        for s in off["steps"]:
            d = s.get("detail") or {}
            ev = d.get("alert") or (f"seed {d['seed']}, compute {d['computeMs']} ms" if "seed" in d else "")
            if "local" in d and isinstance(d["local"], dict):
                ev = f"seed {d['local']['seed']}, initCount {d['runtime']['initCount']}"
            if "entries" in d:
                ev = f"{d['entries']} cached entries, {d['wasmEntries']} WASM, {len(d['apiEntries'])} API"
            md.append(f"| {s['step']} | {'pass' if s['pass'] else 'FAIL: ' + s.get('error', '')} | {ev} |")
        md.append("")

    (out / "tables" / "report-tables.md").write_text("\n".join(md))
    print("Wrote", out)


if __name__ == "__main__":
    main()
