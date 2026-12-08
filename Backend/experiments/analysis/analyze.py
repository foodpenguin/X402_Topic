#!/usr/bin/env python3
"""評估實驗的統計與圖表（Backend/experiments/README.md 的每個表與圖都由這支腳本從原始資料重新產生）。

    python experiments/analysis/analyze.py

讀取 experiments/data/*.csv，輸出：
    experiments/data/summary.json     各組的中位數、p95、p99、bootstrap 95% 信賴區間、檢定結果
    experiments/data/summary.md       報告引用的表格（Markdown）
    experiments/figures/*.png         圖

統計方法：
    - 集中趨勢與離散：中位數、p95、p99（延遲分佈右偏，不用平均數）。
    - 信賴區間：對中位數做 10,000 次 bootstrap 重抽樣的百分位區間（95%）。
    - 組間比較：Mann-Whitney U 檢定（雙尾；不假設常態）。
缺少某個實驗的資料檔時略過該部分，其餘照常產生。
"""

import json
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy import stats

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "data")
FIG = os.path.join(HERE, "..", "figures")
os.makedirs(FIG, exist_ok=True)
RNG = np.random.default_rng(20261005)
summary = {}
md = []


def load(name):
    path = os.path.join(DATA, name)
    return pd.read_csv(path) if os.path.exists(path) else None


def boot_ci(x, stat=np.median, n=10000):
    x = np.asarray(x, dtype=float)
    if len(x) < 2:
        return (float("nan"), float("nan"))
    idx = RNG.integers(0, len(x), size=(n, len(x)))
    vals = stat(x[idx], axis=1)
    return (float(np.percentile(vals, 2.5)), float(np.percentile(vals, 97.5)))


def describe(x):
    x = np.asarray(x, dtype=float)
    lo, hi = boot_ci(x)
    return {
        "n": int(len(x)),
        "median": float(np.median(x)),
        "p95": float(np.percentile(x, 95)),
        "p99": float(np.percentile(x, 99)),
        "min": float(np.min(x)),
        "max": float(np.max(x)),
        "median_ci95": [lo, hi],
    }


def fmt(v, digits=1):
    return "—" if v is None or (isinstance(v, float) and np.isnan(v)) else f"{v:,.{digits}f}"


def mwu(a, b):
    r = stats.mannwhitneyu(a, b, alternative="two-sided")
    return {"U": float(r.statistic), "p": float(r.pvalue)}


