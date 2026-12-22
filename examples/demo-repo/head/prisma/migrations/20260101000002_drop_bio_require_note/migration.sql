-- DropColumn
ALTER TABLE "User" DROP COLUMN "bio";

-- SetNotNull
ALTER TABLE "Order" ALTER COLUMN "note" SET NOT NULL;
