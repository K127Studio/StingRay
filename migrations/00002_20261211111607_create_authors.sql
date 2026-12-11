-- Stingray migration 2: 20261211111607_create_authors (development)

CREATE TABLE "authors" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "name" TEXT NOT NULL,
  "email" TEXT UNIQUE,
  "created_at" TEXT,
  "updated_at" TEXT
);