# ── EXP-1：延遲 ─────────────────────────────────────────────────────────────
df = load("exp1-latency.csv")
if df is not None:
    out = {}
    md.append("### EXP-1 每次呼叫的端對端延遲（毫秒）\n")
    md.append("| 模式 | 網路延遲（單向） | 出塊時間 | n | 中位數 | 95% CI | p95 | p99 |")
    md.append("|---|---|---|---|---|---|---|---|")
    df["block_time_s"] = df["block_time_s"].fillna(0)
    for (mode, delay, bt), g in df.groupby(["mode", "delay_ms", "block_time_s"], sort=True):
        d = describe(g["latency_ms"])
        out[f"{mode}|{int(delay)}|{int(bt)}"] = d
        md.append(
            f"| {mode} | {int(delay)} ms | {'—' if bt == 0 else str(int(bt)) + ' s'} | {d['n']} | {fmt(d['median'])} | "
            f"{fmt(d['median_ci95'][0])}–{fmt(d['median_ci95'][1])} | {fmt(d['p95'])} | {fmt(d['p99'])} |"
        )
    tests = {}
    md.append("\nMann-Whitney U（雙尾）：\n")
    md.append("| 比較 | 網路延遲 | U | p |")
    md.append("|---|---|---|---|")
    for delay in sorted(df["delay_ms"].unique()):
        sub = df[df["delay_ms"] == delay]
        c = sub[sub["mode"] == "C"]["latency_ms"]
        for other in ["B", "C-first", "A"]:
            o = sub[sub["mode"] == other]
            if other == "A":
                o = o[o["block_time_s"] == o["block_time_s"].min()] if len(o) else o
            if len(c) and len(o):
                t = mwu(c, o["latency_ms"])
                tests[f"C vs {other}|{int(delay)}"] = t
                md.append(f"| C 與 {other} | {int(delay)} ms | {fmt(t['U'], 0)} | {t['p']:.2e} |")
    summary["exp1"] = {"groups": out, "tests": tests}

    # 圖：各模式的延遲（對數刻度）
    fig, ax = plt.subplots(figsize=(8, 4.5))
    labels, series = [], []
    for delay in sorted(df["delay_ms"].unique()):
        for mode in ["C", "B", "C-first", "A"]:
            g = df[(df["delay_ms"] == delay) & (df["mode"] == mode)]
            if mode == "A" and len(g):
                g = g[g["block_time_s"] == g["block_time_s"].min()]
            if len(g):
                labels.append(f"{mode}\n{int(delay)} ms")
                series.append(g["latency_ms"].values)
    ax.boxplot(series, tick_labels=labels, showfliers=False)
    ax.set_yscale("log")
    ax.set_ylabel("latency per call (ms, log scale)")
    ax.set_title("EXP-1: end-to-end latency per API call")
    ax.grid(axis="y", alpha=0.3)
    fig.tight_layout()
    fig.savefig(os.path.join(FIG, "exp1-latency.png"), dpi=150)
    plt.close(fig)

# ── EXP-1（測試網）───────────────────────────────────────────────────────────
df = load("exp1-testnet.csv")
if df is not None:
    out = {}
    md.append("\n### EXP-1（Base Sepolia）每次呼叫的端對端延遲（毫秒）\n")
    md.append("| 模式 | n | 中位數 | 95% CI | p95 | 最大 |")
    md.append("|---|---|---|---|---|---|")
    for mode, g in df.groupby("mode"):
        d = describe(g["latency_ms"])
        out[mode] = d
        md.append(f"| {mode} | {d['n']} | {fmt(d['median'])} | {fmt(d['median_ci95'][0])}–{fmt(d['median_ci95'][1])} | {fmt(d['p95'])} | {fmt(d['max'])} |")
    if {"A", "C"} <= set(out):
        t = mwu(df[df["mode"] == "A"]["latency_ms"], df[df["mode"] == "C"]["latency_ms"])
        out["A vs C"] = t
        md.append(f"\nA 與 C 的 Mann-Whitney U：U = {fmt(t['U'], 0)}，p = {t['p']:.2e}")
    summary["exp1_testnet"] = out

