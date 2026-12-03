"use strict";
// safeFetch 的測試：全部離線（只連本機 127.0.0.1 的假伺服器，經 testOnlyAllow 放行），不對外網發請求。
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { createSafeFetch, safeFetch, SafeFetchError, isForbiddenAddress, classifyAddress, classifyHostname, validateUrl, createPinnedLookup } = require("../src/net/safeFetch");

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof SafeFetchError, `expected SafeFetchError, got ${e?.name}: ${e?.message}`);
    assert.equal(e.code, code, `expected ${code}, got ${e.code} (${e.message})`);
    return true;
  });
}

// ─────────────────────────────────────────────
// 位址分類
// ─────────────────────────────────────────────

const FORBIDDEN = [
  // IPv4
  ["127.0.0.1", "loopback"],
  ["127.255.255.254", "loopback"],
  ["0.0.0.0", "unspecified"],
  ["0.1.2.3", "unspecified"],
  ["10.0.0.1", "private"],
  ["172.16.0.1", "private"],
  ["172.31.255.255", "private"],
  ["192.168.1.1", "private"],
  ["100.64.0.1", "cgnat"],
  ["100.127.255.255", "cgnat"],
  ["169.254.169.254", "link-local (metadata)"],
  ["169.254.0.1", "link-local"],
  ["224.0.0.1", "multicast"],
  ["239.255.255.250", "multicast"],
  ["240.0.0.1", "reserved"],
  ["255.255.255.255", "broadcast"],
  ["198.18.0.1", "benchmark"],
  ["198.19.255.255", "benchmark"],
  ["192.0.0.8", "ietf-protocol"],
  ["192.0.2.1", "documentation"],
  ["198.51.100.1", "documentation"],
  ["203.0.113.1", "documentation"],
  // IPv6
  ["::1", "loopback"],
  ["::", "unspecified"],
  ["fe80::1", "link-local"],
  ["febf::1", "link-local"],
  ["fc00::1", "ula"],
  ["fd12:3456:789a::1", "ula"],
  ["ff02::1", "multicast"],
  ["ff00::", "multicast"],
  ["::ffff:127.0.0.1", "mapped loopback"],
  ["::ffff:7f00:1", "mapped loopback (hex)"],
  ["::ffff:10.0.0.1", "mapped private"],
  ["::ffff:169.254.169.254", "mapped metadata"],
  ["::127.0.0.1", "IPv4-compatible loopback"],
  ["::10.0.0.1", "IPv4-compatible private"],
  ["::1.1.1.1", "IPv4-compatible 整段禁止"],
  ["64:ff9b::7f00:1", "NAT64 loopback"],
  ["64:ff9b::a00:1", "NAT64 private"],
  ["64:ff9b::192.168.0.1", "NAT64 private (dotted)"],
  ["64:ff9b:1::1", "NAT64 local-use"],
  ["2002:7f00:1::", "6to4 loopback"],
  ["2002:a00:1::1", "6to4 private"],
  ["2002:c0a8:101::1", "6to4 192.168.1.1"],
  ["2001:db8::1", "documentation"],
  ["2001::1", "teredo / ietf-protocol"],
  ["fec0::1", "site-local"],
  ["fe80::1%eth0", "zone id"],
  ["not-an-ip", "無法解析"],
  ["", "空字串"],
];

const ALLOWED = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "169.253.0.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:1.1.1.1", "64:ff9b::101:101", "2002:101:101::1"];

test("位址分類：每一類禁止位址都被擋下", () => {
  for (const [addr, why] of FORBIDDEN) {
    assert.equal(isForbiddenAddress(addr), true, `${addr} (${why}) 應被禁止`);
    assert.ok(classifyAddress(addr), `${addr} 應有原因`);
  }
});

test("位址分類：合法公網位址通過", () => {
  for (const addr of ALLOWED) assert.equal(classifyAddress(addr), null, `${addr} 應被允許`);
});

test("位址分類：方括號寫法與非字串", () => {
  assert.equal(isForbiddenAddress("[::1]"), true);
  assert.equal(isForbiddenAddress("[2606:4700:4700::1111]"), false);
  assert.equal(isForbiddenAddress(undefined), true);
  assert.equal(isForbiddenAddress(null), true);
});

