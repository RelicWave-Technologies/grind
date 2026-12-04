-- Early log-out requests mirrored from Lark's "Early Log-Out Request" approval.
-- An approved one judges its day on the lower early log-out minimums.
CREATE TABLE "EarlyLogoutRequest" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "LeaveRequestStatus" NOT NULL DEFAULT 'PENDING',
    "appliedAt" TIMESTAMP(3),
    "larkInstanceCode" TEXT NOT NULL,
    "larkApprovalCode" TEXT,
    "larkSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EarlyLogoutRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EarlyLogoutRequest_larkInstanceCode_key" ON "EarlyLogoutRequest"("larkInstanceCode");
CREATE INDEX "EarlyLogoutRequest_workspaceId_date_idx" ON "EarlyLogoutRequest"("workspaceId", "date");
CREATE INDEX "EarlyLogoutRequest_userId_status_idx" ON "EarlyLogoutRequest"("userId", "status");

ALTER TABLE "EarlyLogoutRequest" ADD CONSTRAINT "EarlyLogoutRequest_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EarlyLogoutRequest" ADD CONSTRAINT "EarlyLogoutRequest_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