# ── EXP-2：跨鏈入金的等待時間 ───────────────────────────────────────────────
df = load("exp2-crosschain.csv")
if df is not None:
    out = {}
    md.append("\n### EXP-2 跨鏈入金：來源鏈燒毀上鏈到可用的時間（秒）\n")
    md.append("| 路徑 | n | 到 Vault 入帳：中位數 | 95% CI | 最小 | 最大 | 到帳本可用：中位數 |")
    md.append("|---|---|---|---|---|---|---|")
    order = [m for m in ["solver-1conf", "solver-2conf", "cctp-fast", "cctp-standard"] if m in set(df["mode"])]
    for mode in order:
        g = df[(df["mode"] == mode) & df["vault_credit_s"].notna()]
        if not len(g):
            continue
        d = describe(g["vault_credit_s"])
        led = g["ledger_s"].dropna()
        d["ledger_median"] = float(np.median(led)) if len(led) else None
        out[mode] = d
        md.append(
            f"| {mode} | {d['n']} | {fmt(d['median'])} | {fmt(d['median_ci95'][0])}–{fmt(d['median_ci95'][1])} | {fmt(d['min'])} | {fmt(d['max'])} | "
            f"{fmt(d['ledger_median']) if d['ledger_median'] is not None else '—'} |"
        )
    tests = {}
    for a, b in [("solver-2conf", "cctp-standard"), ("solver-2conf", "cctp-fast"), ("solver-1conf", "solver-2conf")]:
        ga = df[(df["mode"] == a)]["vault_credit_s"].dropna()
        gb = df[(df["mode"] == b)]["vault_credit_s"].dropna()
        if len(ga) and len(gb):
            tests[f"{a} vs {b}"] = mwu(ga, gb)
    if tests:
        md.append("\n| 比較 | U | p |")
        md.append("|---|---|---|")
        for k, t in tests.items():
            md.append(f"| {k} | {fmt(t['U'], 0)} | {t['p']:.2e} |")
    summary["exp2"] = {"groups": out, "tests": tests}

    fig, ax = plt.subplots(figsize=(7, 4))
    series = [df[df["mode"] == m]["vault_credit_s"].dropna().values for m in order]
    ax.boxplot(series, tick_labels=order, showfliers=True)
    ax.set_yscale("log")
    ax.axhline(10, color="tab:red", linestyle="--", linewidth=1, label="proposal target: 10 s")
    ax.set_ylabel("burn included → Vault credited (s, log scale)")
    ax.set_title("EXP-2: cross-chain time to liquidity (Sepolia → Base Sepolia)")
    ax.legend()
    ax.grid(axis="y", alpha=0.3)
    fig.tight_layout()
    fig.savefig(os.path.join(FIG, "exp2-crosschain.png"), dpi=150)
    plt.close(fig)

# EXP-2 的其他來源鏈（exp2-crosschain.js --source；檔名加上 chainId）：只列表，不畫圖
for chain_id, label in [(421614, "Arbitrum Sepolia")]:
    df = load(f"exp2-crosschain-{chain_id}.csv")
    if df is None:
        continue
    out = {}
    md.append(f"\n### EXP-2 跨鏈入金（來源鏈 {label}）：來源鏈燒毀上鏈到可用的時間（秒）\n")
    md.append("| 路徑 | n | 到 Vault 入帳：中位數 | 95% CI | 最小 | 最大 | 到帳本可用：中位數 |")
    md.append("|---|---|---|---|---|---|---|")
    for mode in [m for m in ["solver-1conf", "solver-2conf", "cctp-fast", "cctp-standard"] if m in set(df["mode"])]:
        g = df[(df["mode"] == mode) & df["vault_credit_s"].notna()]
        if not len(g):
            continue
        d = describe(g["vault_credit_s"])
        led = g["ledger_s"].dropna()
        d["ledger_median"] = float(np.median(led)) if len(led) else None
        out[mode] = d
        md.append(
            f"| {mode} | {d['n']} | {fmt(d['median'])} | {fmt(d['median_ci95'][0])}–{fmt(d['median_ci95'][1])} | {fmt(d['min'])} | {fmt(d['max'])} | "
            f"{fmt(d['ledger_median']) if d['ledger_median'] is not None else '—'} |"
        )
    summary[f"exp2_{chain_id}"] = {"groups": out}

