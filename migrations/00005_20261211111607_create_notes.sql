-- Stingray migration 5: 20261211111607_create_notes (development)

CREATE TABLE "notes" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "body" TEXT,
  "owner_id" INTEGER,
  "secret" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT
);
