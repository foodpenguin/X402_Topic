#!/usr/bin/env python3
"""獨立重算 Backend/docs/Evaluation_Report.md 的關鍵數字（只用標準函式庫，不引用 analyze.py）。

用法（repo 根目錄）：python3 -I review/2026-11-x402/checks/recompute_eval.py Backend
百分位採線性內插（等同 numpy.percentile 預設），與 analyze.py 相同定義。
Mann-Whitney U 以「較小的 U」（scipy 雙尾回傳 U1；此處兩者都印）並以精確分佈（無平手時）計算雙尾 p。
"""
import csv, json, sys, os, math, statistics as st
from functools import lru_cache

root = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "Backend")
D = os.path.join(root, "experiments", "data")

def pct(xs, q):
    xs = sorted(xs); n = len(xs)
    if n == 1: return xs[0]
    h = (n - 1) * q / 100.0; lo = math.floor(h); hi = min(lo + 1, n - 1)
    return xs[lo] + (h - lo) * (xs[hi] - xs[lo])

def rows(name):
    with open(os.path.join(D, name), newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))

def mwu(a, b):
    n1, n2 = len(a), len(b)
    allv = sorted([(v, 0) for v in a] + [(v, 1) for v in b])
    # 平均秩
    ranks = {}; i = 0; vals = [v for v, _ in allv]; ties = False
    while i < len(vals):
        j = i
        while j + 1 < len(vals) and vals[j + 1] == vals[i]: j += 1
        if j > i: ties = True
        for k in range(i, j + 1): ranks.setdefault(vals[i], (i + j) / 2 + 1)
        i = j + 1
    r1 = sum(ranks[v] for v in a)
    u1 = r1 - n1 * (n1 + 1) / 2; u2 = n1 * n2 - u1
    # 精確分佈（忽略平手）
    @lru_cache(None)
    def cnt(m, n, u):
        if u < 0: return 0
        if m == 0 or n == 0: return 1 if u == 0 else 0
        return cnt(m - 1, n, u - n) + cnt(m, n - 1, u)
    total = math.comb(n1 + n2, n1); umin = min(u1, u2)
    p = 2 * sum(cnt(n1, n2, k) for k in range(int(math.floor(umin)) + 1)) / total
    # 常態近似（有平手時參考）
    mu = n1 * n2 / 2; sd = math.sqrt(n1 * n2 * (n1 + n2 + 1) / 12)
    z = (abs(u1 - mu) - 0.5) / sd; pn = math.erfc(z / math.sqrt(2))
    return u1, u2, min(p, 1.0), pn, ties

out = []
def say(k, v, rep):
    out.append((k, v, rep)); print(f"{k}: 重算={v}　報告={rep}")

# ── EXP-1 本機 ──
r = rows("exp1-latency.csv")
def grp(mode, delay, bt=None):
    return [float(x["latency_ms"]) for x in r if x["mode"] == mode and x["delay_ms"] == str(delay) and (bt is None or x["block_time_s"] == str(bt))]
for mode, rep in [("C", ["14.9（19.3）", "61.9（74.9）", "185.7（189.0）"]), ("B", ["21.7（27.1）", "138.8（141.0）", "387.5（391.5）"]),
                  ("C-first", ["152（174）", "419（449）", "1,029（1,073）"])]:
    for d, rr in zip([0, 20, 80], rep):
        xs = grp(mode, d); say(f"EXP1 本機 {mode} 單向{d}ms n={len(xs)} 中位數（p95）", f"{st.median(xs):.1f}（{pct(xs,95):.1f}）", rr)
for d, rr in zip([0, 20, 80], ["1,105（1,972）", "1,421（2,165）", "1,182（2,290）"]):
    xs = grp("A", d, 2); say(f"EXP1 本機 A 出塊2s 單向{d}ms n={len(xs)}", f"{st.median(xs):.0f}（{pct(xs,95):.0f}）", rr)