# ── EXP-3：gas 與費用 ───────────────────────────────────────────────────────
df = load("exp3-gas-batch.csv")
if df is not None:
    md.append("\n### EXP-3 批次結算的 gas（每張憑證）\n")
    md.append("| 批次大小 | 同一對帳戶：每筆 gas | 各不相同的帳戶：每筆 gas | 每筆 calldata（位元組） |")
    md.append("|---|---|---|---|")
    piv = df.pivot(index="n", columns="scenario", values="gas_per_item")
    cd = df[df["scenario"] == "same"].set_index("n")["calldata_bytes_per_item"]
    for n in piv.index:
        md.append(f"| {n} | {fmt(piv.loc[n].get('same'), 0)} | {fmt(piv.loc[n].get('distinct'), 0)} | {fmt(cd.loc[n], 0)} |")
    summary["exp3_batch"] = {str(n): {c: float(piv.loc[n][c]) for c in piv.columns} for n in piv.index}

    base = load("exp3-baselines.csv")
    if base is not None and len(base):
        md.append("\n基準（測試網實際交易的收據）：\n")
        md.append("| 操作 | 鏈 | gas | L2 執行費（wei） | L1 資料費（wei） | 合計（wei） |")
        md.append("|---|---|---|---|---|---|")
        for _, r in base.iterrows():
            md.append(f"| {r['label']} | {r['chain']} | {fmt(r['gas_used'], 0)} | {fmt(r['l2_fee_wei'], 0)} | {fmt(r['l1_fee_wei'], 0)} | {fmt(r['total_fee_wei'], 0)} |")
        summary["exp3_baselines"] = base.to_dict(orient="records")

        # 每次 API 呼叫的邊際成本：一張憑證涵蓋 k 次呼叫、批次大小 B
        transfer = base[base["label"].str.contains("ERC-20 transfer")]
        if len(transfer):
            transfer_gas = float(transfer["gas_used"].iloc[0])
            ks = np.array([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000])
            fig, ax = plt.subplots(figsize=(7.5, 4.5))
            rows = []
            for scenario, style in [("same", "-"), ("distinct", "--")]:
                for B in [1, 10, 100]:
                    r = df[(df["scenario"] == scenario) & (df["n"] == B)]
                    if not len(r):
                        continue
                    per_credential = float(r["gas_per_item"].iloc[0])
                    saving = 1 - (per_credential / ks) / transfer_gas
                    ax.plot(ks, saving * 100, style, marker="o", markersize=3, label=f"{scenario}, batch {B}")
                    need90 = per_credential / (0.1 * transfer_gas)
                    breakeven = per_credential / transfer_gas
                    rows.append((scenario, B, per_credential, breakeven, need90))
            ax.axhline(90, color="tab:red", linestyle=":", linewidth=1, label="proposal target: 90%")
            ax.axhline(0, color="black", linewidth=0.5)
            ax.set_xscale("log")
            ax.set_ylim(-150, 100)
            ax.set_xlabel("API calls covered by one credential (k)")
            ax.set_ylabel("gas saved per call vs one on-chain transfer per call (%)")
            ax.set_title("EXP-3: gas saving depends on calls per credential")
            ax.legend(fontsize=7)
            ax.grid(alpha=0.3)
            fig.tight_layout()
            fig.savefig(os.path.join(FIG, "exp3-saving.png"), dpi=150)
            plt.close(fig)
            md.append(f"\n以每次呼叫付一筆 USDC 轉帳（實測 {fmt(transfer_gas, 0)} gas）為基準，節省率 = 1 − (每張憑證的結算 gas ÷ k) ÷ 基準：\n")
            md.append("| 情境 | 批次大小 | 每張憑證的 gas | 損益平衡的 k | 節省 90% 所需的 k |")
            md.append("|---|---|---|---|---|")
            for scenario, B, g, be, n90 in rows:
                md.append(f"| {scenario} | {B} | {fmt(g, 0)} | {fmt(be, 2)} | {fmt(n90, 1)} |")
            summary["exp3_model"] = [
                {"scenario": s_, "batch": B, "gas_per_credential": g, "breakeven_calls": be, "calls_for_90pct": n90} for s_, B, g, be, n90 in rows
            ]

        # 同一個模型改用測試網實際的結算收據（items 欄：該筆結算涵蓋的憑證數），對兩種逐筆支付的基準
        settle = base[base["items"].notna()].copy() if "items" in base.columns else base.iloc[0:0]
        eip3009 = base[base["label"].str.contains("transferWithAuthorization")]
        if len(settle) and len(transfer):
            baselines = [("ERC-20 transfer", float(transfer["gas_used"].iloc[0]))]
            if len(eip3009):
                baselines.append(("EIP-3009 transferWithAuthorization", float(eip3009["gas_used"].median())))
            md.append("\n以測試網實際的結算收據計算（每張憑證的 gas = 結算交易的 gas ÷ 涵蓋的憑證數）：\n")
            md.append("| 結算交易 | 憑證數 | 每張憑證的 gas | " + " | ".join(f"對 {n}（{fmt(g, 0)}）：損益平衡 k／節省 90% 的 k" for n, g in baselines) + " |")
            md.append("|---|---|---|" + "---|" * len(baselines))
            model_rx = []
            for _, r in settle.sort_values("items").iterrows():
                items = int(r["items"])
                per = float(r["gas_used"]) / items
                cells = [f"{fmt(per / g, 2)}／{fmt(per / (0.1 * g), 1)}" for _, g in baselines]
                md.append(f"| {r['tx'][:10]}… | {items} | {fmt(per, 0)} | " + " | ".join(cells) + " |")
                model_rx.append({"tx": r["tx"], "items": items, "gas_per_credential": per, **{f"calls_for_90pct_vs_{n}": per / (0.1 * g) for n, g in baselines}})
            summary["exp3_model_receipts"] = model_rx

