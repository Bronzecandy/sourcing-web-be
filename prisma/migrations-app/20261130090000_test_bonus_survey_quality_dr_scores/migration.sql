-- AlterTable
ALTER TABLE "TesterGenreScore"
    ADD COLUMN "surveyScore" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "testHours" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN "testCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "testSecondaryCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "testBonus" INTEGER NOT NULL DEFAULT 0;

UPDATE "TesterGenreScore" SET "surveyScore" = "finalScore";

-- AlterTable
ALTER TABLE "TestAssignment"
    ADD COLUMN "surveyStartedAt" TIMESTAMPTZ(6),
    ADD COLUMN "surveyActiveSeconds" INTEGER;

-- AlterTable
ALTER TABLE "DeepResearchRun"
    ADD COLUMN "researchScore" DOUBLE PRECISION,
    ADD COLUMN "overallScore" DOUBLE PRECISION,
    ADD COLUMN "scores" JSONB;
