-- 0005_mandates：支出委託與自主付款（AGENT_MANDATE_PLAN_2026-12 §6）。純新增，不修改任何既有資料列：
--   - AgentSession 新增三個欄位：delegated 預設 false、signerAddress 與 mandateHash 預設 NULL，所以既有的憑證（擁有者本人簽）原樣保留；
--   - 新增 DelegateKey（委派金鑰，密文欄位退役時設成 NULL）、OwnerClientMode（每個擁有者與客戶端是否自主付款，預設不是）、MandateDailyCalls（每日呼叫計數）。
-- 沒有外鍵（同付款層的其他資料表）。以 prisma migrate diff --from-schema <0004 當時的 schema.prisma> --to-schema prisma/schema.prisma --script 產生。
-- 回滾：DROP 三張新表與 AgentSession 的三個欄位即可（沒有資料依賴它們以外的列）。

-- AlterTable
ALTER TABLE "AgentSession" ADD COLUMN     "delegated" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "mandateHash" TEXT,
ADD COLUMN     "signerAddress" TEXT;

-- CreateTable
CREATE TABLE "DelegateKey" (
    "mandateHash" TEXT NOT NULL,
    "ownerAddress" TEXT NOT NULL,
    "delegateAddress" TEXT NOT NULL,
    "mandate" JSONB NOT NULL,
    "delegateSignature" TEXT NOT NULL,
    "registerBy" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "keyCipher" BYTEA,
    "status" TEXT NOT NULL,
    "retiredReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMPTZ(3),
    "retiredAt" TIMESTAMPTZ(3),

    CONSTRAINT "DelegateKey_pkey" PRIMARY KEY ("mandateHash")
);

-- CreateTable
CREATE TABLE "OwnerClientMode" (
    "ownerAddress" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "autonomous" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerClientMode_pkey" PRIMARY KEY ("ownerAddress","clientId")
);

-- CreateTable
CREATE TABLE "MandateDailyCalls" (
    "mandateHash" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MandateDailyCalls_pkey" PRIMARY KEY ("mandateHash","day")
);

-- CreateIndex
CREATE UNIQUE INDEX "DelegateKey_delegateAddress_key" ON "DelegateKey"("delegateAddress");

-- CreateIndex
CREATE INDEX "DelegateKey_ownerAddress_createdAt_idx" ON "DelegateKey"("ownerAddress", "createdAt");

-- CreateIndex
CREATE INDEX "DelegateKey_status_registerBy_idx" ON "DelegateKey"("status", "registerBy");

-- CreateIndex
CREATE INDEX "AgentSession_mandateHash_idx" ON "AgentSession"("mandateHash");