# ── EXP-4：吞吐量 ───────────────────────────────────────────────────────────
df = load("exp4-throughput.csv")
if df is not None:
    md.append("\n### EXP-4 吞吐量（每秒完成的次數；單一 Node.js 行程）\n")
    md.append("| 項目 | 並行數 | 每秒 | p50（ms） | p95（ms） | 錯誤 |")
    md.append("|---|---|---|---|---|---|")
    for _, r in df.iterrows():
        md.append(f"| {r['test']} | {r['concurrency']} | {fmt(r['rate_per_s'])} | {fmt(r['p50_ms'], 2)} | {fmt(r['p95_ms'], 2)} | {int(r['errors'])} |")
    best = df.groupby("test")["rate_per_s"].max().to_dict()
    summary["exp4"] = {"best_rate_per_s": best}
    if "gateway-issue" in best and "gateway-verify" in best:
        md.append("\nGateway 能支撐的 API 呼叫量（依上表的最高速率推算）：\n")
        md.append("| 每張憑證涵蓋的呼叫數 k | 直連：Gateway 每秒可支撐的呼叫數 | 每次線上驗證：Gateway 每秒可支撐的呼叫數 | 倍數 |")
        md.append("|---|---|---|---|")
        cap = []
        for k in [1, 10, 100, 1000]:
            direct = best["gateway-issue"] * k
            central = best["gateway-verify"]
            cap.append({"k": k, "direct": direct, "central": central, "ratio": direct / central})
            md.append(f"| {k} | {fmt(direct, 0)} | {fmt(central, 0)} | {fmt(direct / central, 1)} |")
        summary["exp4"]["gateway_capacity"] = cap

    fig, ax = plt.subplots(figsize=(7, 4))
    for test, g in df[df["test"] != "verify-cpu"].groupby("test"):
        ax.plot(g["concurrency"], g["rate_per_s"], marker="o", label=test)
    ax.set_xscale("log", base=2)
    ax.set_xlabel("concurrency")
    ax.set_ylabel("completed per second")
    ax.set_title("EXP-4: throughput (single process, shared core)")
    ax.legend()
    ax.grid(alpha=0.3)
    fig.tight_layout()
    fig.savefig(os.path.join(FIG, "exp4-throughput.png"), dpi=150)
    plt.close(fig)

with open(os.path.join(DATA, "summary.json"), "w", encoding="utf-8") as f:
    json.dump(summary, f, ensure_ascii=False, indent=2)
with open(os.path.join(DATA, "summary.md"), "w", encoding="utf-8") as f:
    f.write("\n".join(md) + "\n")
print(f"wrote summary.json, summary.md and figures ({', '.join(sorted(summary.keys())) or 'no data'})")
