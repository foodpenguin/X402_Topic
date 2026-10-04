#!/usr/bin/env node
// Storage layout 檢查（TASK-TST-03／TASK-SC-08）
//
// 比對 `forge inspect <Contract> storageLayout` 與 storage-layout/<Contract>.json 快照。
// 規則（UUPS 升級安全的必要條件，非充分條件）：
//   - 快照中每個既有變數的 slot、offset、type 不得改變（label 允許改名，例如改為 __deprecated_*）。
//   - 不得刪除既有變數。
//   - 只允許在最後附加新變數。
// 用法：
//   node scripts/check-storage-layout.js            檢查（有差異時 exit 1）
//   node scripts/check-storage-layout.js --update   以目前 layout 覆寫快照（需人工確認差異合理）
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SNAP_DIR = path.join(ROOT, "storage-layout");
const CONTRACTS = ["Vault", "Registry", "Dispute", "ExitManager", "Solver"];
const update = process.argv.includes("--update");

function currentLayout(name) {
  const out = execFileSync("forge", ["inspect", `src/${name}.sol:${name}`, "storageLayout", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const j = JSON.parse(out);
  return j.storage.map((v) => ({ slot: v.slot, offset: v.offset, label: v.label, type: j.types[v.type].label }));
}

let failed = false;
for (const name of CONTRACTS) {
  const cur = currentLayout(name);
  const file = path.join(SNAP_DIR, `${name}.json`);

  if (update || !fs.existsSync(file)) {
    fs.mkdirSync(SNAP_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cur, null, 2) + "\n");
    console.log(`[layout] ${name}: 快照已${fs.existsSync(file) && update ? "更新" : "建立"}（${cur.length} 個變數）`);
    continue;
  }

  const snap = JSON.parse(fs.readFileSync(file, "utf8"));
  const problems = [];
  snap.forEach((s, i) => {
    const c = cur[i];
    if (!c) {
      problems.push(`變數被刪除: slot ${s.slot} ${s.label} (${s.type})`);
    } else if (c.slot !== s.slot || c.offset !== s.offset || c.type !== s.type) {
      problems.push(
        `位置或型別改變: 快照 slot ${s.slot}+${s.offset} ${s.label} (${s.type}) → 目前 slot ${c.slot}+${c.offset} ${c.label} (${c.type})`
      );
    }
  });
  const appended = cur.slice(snap.length);

  if (problems.length) {
    failed = true;
    console.error(`[layout] ${name}: 不相容`);
    for (const p of problems) console.error(`  - ${p}`);
  } else if (appended.length) {
    console.log(`[layout] ${name}: 相容，附加 ${appended.length} 個新變數（${appended.map((a) => a.label).join(", ")}）；確認後以 --update 更新快照`);
  } else {
    console.log(`[layout] ${name}: 與快照一致（${cur.length} 個變數）`);
  }
}

process.exit(failed ? 1 : 0);