test("主機名稱黑名單", () => {
  for (const h of ["localhost", "LOCALHOST", "localhost.", "a.localhost", "host.docker.internal", "gateway.docker.internal", "db.internal", "printer.local", "x.y.local", "intranet", "router.localdomain"]) {
    assert.ok(classifyHostname(h), `${h} 應被禁止`);
  }
  for (const h of ["example.com", "api.example.co.uk", "localhost.example.com", "internal.example.com", "mylocal.com"]) {
    assert.equal(classifyHostname(h), null, `${h} 應被允許`);
  }
});

// ─────────────────────────────────────────────
// URL 檢查（不連線）
// ─────────────────────────────────────────────

test("怪異的 IP 寫法會被正規化後拒絕", async () => {
  const urls = [
    "http://2130706433/", // 十進位整數 127.0.0.1
    "http://0x7f.1/", // 十六進位與省略
    "http://0x7f000001/",
    "http://017700000001/", // 八進位
    "http://0177.0.0.1/",
    "http://127.1/",
    "http://127.0.0.1./",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::1]/",
    "http://[0:0:0:0:0:0:0:1]/",
    "http://[::]/",
    "http://0/",
    "http://0.0.0.0/",
    "http://169.254.169.254/latest/meta-data/",
    "http://2852039166/", // 169.254.169.254 的整數寫法
    "http://10.0.0.1/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2002:7f00:1::]/",
    "https://localhost/",
    "https://LocalHost./",
    "https://svc.localhost/",
    "https://host.docker.internal/",
    "https://gateway.docker.internal/",
    "https://thing.internal/",
    "https://thing.local/",
    "https://intranet/",
  ];
  for (const u of urls) {
    assert.throws(() => validateUrl(u), (e) => e instanceof SafeFetchError && e.code === "ssrf_blocked", `${u} 應回 ssrf_blocked`);
    await rejectsWith(safeFetch(u), "ssrf_blocked");
  }
});

test("合法的公網 IP 字面值與網域通過同步檢查", () => {
  assert.equal(validateUrl("https://1.1.1.1/x?y=1").hostname, "1.1.1.1");
  assert.equal(validateUrl("https://[2606:4700:4700::1111]/").literalIp, "2606:4700:4700::1111");
  assert.equal(validateUrl("https://example.com/").port, 443);
  assert.equal(validateUrl("http://example.com/").port, 80);
});

test("埠不在白名單、帶 userinfo、非 http(s) 協定、無效 URL 被拒", async () => {
  await rejectsWith(safeFetch("https://example.com:8443/"), "port_not_allowed");
  await rejectsWith(safeFetch("http://example.com:25432/"), "port_not_allowed");
  await rejectsWith(safeFetch("http://1.1.1.1:6379/"), "port_not_allowed");
  await rejectsWith(safeFetch("https://user:pw@example.com/"), "credentials_not_allowed");
  await rejectsWith(safeFetch("https://user@example.com/"), "credentials_not_allowed");
  await rejectsWith(safeFetch("ftp://example.com/"), "protocol_not_allowed");
  await rejectsWith(safeFetch("file:///etc/passwd"), "protocol_not_allowed");
  await rejectsWith(safeFetch("data:text/plain,hi"), "protocol_not_allowed");
  await rejectsWith(safeFetch("gopher://example.com/"), "protocol_not_allowed");
  await rejectsWith(safeFetch("not a url"), "invalid_url");
  await rejectsWith(safeFetch("/relative"), "invalid_url");
});

test("allowHttp=false 拒絕 http", async () => {
  const f = createSafeFetch({ allowHttp: false });
  await rejectsWith(f("http://example.com/"), "protocol_not_allowed");
});

test("allowedPorts 可設定", async () => {
  const f = createSafeFetch({ allowedPorts: [443, 8443], lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
  assert.equal(validateUrl("https://example.com:8443/", { allowedPorts: new Set([8443]), allowHttp: true, testOnlyAllow: { addresses: new Set(), hostnames: new Set() } }).port, 8443);
  await rejectsWith(f("https://example.com:9443/"), "port_not_allowed");
  await rejectsWith(f("https://example.com:8443/"), "ssrf_blocked"); // 埠通過，之後因解析到 127.0.0.1 被拒
});

test("testOnlyAllow 在 NODE_ENV=production 時拒絕設定", () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => createSafeFetch({ testOnlyAllow: { addresses: ["127.0.0.1"] } }), /testOnlyAllow/);
    assert.doesNotThrow(() => createSafeFetch());
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prev;
  }
});

