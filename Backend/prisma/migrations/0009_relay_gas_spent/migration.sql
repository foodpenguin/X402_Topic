-- 免費代送名額只在「沒有任何交易上鏈」時退回（審查 R-4；FIX_PLAN 5.2）：只新增有預設值的欄位，既有列不受影響。
--   RelayRequest.gasSpent：這筆請求有交易被打包（即使執行失敗）＝Gateway 已付 gas。之後不論最後狀態為何都不退名額。
--   既有的列預設 false：已結案的列是否退過名額由 budgetRefunded 記錄，不受影響；
--   仍在進行中、先前曾有交易上鏈後 revert 的列無法回溯判定，最後結案時可能仍退回一次名額（只影響免費名額的計數，不影響資金）。

-- AlterTable
ALTER TABLE "RelayRequest" ADD COLUMN "gasSpent" BOOLEAN NOT NULL DEFAULT false;
