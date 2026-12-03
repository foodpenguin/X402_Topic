-- 0004_allowlist：主控台的收款對象白名單（每個擁有者一份，條目是位址或網址主機）。
-- 只新增資料表，不修改既有資料表；沒有外鍵到 Owner（與付款層的資料表一致）。

-- CreateTable
CREATE TABLE "AllowlistEntry" (
    "id" TEXT NOT NULL,
    "ownerAddress" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AllowlistEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AllowlistEntry_ownerAddress_kind_value_key" ON "AllowlistEntry"("ownerAddress", "kind", "value");

-- CreateIndex
CREATE INDEX "AllowlistEntry_ownerAddress_createdAt_idx" ON "AllowlistEntry"("ownerAddress", "createdAt");