// ─────────────────────────────────────────────
// DNS 解析後檢查
// ─────────────────────────────────────────────

test("DNS 答案中任何一個位址被禁止就整個拒絕（不只看第一個）", async () => {
  let calls = 0;
  const f = createSafeFetch({
    lookup: async () => {
      calls++;
      return [
        { address: "1.1.1.1", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ];
    },
  });
  await rejectsWith(f("https://mixed.example.com/"), "ssrf_blocked");
  assert.equal(calls, 1);
});

test("網域解析到 loopback、metadata、IPv6 loopback、mapped 位址被拒；錯誤訊息不含解析到的位址", async () => {
  for (const address of ["127.0.0.1", "169.254.169.254", "::1", "::ffff:192.168.0.10", "fd00::5"]) {
    const f = createSafeFetch({ lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] });
    await assert.rejects(f("https://evil.example.com/"), (e) => {
      assert.equal(e.code, "ssrf_blocked");
      assert.ok(!e.message.includes(address), "訊息不應含解析到的位址");
      assert.equal(e.detail.address, address);
      return true;
    });
  }
});

test("DNS 失敗與空答案回 dns_failed", async () => {
  await rejectsWith(createSafeFetch({ lookup: async () => { throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); } })("https://nx.example.com/"), "dns_failed");
  await rejectsWith(createSafeFetch({ lookup: async () => [] })("https://empty.example.com/"), "dns_failed");
});

test("createPinnedLookup 永遠回傳已檢查過的位址（all 與非 all）", async () => {
  const pinned = createPinnedLookup([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
  const one = await new Promise((res) => pinned("anything.example.com", {}, (e, a, f) => res([e, a, f])));
  assert.deepEqual(one, [null, "93.184.216.34", 4]);
  const all = await new Promise((res) => pinned("anything.example.com", { all: true }, (e, l) => res([e, l])));
  assert.deepEqual(all, [null, [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]]);
  const v6 = await new Promise((res) => pinned("anything.example.com", { family: 6 }, (e, a, f) => res([e, a, f])));
  assert.deepEqual(v6, [null, "2606:2800:220:1::1", 6]);
});

// ─────────────────────────────────────────────
// 與假伺服器的連線行為（127.0.0.1 隨機埠，僅測試用允許清單放行）
// ─────────────────────────────────────────────

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        server,
        base: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

const testFetch = (port, extra = {}) => createSafeFetch({ allowedPorts: [port], testOnlyAllow: { addresses: ["127.0.0.1"] }, ...extra });

test("預設設定下連 127.0.0.1 的假伺服器被拒（testOnlyAllow 預設為空）", async () => {
  const s = await startServer((_req, res) => res.end("secret"));
  try {
    await rejectsWith(createSafeFetch({ allowedPorts: [s.port] })(s.base), "ssrf_blocked");
  } finally {
    await s.close();
  }
});

test("正常回應：GET 與 POST，Response 可用 status／headers.get／text／json／arrayBuffer", async () => {
  const seen = [];
  const s = await startServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url.startsWith("/402")) {
        res.writeHead(402, { "content-type": "application/json", "payment-required": "abc" });
        return res.end(JSON.stringify({ error: "pay" }));
      }
      res.writeHead(200, { "content-type": "application/json", "x-multi": "a" });
      res.end(JSON.stringify({ ok: true, echo: Buffer.concat(chunks).toString() }));
    });
  });
  try {
    const f = testFetch(s.port);
    const r1 = await f(`${s.base}/402?x=1`, { method: "GET", redirect: "error", headers: { "x-test": "1", host: "evil.example.com", "accept-encoding": "gzip" } });
    assert.equal(r1.status, 402);
    assert.equal(r1.ok, false);
    assert.equal(r1.headers.get("payment-required"), "abc");
    assert.deepEqual(await r1.json(), { error: "pay" });
    assert.equal(seen[0].url, "/402?x=1");
    assert.equal(seen[0].headers["x-test"], "1");
    assert.equal(seen[0].headers.host, `127.0.0.1:${s.port}`, "呼叫端的 host 標頭不可覆蓋");
    assert.equal(seen[0].headers["accept-encoding"], "identity");

    const r2 = await f(`${s.base}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) });
    assert.equal(r2.status, 200);
    assert.equal(r2.ok, true);
    const buf = Buffer.from(await r2.clone().arrayBuffer());
    assert.equal(JSON.parse(buf.toString()).echo, '{"a":1}');
    assert.equal((await r2.text()).includes("echo"), true);
    assert.equal(seen[1].method, "POST");
    assert.equal(seen[1].headers["content-length"], "7");
    assert.ok(r2.url.endsWith("/post"));

    // 字串（含 Uint8Array 本文）與 AbortSignal 不影響正常路徑
    const r3 = await f(`${s.base}/bin`, { method: "PUT", body: new Uint8Array([1, 2, 3]), signal: AbortSignal.timeout(5000) });
    assert.equal(r3.status, 200);
    assert.equal(seen[2].body.length, 3);
  } finally {
    await s.close();
  }
});

test("HEAD 與 204 回應沒有本文也能建構 Response", async () => {
  const s = await startServer((req, res) => {
    if (req.url === "/204") return res.writeHead(204).end();
    res.writeHead(200, { "content-length": "5" });
    res.end(req.method === "HEAD" ? undefined : "hello");
  });
  try {
    const f = testFetch(s.port);
    const a = await f(`${s.base}/204`);
    assert.equal(a.status, 204);
    assert.equal(await a.text(), "");
    const h = await f(`${s.base}/x`, { method: "HEAD" });
    assert.equal(h.status, 200);
    assert.equal(await h.text(), "");
  } finally {
    await s.close();
  }
});

test("DNS rebinding：連線使用第一次檢查過的 IP，lookup 只被呼叫一次", async () => {
  let remote = null;
  let host = null;
  const s = await startServer((req, res) => {
    remote = req.socket.remoteAddress;
    host = req.headers.host;
    res.end("ok");
  });
  let calls = 0;
  try {
    const f = createSafeFetch({
      allowedPorts: [s.port],
      testOnlyAllow: { addresses: ["127.0.0.1"] }, // 代表「第一次解析、檢查通過」的位址
      // 第一次回「通過檢查的位址」，之後若再被問到就回內網位址（模擬 rebinding）
      lookup: async () => {
        calls++;
        return calls === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.0.0.1", family: 4 }];
      },
    });
    const r = await f(`http://rebind.example.com:${s.port}/`);
    assert.equal(await r.text(), "ok");
    assert.equal(calls, 1, "檢查與連線之間不可重新解析");
    assert.equal(remote, "127.0.0.1", "實際連線目標必須是檢查過的 IP");
    assert.equal(host, `rebind.example.com:${s.port}`, "Host 標頭保留原主機名稱");
  } finally {
    await s.close();
  }
});