xs = grp("A", 0, 12); say(f"EXP1 本機 A 出塊12s n={len(xs)} 中位數／p95", f"{st.median(xs):.0f}／{pct(xs,95):.0f}", "6,039／11,932")
c80, b80 = grp("C", 80), grp("B", 80); say("EXP1 B/C 中位數倍數 @80ms", f"{st.median(b80)/st.median(c80):.2f}", "2.1")

# ── EXP-1 測試網 ──
t = rows("exp1-testnet.csv")
for mode, rep in [("A", "n=30 中位數 1,240 p95 1,690 最大 4,404"), ("C", "n=30 中位數 15.2 p95 21.0 最大 23.6"), ("C-first", "n=5 中位數 570 p95 615 最大 625")]:
    xs = [float(x["latency_ms"]) for x in t if x["mode"] == mode]
    say(f"EXP1 測試網 {mode}", f"n={len(xs)} 中位數 {st.median(xs):.1f} p95 {pct(xs,95):.1f} 最大 {max(xs):.1f}", rep)

# ── EXP-2 跨鏈 ──
c = rows("exp2-crosschain.csv")
g = {}
for x in c: g.setdefault(x["mode"], []).append(x)
rep2 = {"solver-1conf": "n=10 中位數 22 範圍 20～30 帳本 171", "solver-2conf": "n=10 中位數 33 範圍 30～48 帳本 189",
        "cctp-fast": "n=10 中位數 24 範圍 22～62 帳本 210", "cctp-standard": "n=10 中位數 989 範圍 868～1,122 帳本 1,115"}
V = {}
for m, xs in g.items():
    v = [float(x["vault_credit_s"]) for x in xs]; l = [float(x["ledger_s"]) for x in xs]; V[m] = v
    # 也以區塊時間戳獨立重算 vault_credit_s
    v2 = [int(x["credit_ts"]) - int(x["source_ts"]) for x in xs]
    say(f"EXP2 {m}", f"n={len(v)} 中位數 {st.median(v):g} 範圍 {min(v):g}～{max(v):g} 帳本 {st.median(l):g}（由時間戳重算中位數 {st.median(v2):g}；欄位與時間戳一致={v==[float(z) for z in v2]}）", rep2[m])
for a, b, rep in [("solver-2conf", "cctp-standard", "U=0 p=1.8e-4"), ("solver-1conf", "solver-2conf", "U=2 p=2.5e-4"), ("solver-2conf", "cctp-fast", "U=72 p=0.094")]:
    u1, u2, p, pn, ties = mwu(V[a], V[b])
    say(f"EXP2 MWU {a} vs {b}", f"U1={u1:g} U2={u2:g} 精確p={p:.2g} 常態近似p={pn:.2g} 有平手={ties}", rep)
say("EXP2 Circle 標準 / Solver(2確認) 中位數倍數", f"{st.median(V['cctp-standard'])/st.median(V['solver-2conf']):.1f}", "約 30 倍")

# ── EXP-3 gas ──
gb = rows("exp3-gas-batch.csv")
TRANSFER = None
for x in rows("exp3-baselines.csv"):
    if x["label"].startswith("ERC-20 transfer"): TRANSFER = int(x["gas_used"]); tfee = int(x["total_fee_wei"])
    if x["label"].startswith("t01-core: E4"): s3 = x
say("EXP3 USDC transfer gas", TRANSFER, "62,159")
for sc, n, rep in [("same", 1, "172,636 → 損益 2.8、90% 28"), ("same", 100, "86,984 → 1.4、14"), ("distinct", 10, "135,360 → 2.2、22"), ("distinct", 100, "135,430 → 2.2、22")]:
    x = next(z for z in gb if z["scenario"] == sc and int(z["n"]) == n)
    per = int(x["total_gas"]) / n
    ok = int(x["total_gas"]) == int(x["exec_gas"]) + int(x["calldata_gas"]) + 21000
    say(f"EXP3 {sc} 批次{n}", f"每張 {per:,.0f}（total=exec+calldata+21000 成立={ok}）→ 損益 {per/TRANSFER:.1f}、90% {per/(0.1*TRANSFER):.1f}", rep)
