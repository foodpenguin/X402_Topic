-- Gasless 代送：先簽名並保存交易再廣播（結果未知時原樣重播），以及 CONFIRMED 之後的 finality 核對。
-- 既有列的 finalized 預設為 false，下一輪代送者會依收據補上。

-- AlterTable
ALTER TABLE "RelayRequest" ADD COLUMN "finalized" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "txNonce" INTEGER,
ADD COLUMN "rawTx" TEXT,
ADD COLUMN "lastBroadcastAt" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "RelayRequest_status_finalized_idx" ON "RelayRequest"("status", "finalized");
