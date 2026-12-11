-- Stingray migration 3: 20261211111607_create_tags (development)

CREATE TABLE "tags" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "label" TEXT NOT NULL UNIQUE,
  "created_at" TEXT,
  "updated_at" TEXT
);
