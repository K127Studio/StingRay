-- Stingray migration 4: 20261211111607_create_posts (development)

CREATE TABLE "posts" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "title" TEXT NOT NULL,
  "slug" TEXT UNIQUE,
  "status" TEXT DEFAULT 'draft' CHECK ("status" IS NULL OR "status" IN ('draft', 'published', 'archived')),
  "views" INTEGER DEFAULT 0,
  "featured" INTEGER DEFAULT 0 CHECK ("featured" IS NULL OR "featured" IN (0, 1)),
  "seo" TEXT,
  "author_id" INTEGER REFERENCES "authors"("id") ON DELETE SET NULL,
  "created_at" TEXT,
  "updated_at" TEXT,
  "deleted_at" TEXT
);

CREATE INDEX IF NOT EXISTS "idx_posts_author_id" ON "posts"("author_id");

CREATE INDEX IF NOT EXISTS "idx_posts_deleted_at" ON "posts"("deleted_at");

CREATE TABLE IF NOT EXISTS "posts_tags_links" (
  "posts_id" INTEGER NOT NULL REFERENCES "posts"("id") ON DELETE CASCADE,
  "tags_id" INTEGER NOT NULL REFERENCES "tags"("id") ON DELETE CASCADE,
  PRIMARY KEY ("posts_id", "tags_id")
);
