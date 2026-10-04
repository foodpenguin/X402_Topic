-- 跨鏈入金：墊付與 settle 的結果先依交易收據記下，之後以 Indexer（依 finality）的鏡像核對。
-- 這兩個欄位記錄是否已核對；目標鏈重組掉該交易時，轉送者會把該列退回前一個狀態重做。
-- 既有列預設為 false，下一輪轉送者會依鏡像補上。

-- AlterTable
ALTER TABLE "CrossChainDeposit" ADD COLUMN "frontFinal" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "settleFinal" BOOLEAN NOT NULL DEFAULT false;
