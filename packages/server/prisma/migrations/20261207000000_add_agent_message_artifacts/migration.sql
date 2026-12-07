-- CreateTable
CREATE TABLE "AgentMessageArtifact" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "sourcePath" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentMessageArtifact_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentMessageArtifact_sessionId_messageId_sourcePath_key" ON "AgentMessageArtifact"("sessionId", "messageId", "sourcePath");

-- CreateIndex
CREATE INDEX "AgentMessageArtifact_sessionId_idx" ON "AgentMessageArtifact"("sessionId");