items = int(s3["items"]); perfee = int(s3["total_fee_wei"]) / items
say("EXP3 測試網 結算3張 每張費用與 k", f"每張 {perfee:.3g} wei、轉帳 {tfee:.3g} wei → 損益 {perfee/tfee:.2f}、90% {perfee/(0.1*tfee):.1f}；每張 gas {int(s3['gas_used'])/items:,.0f}", "7.98e11、3.79e11 → 2.1、21；每張 110,876")
# 批次本身的節省：批次 100 對 批次 1
for sc in ["same", "distinct"]:
    a = next(int(z["gas_per_item"]) for z in gb if z["scenario"] == sc and z["n"] == "1")
    b = next(int(z["gas_per_item"]) for z in gb if z["scenario"] == sc and z["n"] == "100")
    say(f"EXP3 批次節省 {sc}（批次1→100）", f"{(1-b/a)*100:.1f}%", "20%（distinct）～50%（same）")

# ── EXP-4 吞吐量 ──
tp = rows("exp4-throughput.csv")
issue = max(float(x["rate_per_s"]) for x in tp if x["test"] == "gateway-issue")
verify = max(float(x["rate_per_s"]) for x in tp if x["test"] == "gateway-verify")
for k, rep in [(1, "0.4"), (10, "4.3"), (100, "42.5"), (1000, "425")]:
    say(f"EXP4 k={k} 倍數", f"{issue*k/verify:.2f}（簽發 {issue}/s、驗證 {verify}/s）", rep)

# ── §8 長時間運轉 ──
S = os.path.join(root, "test", "testnet", "evidence", "soak")
mon = [json.loads(l) for l in open(os.path.join(S, "soak-monitor.jsonl"), encoding="utf-8")]
act = [json.loads(l) for l in open(os.path.join(S, "soak-actions.jsonl"), encoding="utf-8")]
recs = [m for m in mon if m.get("reconcile")]
bad = [m for m in recs if any(m["reconcile"].get(k) for k in ("chainMismatches", "chainUnknown", "redisMismatches"))]
say("SOAK 監測次數／healthy／三方對帳次數／有差異", f"{len(mon)}／{sum(m.get('health')=='healthy' for m in mon)}／{len(recs)}／{len(bad)}", "171／170／30／0")
calls = [a for a in act if a["action"] == "agent_calls"]
ins, first = [], []
for a in calls:
    cm = a.get("callMs", [])
    if a.get("newSession"): first.append(cm[0]); ins += cm[1:]
    else: ins += cm
say("SOAK 代理輪數／呼叫數／會話數", f"{len(calls)}／{sum(a['calls'] for a in calls)}／{len(first)}", "88／264／31")
say("SOAK 會話內中位數／p95（ms）", f"{st.median(ins):g}／{pct(ins,95):.1f}（n={len(ins)}）", "13／88")
say("SOAK 會話首次中位數（ms）", f"{st.median(first):g}", "779")
gd = [a for a in act if a["action"] == "gasless_deposit"]
say("SOAK Gasless n／確認中位數／帳本中位數／帳本最大（s）", f"{len(gd)}／{st.median([a['confirmMs'] for a in gd])/1000:.1f}／{st.median([a['ledgerMs'] for a in gd])/1000:.1f}／{max(a['ledgerMs'] for a in gd)/1000:.1f}", "15／20／120／200")
cc = [a for a in act if a["action"] == "crosschain_deposit"]
say("SOAK 跨鏈 n／入帳中位數（s）", f"{len(cc)}／{st.median([a['creditMs'] for a in cc])/1000:.1f}", "5／41")
segs = json.load(open(os.path.join(S, "summary.json"), encoding="utf-8"))["segments"]
from datetime import datetime
def ts(s): return datetime.fromisoformat(s.replace("Z", "+00:00"))
hrs = [(ts(s["to"]) - ts(s["from"])).total_seconds() / 3600 for s in segs]
say("SOAK 兩段時數（由 summary.json 的 from/to 重算）", f"{hrs[0]:.2f} + {hrs[1]:.2f} = {sum(hrs):.2f}", "5.78 + 8.47 = 14.25")
