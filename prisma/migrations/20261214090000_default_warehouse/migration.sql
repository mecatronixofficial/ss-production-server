-- Default warehouse: the one every page opens on.
ALTER TABLE "Warehouse" ADD COLUMN "isDefault" BOOLEAN NOT NULL DEFAULT false;

-- Store items and challans belong to a warehouse.
ALTER TABLE "StoreItem" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "StoreChallan" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "StoreItem" ADD CONSTRAINT "StoreItem_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "StoreChallan" ADD CONSTRAINT "StoreChallan_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "StoreItem_warehouseId_section_idx" ON "StoreItem"("warehouseId", "section");
CREATE INDEX "StoreChallan_warehouseId_section_date_idx" ON "StoreChallan"("warehouseId", "section", "date");

-- Stock already in the store needs a home: make one if there is no warehouse at all.
INSERT INTO "Warehouse" ("id", "code", "name", "active", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, 'WH-MAIN', 'Main warehouse', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "Warehouse")
  AND (EXISTS (SELECT 1 FROM "StoreItem") OR EXISTS (SELECT 1 FROM "StoreChallan"));

-- The first active warehouse (by code) becomes the default.
UPDATE "Warehouse" SET "isDefault" = true
WHERE "id" = (SELECT "id" FROM "Warehouse" ORDER BY "active" DESC, "code" ASC LIMIT 1);

-- Everything already in the store is in the default warehouse.
UPDATE "StoreItem" SET "warehouseId" = (SELECT "id" FROM "Warehouse" WHERE "isDefault") WHERE "warehouseId" IS NULL;
UPDATE "StoreChallan" SET "warehouseId" = (SELECT "id" FROM "Warehouse" WHERE "isDefault") WHERE "warehouseId" IS NULL;
