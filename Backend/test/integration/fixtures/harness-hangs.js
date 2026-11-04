// h01 的測試對象：啟動兩條 anvil 之後在建立環境中卡住（不會結束），由測試執行器逾時或外部 SIGKILL 結束。
"use strict";
const { test, before } = require("node:test");
const harness = require("../harness");

before(async () => {
  await harness.startAnvil();
  await harness.startAnvil(31338);
  await new Promise(() => setInterval(() => {}, 1000));
});
test("never reached", () => {});
