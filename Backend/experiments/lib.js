// experiments/lib.js
// 評估實驗（見 Backend/experiments/README.md）共用的工具：注入網路延遲的轉送代理、CSV 輸出、環境紀錄。

"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const DATA = path.join(__dirname, "data");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 轉送代理：每個方向各延遲 ms 毫秒（往返共增加 2 × ms），模擬雙方之間的網路距離。
 * @returns {Promise<{url:string, server:http.Server, count:()=>number, close:()=>Promise<void>}>}
 */
async function delayProxy(target, ms) {
  let n = 0;
  const server = http.createServer((req, res) => {
    n++;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        if (ms > 0) await sleep(ms);
        const headers = { ...req.headers };
        delete headers.host;
        delete headers["content-length"];
        delete headers.connection;
        const body = Buffer.concat(chunks);
        const up = await fetch(new URL(req.url, target), { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body });
        const out = Buffer.from(await up.arrayBuffer());
        if (ms > 0) await sleep(ms);
        const h = {};
        up.headers.forEach((v, k) => {
          if (!["content-length", "transfer-encoding", "connection", "content-encoding"].includes(k)) h[k] = v;
        });
        h["content-length"] = out.length;
        res.writeHead(up.status, h);
        res.end(out);
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad_gateway", message: e.message }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    server,
    count: () => n,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

/** 逐列寫入 CSV（覆寫既有檔案） */
function csvWriter(name, columns) {
  fs.mkdirSync(DATA, { recursive: true });
  const file = path.join(DATA, name);
  fs.writeFileSync(file, columns.join(",") + "\n");
  return {
    file,
    row(obj) {
      fs.appendFileSync(file, columns.map((c) => (obj[c] === undefined || obj[c] === null ? "" : String(obj[c]))).join(",") + "\n");
    },
  };
}

/** 這次執行的環境（寫在資料檔旁，報告引用） */
function saveRunInfo(name, extra = {}) {
  const info = {
    recordedAt: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0] ? os.cpus()[0].model : null,
    cores: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
    ...extra,
  };
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, `${name}.run.json`), JSON.stringify(info, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  return info;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const now = () => Number(process.hrtime.bigint()) / 1e6;

module.exports = { DATA, sleep, delayProxy, csvWriter, saveRunInfo, arg, now };
