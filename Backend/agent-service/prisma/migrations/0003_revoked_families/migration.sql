-- 0003_revoked_families：持久記錄「授權家族已被撤銷」。
-- 撤銷原本只對既有權杖列做一次性 UPDATE，與進行中的換發權杖並行時，新簽發的權杖會讓家族復活。
-- 不修改既有資料表，也不需要回填（既有的撤銷結果仍留在權杖列的 revokedAt）。

-- CreateTable
CREATE TABLE "OAuthRevokedFamily" (
    "familyId" TEXT NOT NULL,
    "revokedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OAuthRevokedFamily_pkey" PRIMARY KEY ("familyId")
);

-- CreateIndex
CREATE INDEX "OAuthRevokedFamily_revokedAt_idx" ON "OAuthRevokedFamily"("revokedAt");
