-- Stingray migration 12: 20261211134439_alter_posts (development)

CREATE INDEX IF NOT EXISTS "idx_posts_author_id" ON "posts"("author_id");

CREATE INDEX IF NOT EXISTS "idx_posts_deleted_at" ON "posts"("deleted_at");

CREATE TABLE IF NOT EXISTS "posts_tags_links" (
  "posts_id" INTEGER NOT NULL REFERENCES "posts"("id") ON DELETE CASCADE,
  "tags_id" INTEGER NOT NULL REFERENCES "tags"("id") ON DELETE CASCADE,
  PRIMARY KEY ("posts_id", "tags_id")
);
