-- Stingray migration 6: 20261211111607_alter_tags (development)

ALTER TABLE "tags" RENAME COLUMN "label" TO "name";

ALTER TABLE "tags" ADD COLUMN "color" TEXT NOT NULL DEFAULT '#888';

CREATE TABLE IF NOT EXISTS "posts_tags_links" (
  "tags_id" INTEGER NOT NULL REFERENCES "tags"("id") ON DELETE CASCADE,
  "posts_id" INTEGER NOT NULL REFERENCES "posts"("id") ON DELETE CASCADE,
  PRIMARY KEY ("tags_id", "posts_id")
);