test("testOnlyAllow.hostnames 只略過名稱黑名單，解析後的位址仍要檢查", async () => {
  const s = await startServer((_req, res) => res.end("ok"));
  try {
    const looksUp = (address) => async () => [{ address, family: 4 }];
    // 名稱被放行，位址也被放行：可連
    const ok = createSafeFetch({ allowedPorts: [s.port], testOnlyAllow: { hostnames: ["fake.internal"], addresses: ["127.0.0.1"] }, lookup: looksUp("127.0.0.1") });
    assert.equal(await (await ok(`http://fake.internal:${s.port}/`)).text(), "ok");
    // 名稱放行但位址不在清單：拒絕
    const bad = createSafeFetch({ allowedPorts: [s.port], testOnlyAllow: { hostnames: ["fake.internal"] }, lookup: looksUp("127.0.0.1") });
    await rejectsWith(bad(`http://fake.internal:${s.port}/`), "ssrf_blocked");
  } finally {
    await s.close();
  }
});

test("HTTP_PROXY 環境變數不影響連線（node:http 不會自動走代理）", async () => {
  const s = await startServer((_req, res) => res.end("direct"));
  const keys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = "http://127.0.0.1:1"; // 若被使用，連線必然失敗
  try {
    assert.equal(await (await testFetch(s.port)(s.base)).text(), "direct");
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await s.close();
  }
});

