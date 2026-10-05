#!/usr/bin/env node
// examples/logging-proxy.js
// 示範用的轉送代理：模擬位於使用者與供應商之間的中間人（例如 API 聚合器），把經手的請求與回應內容全部記錄下來。
// 用來展示端對端加密（規格 v3 §16）的效果：開啟加密後，這裡記到的只有密文。
//
//   node examples/logging-proxy.js --target http://localhost:4021 [--port 4022]
//
// 也可以改動經手的內容（tamper），用來示範票根與 GCM 驗證如何發現竄改。這是測試工具，不是產品的一部分。

"use strict";

const http = require("http");

/**
 * @param {string} target  供應商的位址
 * @returns {Promise<{server, url, log: object[], state: {tamperRequest:boolean, tamperResponse:boolean}}>}
 */
async function createProxy(target, { port = 0 } = {}) {
  const log = [];
  const state = { tamperRequest: false, tamperResponse: false };
  const flip = (buf) => {
    if (buf.length === 0) return buf;
    const out = Buffer.from(buf);
    const i = Math.floor(out.length / 2);
    out[i] = out[i] === 0x41 ? 0x42 : 0x41; // 改掉中間的一個字元
    return out;
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let body = Buffer.concat(chunks);
      const entry = { method: req.method, path: req.url, requestHeaders: { ...req.headers }, requestBody: body.toString("utf8") };
      if (state.tamperRequest) body = flip(body);
      try {
        const headers = { ...req.headers };
        delete headers.host;
        delete headers["content-length"];
        const upstream = await fetch(new URL(req.url, target), {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
        let out = Buffer.from(await upstream.arrayBuffer());
        entry.status = upstream.status;
        entry.responseBody = out.toString("utf8");
        if (state.tamperResponse) out = flip(out);
        const resHeaders = {};
        upstream.headers.forEach((v, k) => {
          if (!["content-length", "transfer-encoding", "connection", "content-encoding"].includes(k)) resHeaders[k] = v;
        });
        resHeaders["content-length"] = out.length;
        res.writeHead(upstream.status, resHeaders);
        res.end(out);
      } catch (e) {
        entry.error = e.message;
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad_gateway" }));
      }
      log.push(entry);
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, log, state };
}

if (require.main === module) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const target = arg("--target");
  if (!target) {
    console.error("usage: logging-proxy.js --target <provider url> [--port <n>]");
    process.exit(2);
  }
  createProxy(target, { port: Number(arg("--port") || 4022) }).then((p) => {
    console.log(JSON.stringify({ msg: "logging proxy started", url: p.url, target }));
    setInterval(() => {
      while (p.log.length > 0) {
        const e = p.log.shift();
        console.log(JSON.stringify({ seen: { method: e.method, path: e.path, status: e.status, requestBody: e.requestBody.slice(0, 300), responseBody: (e.responseBody || "").slice(0, 300) } }));
      }
    }, 500);
  });
}

module.exports = { createProxy };
