import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** S3/R2 adapter against a tiny fake S3: multipart upload of a big file, streamed download. */
test("S3 adapter: multipart upload and streamed download", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-s3-"));
  // media.ts opens the database on import: point it at a throwaway one.
  process.env.STINGRAY_DB = join(dir, "test.db");
  const { S3Adapter } = await import("../src/core/media.js");

  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, Map<number, Buffer>>();
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    assert.match(String(req.headers.authorization), /^AWS4-HMAC-SHA256 Credential=AK\//);
    seen.push(`${req.method} ${[...url.searchParams.keys()].join(",")}`);
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      uploads.set("u1", new Map());
      return res.end("<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>");
    }
    if (req.method === "PUT" && url.searchParams.has("partNumber")) {
      uploads.get(url.searchParams.get("uploadId")!)!.set(Number(url.searchParams.get("partNumber")), body);
      res.setHeader("etag", `"etag-${url.searchParams.get("partNumber")}"`);
      return res.end();
    }
    if (req.method === "POST" && url.searchParams.has("uploadId")) {
      const parts = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"etag-(\d+)"<\/ETag>/g)].map((m) => Number(m[1]));
      const stored = uploads.get(url.searchParams.get("uploadId")!)!;
      objects.set(key, Buffer.concat(parts.map((n) => stored.get(n)!)));
      return res.end("<CompleteMultipartUploadResult/>");
    }
    if (req.method === "PUT") {
      objects.set(key, body);
      return res.end();
    }
    if (req.method === "GET") {
      const o = objects.get(key);
      if (!o) return (res.statusCode = 404), res.end();
      return res.end(o);
    }
    res.statusCode = 400;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as any).port;
  try {
    const s3 = new S3Adapter("s3", { endpoint: `http://127.0.0.1:${port}`, region: "auto", bucket: "bucket", accessKeyId: "AK", secretAccessKey: "SK" });
    const big = Buffer.alloc(40 * 1024 * 1024 + 123);
    for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) % 256;
    const file = join(dir, "big.bin");
    writeFileSync(file, big);
    await s3.putFile("backups/big.bin", file, "application/gzip");
    assert.deepEqual(seen, ["POST uploads", "PUT partNumber,uploadId", "PUT partNumber,uploadId", "PUT partNumber,uploadId", "POST uploadId"]);
    assert.ok(objects.get("backups/big.bin")!.equals(big), "parts reassembled in order");

    const out = join(dir, "out.bin");
    await s3.getToFile("backups/big.bin", out);
    assert.ok(readFileSync(out).equals(big));

    // Small files go up in one PUT.
    writeFileSync(join(dir, "small.bin"), "hello");
    await s3.putFile("backups/small.bin", join(dir, "small.bin"), "text/plain");
    assert.equal(objects.get("backups/small.bin")!.toString(), "hello");
  } finally {
    server.close();
    await (await import("../src/lib/db/index.js")).database.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
