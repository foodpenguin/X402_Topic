-- 風控與同步（FIX_PLAN 階段 2）：只新增資料表與可空／有預設值的欄位，既有列不受影響。
--   RelayBudget：免費代送出金的全體每日上限，以每日一列的計數原子遞增（B-9）；請求最後沒有上鏈時退回名額。
--   RelayRequest.budgetDay／budgetRefunded：這筆請求佔用的是哪一天的名額、是否已退回（只退一次）。
--   ReconciliationHold：對帳發現「帳本高於鏈上」或無法讀取鏈上餘額時，暫停受影響帳戶（'*' 為全部）的簽發與出金（BP-1）。
--   ReconciliationRun：最近一次對帳的結果；/admin/metrics 由此讀取，不讀 API 行程的記憶體（BP-2）。
--   SettlementTx.replacements：以同一個 nonce、提高手續費重簽的版本（N-13）；任何一版上鏈即結案。

-- AlterTable
ALTER TABLE "RelayRequest" ADD COLUMN "budgetDay" DATE,
ADD COLUMN "budgetRefunded" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SettlementTx" ADD COLUMN "replacements" JSONB NOT NULL DEFAULT '[]';

-- CreateTable
CREATE TABLE "RelayBudget" (
    "chainId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RelayBudget_pkey" PRIMARY KEY ("chainId","kind","day")
);

-- CreateTable
CREATE TABLE "ReconciliationHold" (
    "id" UUID NOT NULL,
    "chainId" INTEGER NOT NULL,
    "account" VARCHAR(42) NOT NULL,
    "kind" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    "detectedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clearedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ReconciliationHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationRun" (
    "id" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "lastRunAt" TIMESTAMPTZ(3) NOT NULL,
    "result" JSONB NOT NULL,

    CONSTRAINT "ReconciliationRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReconciliationHold_chainId_account_clearedAt_idx" ON "ReconciliationHold"("chainId", "account", "clearedAt");

-- 同一個帳戶、同一種原因只有一筆未解除的暫停
CREATE UNIQUE INDEX "ReconciliationHold_open_key" ON "ReconciliationHold"("chainId", "account", "kind") WHERE "clearedAt" IS NULL;

ALTER TABLE "RelayBudget" ADD CONSTRAINT "RelayBudget_used_nonnegative" CHECK ("used" >= 0);