test("redirect 被拒（預設、error、follow 都不跟隨），manual 原樣回傳 3xx", async () => {
  let hits = 0;
  const target = await startServer((_req, res) => {
    hits++;
    res.end("should not be reached");
  });
  const s = await startServer((_req, res) => {
    res.writeHead(302, { location: `${target.base}/` });
    res.end();
  });
  try {
    const f = createSafeFetch({ allowedPorts: [s.port, target.port], testOnlyAllow: { addresses: ["127.0.0.1"] } });
    await rejectsWith(f(s.base), "redirect_blocked");
    await rejectsWith(f(s.base, { redirect: "error" }), "redirect_blocked");
    await rejectsWith(f(s.base, { redirect: "follow" }), "redirect_blocked");
    const m = await f(s.base, { redirect: "manual" });
    assert.equal(m.status, 302);
    assert.equal(m.headers.get("location"), `${target.base}/`);
    assert.equal(hits, 0, "不得連到轉址的目標");
  } finally {
    await s.close();
    await target.close();
  }
});

test("回應超過大小上限：content-length 宣告過大會立即中止", async () => {
  const s = await startServer((_req, res) => {
    res.writeHead(200, { "content-length": "5000" });
    res.write("x".repeat(100));
    // 不寫完，確認是靠 content-length 先擋
  });
  try {
    await rejectsWith(testFetch(s.port, { maxResponseBytes: 1000 })(s.base), "response_too_large");
  } finally {
    await s.close();
  }
});

test("回應超過大小上限：沒有 content-length（chunked）的串流會在超限時中止", async () => {
  let timer;
  const s = await startServer((_req, res) => {
    res.writeHead(200); // chunked
    timer = setInterval(() => res.write("y".repeat(400)), 5);
  });
  try {
    await rejectsWith(testFetch(s.port, { maxResponseBytes: 1000 })(s.base), "response_too_large");
  } finally {
    clearInterval(timer);
    await s.close();
  }
});

test("剛好等於上限的回應可通過", async () => {
  const s = await startServer((_req, res) => res.end("z".repeat(1000)));
  try {
    const r = await testFetch(s.port, { maxResponseBytes: 1000 })(s.base);
    assert.equal((await r.text()).length, 1000);
  } finally {
    await s.close();
  }
});

test("整體逾時：伺服器不回應，或回一半就停", async () => {
  const hang = await startServer(() => {});
  const stall = await startServer((_req, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("partial");
  });
  try {
    const t0 = Date.now();
    await rejectsWith(testFetch(hang.port, { timeoutMs: 200 })(hang.base), "timeout");
    assert.ok(Date.now() - t0 < 3000);
    await rejectsWith(testFetch(stall.port, { timeoutMs: 200 })(stall.base), "timeout");
  } finally {
    await hang.close();
    await stall.close();
  }
});

test("逾時涵蓋 DNS 解析", async () => {
  const f = createSafeFetch({ timeoutMs: 100, lookup: () => new Promise(() => {}) });
  await rejectsWith(f("https://slow-dns.example.com/"), "timeout");
});

test("呼叫端的 AbortSignal 可以取消（含請求前已取消）", async () => {
  const hang = await startServer(() => {});
  try {
    const f = testFetch(hang.port);
    const ac = new AbortController();
    const p = f(hang.base, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(p, (e) => e.name === "AbortError");
    await assert.rejects(f(hang.base, { signal: AbortSignal.abort() }), (e) => e.name === "AbortError");
  } finally {
    await hang.close();
  }
});

test("連線被拒（伺服器已關閉）回 connection_failed，且不洩漏位址", async () => {
  const s = await startServer((_req, res) => res.end("x"));
  const { port } = s;
  await s.close();
  await assert.rejects(testFetch(port)(`http://127.0.0.1:${port}/`), (e) => {
    assert.equal(e.code, "connection_failed");
    assert.ok(!e.message.includes("127.0.0.1"));
    return true;
  });
});

test("伺服器送來非 identity 的 content-encoding 被拒", async () => {
  const s = await startServer((_req, res) => {
    res.writeHead(200, { "content-encoding": "gzip" });
    res.end("not really gzip");
  });
  try {
    await rejectsWith(testFetch(s.port)(s.base), "unsupported_encoding");
  } finally {
    await s.close();
  }
});

test("GET 帶 body 與不支援的 body 型別", async () => {
  const f = createSafeFetch();
  await assert.rejects(f("https://example.com/", { method: "GET", body: "x" }), TypeError);
  await rejectsWith(f("https://example.com/", { method: "POST", body: { a: 1 } }), "unsupported_body");
  await rejectsWith(f("https://example.com/", { method: "TRACE" }), "invalid_request");
});
