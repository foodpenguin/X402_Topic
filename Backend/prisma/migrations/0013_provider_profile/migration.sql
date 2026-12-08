-- 供應商商家資料（協議規格 §6.5）：只新增資料表，不改既有表與資料。
-- 每個版本一列；現行資料是同一 (chainId, address) 下 version 最大的一列。新版本必須恰為現行版本加 1（應用層在交易內鎖住並檢查，唯一索引擋並行）。
-- 不設外鍵到 "Provider"：Indexer 鏡像要等 safe 區塊，可能落後；供應商是否已註冊在提交當下檢查。

-- CreateTable
CREATE TABLE "ProviderProfile" (
    "id" UUID NOT NULL,
    "chainId" INTEGER NOT NULL,
    "address" VARCHAR(42) NOT NULL,
    "version" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "refPrice" BIGINT NOT NULL,
    "priceNote" TEXT NOT NULL DEFAULT '',
    "website" TEXT NOT NULL DEFAULT '',
    "issuedAt" BIGINT NOT NULL,
    "signature" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderProfile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProfile_chainId_address_version_key" ON "ProviderProfile"("chainId", "address", "version");

-- 版本從 1 開始；參考單價為正且不超過 1,000,000 USDC（6 位小數）
ALTER TABLE "ProviderProfile" ADD CONSTRAINT "ProviderProfile_version_positive" CHECK ("version" >= 1);
ALTER TABLE "ProviderProfile" ADD CONSTRAINT "ProviderProfile_ref_price_range" CHECK ("refPrice" > 0 AND "refPrice" <= 1000000000000);
