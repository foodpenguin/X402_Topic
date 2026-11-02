-- Exit 的挑戰改為可釋放（FIX_PLAN C-1／C-2）：只新增有預設值的欄位，既有列不受影響。
--   ExitRequest.outstandingChallenged：仍有效的被挑戰上限總和，鏡像 ExitManager 的 ExitChallengeRecorded（增加）
--   與 ChallengeReleased（減少）。claimable 改為 amount − outstandingChallenged（下限 0），僅供顯示；
--   實際放款 = min(amount, 可用餘額 − outstandingChallenged)，以鏈上為準。
--   舊部署（沒有這兩個事件）的列維持 0；舊語意下 claimable 已由 ExitChallenged 扣減，數字不變。

-- AlterTable
ALTER TABLE "ExitRequest" ADD COLUMN "outstandingChallenged" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "ExitRequest" ADD CONSTRAINT "ExitRequest_outstandingChallenged_nonneg" CHECK ("outstandingChallenged" >= 0);
