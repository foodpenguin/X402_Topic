// h01 的測試對象：建立環境途中結束（與收到 SIGINT／SIGTERM 相同的路徑：harness.shutdown）。
// Windows 無法對其他行程送 SIGINT：由 HARNESS_SHUTDOWN_AFTER_STEP 指定在哪一步完成後結束（見 harness.js 的 step）。
"use strict";
const harness = require("../harness");
const { setup } = require("../crosschain-harness");

setup({ routers: true })
  .then(() => {
    // 建立完成才觸發也算失敗：這個測試要的是「途中」
    console.log("[h01] setup finished before the trigger");
    harness.shutdown(3);
  })
  .catch((e) => {
    console.error("[h01] setup failed:", e.message);
    harness.shutdown(2);
  });
