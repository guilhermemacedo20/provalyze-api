-- AlterTable
ALTER TABLE "PasswordResetToken" ADD COLUMN     "sendCount" INTEGER NOT NULL DEFAULT 0;
