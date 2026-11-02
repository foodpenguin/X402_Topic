-- 交易的重送、加價、放棄與「被取代」改由共用的狀態機判定（規格 v3 §17；第三輪審查 T-1～T-10）。
-- 只新增有預設值的欄位與調整索引；既有的列與在途交易照常可用：
--   - txState：在途紀錄（所有已簽版本與每次廣播的結果、連續拒絕次數、兩次「不在交易池」檢查的時間、被取代的寬限起點、期限）。
--     既有的列為 {}：程式依舊欄位（SettlementTx 的 txHash／rawTx／replacements；RelayRequest 的 txHash／rawTx）組出版本，
--     第一次寫回時補上。舊版本上的 status 標記（underpriced）不再使用：依規則 2，任何版本都不會被永久排除。
--   - txRev：比較後寫入用的版本號（規則 6）。
--   - SettlementTx.txHash：放棄（nonce 未用）後重新預檢組出的交易，可能與放棄的那一筆逐位元組相同（同樣的項目、nonce 與行情），
--     雜湊也相同。唯一性改為只限制在途的列（與 0002 的 nonce 部分唯一索引相同的做法）；查詢仍有一般索引。

-- AlterTable
ALTER TABLE "SettlementTx" ADD COLUMN "txState" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "SettlementTx" ADD COLUMN "txRev" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "RelayRequest" ADD COLUMN "txState" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "RelayRequest" ADD COLUMN "txRev" INTEGER NOT NULL DEFAULT 0;

-- 同一筆已簽交易同時只能有一列在途；已結案（MINED／DROPPED）的不佔用。Prisma 不管理部分索引，schema 中以一般索引表示
DROP INDEX "SettlementTx_txHash_key";
CREATE INDEX "SettlementTx_txHash_idx" ON "SettlementTx"("txHash");
CREATE UNIQUE INDEX "SettlementTx_inflight_txHash_key" ON "SettlementTx"("txHash")
  WHERE "status" IN ('PENDING', 'SENDING');
