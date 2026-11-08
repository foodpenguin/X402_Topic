// 工具輸入的檢查：不通過一律是 BAD_INPUT

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const inputs = require("../inputs");
const { PROVIDER } = require("./helpers");

const bad = (fn) => assert.throws(fn, (e) => e.code === "BAD_INPUT", String(fn));

test("provider：必須是位址（checksum 要正確）；回傳 checksum 位址", () => {
  assert.equal(inputs.parseProvider(PROVIDER.toLowerCase()), PROVIDER);
  assert.equal(inputs.parseProvider(PROVIDER), PROVIDER);
  for (const v of [undefined, null, 5, "", "0x1234", PROVIDER.slice(2), `${PROVIDER}00`, "0x70997970c51812dc3A010C7d01b50e0d17dc79C8", "vitalik.eth", "XE7338O073KYGTWWZN0F2WZ0R8PX5ZPPZS"]) bad(() => inputs.parseProvider(v));
});

test("path：必須以 / 開頭，不得含 scheme、主機、..、換行、空白、控制字元、反斜線與井號", () => {
  for (const ok of ["/", "/v1/images/generate", "/v1/x?a=1&b=2", "/v1/models/gemini:generate", "/a/b..c/d", "/v1/%E4%B8%AD%E6%96%87", "/v1/x?redirect=http%3A%2F%2Fx"]) assert.equal(inputs.parsePath(ok), ok);
  const rejected = [
    undefined,
    null,
    "",
    "v1/x",
    "http://evil.example/x",
    "//evil.example/x",
    "/v1/http://evil.example",
    "/../etc/passwd",
    "/v1/../admin",
    "/v1/..",
    "/v1/%2e%2e/admin",
    "/v1/%2E%2E%2Fadmin",
    "/v1/..%2fadmin",
    "/v1/x\nHost: evil",
    "/v1/x\r\n",
    "/v1/x\u0000",
    "/v1/x y",
    "/v1\\x",
    "/v1/x#frag",
    "/v1/%",
    "/" + "a".repeat(2100),
  ];
  for (const v of rejected) bad(() => inputs.parsePath(v));
});

test("method：GET、POST、PUT、PATCH、DELETE（不分大小寫，預設 POST）", () => {
  assert.equal(inputs.parseMethod(undefined), "POST");
  assert.equal(inputs.parseMethod(null), "POST");
  assert.equal(inputs.parseMethod("get"), "GET");
  for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) assert.equal(inputs.parseMethod(m), m);
  for (const v of ["HEAD", "OPTIONS", "CONNECT", "TRACE", "", "POST ", "FOO", 1]) bad(() => inputs.parseMethod(v));
});

test("body：GET 不得帶 body；序列化後不得超過 64 KiB；必須能序列化成 JSON", () => {
  assert.deepEqual(inputs.parseBody("GET", undefined), { body: undefined, bytes: 0 });
  assert.deepEqual(inputs.parseBody("GET", null), { body: undefined, bytes: 0 });
  bad(() => inputs.parseBody("GET", { a: 1 }));
  bad(() => inputs.parseBody("GET", ""));
  assert.equal(inputs.parseBody("POST", { prompt: "x" }).bytes, '{"prompt":"x"}'.length);
  assert.equal(inputs.parseBody("POST", "text body").body, "text body");
  // 邊界：整個序列化結果恰好 64 KiB 可以，多一個位元組不行
  const fit = "a".repeat(inputs.MAX_BODY_BYTES - 2);
  assert.equal(inputs.parseBody("POST", fit).bytes, inputs.MAX_BODY_BYTES);
  bad(() => inputs.parseBody("POST", fit + "a"));
  // 多位元組字元以位元組計
  bad(() => inputs.parseBody("POST", "中".repeat(Math.ceil(inputs.MAX_BODY_BYTES / 3))));
  const cyclic = {};
  cyclic.self = cyclic;
  bad(() => inputs.parseBody("POST", cyclic));
  bad(() => inputs.parseBody("POST", () => 1));
  bad(() => inputs.parseBody("POST", 10n));
});

test("金額：十進位整數字串或安全整數；0、負數、小數、科學記號、過大的數都拒絕", () => {
  assert.equal(inputs.parseAmount("1000000", "amount"), 1000000n);
  assert.equal(inputs.parseAmount(5, "amount"), 5n);
  assert.equal(inputs.parseAmount("0", "amount", { allowZero: true }), 0n);
  for (const v of ["0", 0, "-1", -1, "1.5", 1.5, "1e6", "01", "", " 1", "1 ", "0x10", null, undefined, {}, 2 ** 60, "1" + "0".repeat(30)]) bad(() => inputs.parseAmount(v, "amount"));
});

test("limit 與 since 與 macaroonId", () => {
  assert.equal(inputs.parseLimit(undefined), 20);
  assert.equal(inputs.parseLimit(5), 5);
  assert.equal(inputs.parseLimit(undefined, { min: 1, max: 200, fallback: 50 }), 50);
  for (const v of [0, 51, -1, 1.5, "5", NaN]) bad(() => inputs.parseLimit(v));

  assert.equal(inputs.parseSince(undefined), undefined);
  assert.equal(inputs.parseSince("2026-11-08T00:00:00Z"), Date.parse("2026-11-08T00:00:00Z"));
  assert.equal(inputs.parseSince("2026-11-08"), Date.parse("2026-11-08"));
  for (const v of ["yesterday", "2026-13-45T00:00:00Z", 1_800_000_000, "", "2026-11-08T00:00:00Z; drop"]) bad(() => inputs.parseSince(v));

  const uuid = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";
  assert.equal(inputs.parseMacaroonId(uuid), uuid.toLowerCase());
  assert.equal(inputs.parseMacaroonId(`0x${"AB".repeat(32)}`), `0x${"ab".repeat(32)}`);
  for (const v of ["../../etc/passwd", "0x1234", `${uuid}/..`, "", undefined, 5, `0x${"ab".repeat(32)}.json`, "..\\x"]) bad(() => inputs.parseMacaroonId(v));
});
