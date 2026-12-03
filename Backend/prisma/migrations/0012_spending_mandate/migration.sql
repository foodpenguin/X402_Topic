-- 支出委託與代理政策（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.3 節；2026-12-03）
-- 只新增資料表與可為 NULL 的欄位，既有列不受影響：
--   SpendingMandate：Vault 委託的鏡像（MandateRegistered、MandateRevoked、DelegatedSettlementApplied）。
--     金額用 NUMERIC(30,0)：鏈上允許到 uint96（約 7.9e28），超出 BIGINT。
--     尚未登記就被撤銷的雜湊只有 mandateHash、ownerAddress、revokedAt（registered = false）。
--   AgentPolicy：擁有者簽名的政策；同一份委託的 version 必須連號（由應用層檢查現行版本加 1，唯一索引擋並行）。
--   MacaroonTicket：委派金鑰簽的憑證記錄 mandateHash、signerAddress；mandateReleasedAt 為零回報的額度釋放標記。

-- CreateTable
CREATE TABLE "SpendingMandate" (
    "mandateHash" VARCHAR(66) NOT NULL,
    "chainId" INTEGER NOT NULL,
    "ownerAddress" VARCHAR(42) NOT NULL,
    "delegateAddress" VARCHAR(42),
    "maxPerLock" DECIMAL(30,0),
    "totalCap" DECIMAL(30,0),
    "validAfter" BIGINT,
    "expiresAt" BIGINT,
    "registerBy" BIGINT,
    "salt" VARCHAR(66),
    "ownerSignature" TEXT,
    "delegateSignature" TEXT,
    "registered" BOOLEAN NOT NULL DEFAULT false,
    "registerTxHash" VARCHAR(66),
    "registerBlock" BIGINT,
    "revokedAt" BIGINT,
    "revokeTxHash" VARCHAR(66),
    "revokeBlock" BIGINT,
    "used" DECIMAL(30,0) NOT NULL DEFAULT 0,
    "pausedReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SpendingMandate_pkey" PRIMARY KEY ("mandateHash")
);

-- CreateTable
CREATE TABLE "AgentPolicy" (
    "id" UUID NOT NULL,
    "mandateHash" VARCHAR(66) NOT NULL,
    "ownerAddress" VARCHAR(42) NOT NULL,
    "version" BIGINT NOT NULL,
    "issuedAt" BIGINT NOT NULL,
    "allowedProviders" JSONB NOT NULL,
    "maxIssuedPerHour" INTEGER NOT NULL,
    "maxIssuedPerProviderPerHour" INTEGER NOT NULL,
    "policyHash" VARCHAR(66) NOT NULL,
    "document" JSONB NOT NULL,
    "signature" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentPolicy_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "MacaroonTicket" ADD COLUMN "mandateHash" VARCHAR(66);
ALTER TABLE "MacaroonTicket" ADD COLUMN "signerAddress" VARCHAR(42);
ALTER TABLE "MacaroonTicket" ADD COLUMN "mandateReleasedAt" TIMESTAMPTZ(3);

-- CreateIndex
CREATE UNIQUE INDEX "SpendingMandate_delegateAddress_key" ON "SpendingMandate"("delegateAddress");
CREATE INDEX "SpendingMandate_ownerAddress_idx" ON "SpendingMandate"("ownerAddress");
CREATE INDEX "SpendingMandate_chainId_ownerAddress_idx" ON "SpendingMandate"("chainId", "ownerAddress");
CREATE UNIQUE INDEX "AgentPolicy_mandateHash_version_key" ON "AgentPolicy"("mandateHash", "version");
CREATE INDEX "AgentPolicy_ownerAddress_idx" ON "AgentPolicy"("ownerAddress");
CREATE INDEX "MacaroonTicket_mandateHash_status_idx" ON "MacaroonTicket"("mandateHash", "status");

-- AddForeignKey
ALTER TABLE "AgentPolicy" ADD CONSTRAINT "AgentPolicy_mandateHash_fkey" FOREIGN KEY ("mandateHash") REFERENCES "SpendingMandate"("mandateHash") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 額度欄位不得為負、上限必須為正（鏈上登記時已檢查；已用額度可能因鏡像時序暫時超過總額的判斷交給對帳，不在此限制）
ALTER TABLE "SpendingMandate" ADD CONSTRAINT "SpendingMandate_amounts_nonneg" CHECK ("used" >= 0 AND ("maxPerLock" IS NULL OR "maxPerLock" > 0) AND ("totalCap" IS NULL OR "totalCap" > 0));
ALTER TABLE "AgentPolicy" ADD CONSTRAINT "AgentPolicy_version_positive" CHECK ("version" >= 1);

-- 委託的登記與撤銷代送（第 5.5 節）：RelayRequest 新增 kind = 'MANDATE_REGISTER'、'MANDATE_REVOKE'。
-- 代送者送出 Vault.registerMandate／revokeMandateFor 並付 gas，沒有資金效果：amount 只是資料表必填的佔位值（1），fee 恆為 0；
-- authNonce 放 mandateHash（與帳戶合起來唯一）；RelayBudget 以 (chainId, kind, day) 計數，兩種各自有每日預算。
-- 只放寬檢查條件，不改既有資料。
ALTER TABLE "RelayRequest" DROP CONSTRAINT "RelayRequest_kind_valid";
ALTER TABLE "RelayRequest" ADD CONSTRAINT "RelayRequest_kind_valid" CHECK ("kind" IN ('DEPOSIT', 'BURN', 'WITHDRAW', 'EXACT', 'MANDATE_REGISTER', 'MANDATE_REVOKE'));
