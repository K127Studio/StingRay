/**
 * The Worker side of a Stingray that runs in a Cloudflare Container: the container has no bindings, so it asks the Worker
 * for D1 and R2 over its own private network. No keys to make, none to lose.
 *
 *   STINGRAY_DB=d1+http://d1.stingray      → d1Handler(env.DB)
 *   storage endpoint http://r2.stingray    → r2Handler({ "my-bucket": env.MEDIA })
 *
 * Whoever reaches these handlers can do anything with the database and the buckets: never put them on a public route
 * without `token`. Nothing of Node in here.
 */
interface D1Like {
  prepare(sql: string): { bind(...values: unknown[]): any };
  batch(statements: any[]): Promise<{ results?: unknown[] }[]>;
}
interface R2Like {
  get(key: string): Promise<{ body: ReadableStream; size: number; httpEtag: string; httpMetadata?: { contentType?: string } } | null>;
  put(key: string, body: any, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(key: string): Promise<void>;
  createMultipartUpload(key: string, options?: { httpMetadata?: { contentType?: string } }): Promise<{ uploadId: string }>;
  resumeMultipartUpload(key: string, uploadId: string): {
    uploadPart(part: number, body: any): Promise<{ etag: string }>;
    complete(parts: { partNumber: number; etag: string }[]): Promise<unknown>;
    abort(): Promise<void>;
  };
}

/** Errors of SQLite: the batch was undone. Anything else may have been done or not. */
const REFUSED = /SQLITE_|constraint failed|syntax error|no such (table|column)|too many|too big|too long|D1_TYPE_ERROR/i;
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export function d1Handler(db: D1Like, { token }: { token?: string } = {}) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
    if (token !== undefined && (!token || request.headers.get("authorization") !== `Bearer ${token}`)) return Response.json({ error: "Wrong token" }, { status: 401 });
    const { statements } = (await request.json()) as { statements: { sql: string; params?: any[] }[] };
    try {
      const results = await db.batch(
        statements.map(({ sql, params = [] }) => {
          const ready = db.prepare(sql) as any;
          return params.length ? ready.bind(...params.map((p) => (p && typeof p === "object" ? fromBase64(p.base64) : p))) : ready;
        }),
      );
      return Response.json({ results: results.map((r) => r.results ?? []) });
    } catch (error) {
      const message = (error as Error).message;
      return Response.json({ error: message }, { status: REFUSED.test(message) ? 422 : 503 });
    }
  };
}

const xml = (body: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { headers: { "content-type": "application/xml" } });

/** What Stingray uses of S3, on buckets of the Worker: http://r2.stingray/<bucket>/<key>. */
export function r2Handler(buckets: Record<string, R2Like>) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const [name, ...rest] = url.pathname.slice(1).split("/").map(decodeURIComponent);
    const bucket = Object.hasOwn(buckets, name) ? buckets[name] : undefined;
    const key = rest.join("/");
    if (!bucket || !key) return new Response(bucket ? "No key" : `No bucket "${name}"`, { status: 404 });
    const httpMetadata = { contentType: request.headers.get("content-type") ?? "application/octet-stream" };
    const uploadId = url.searchParams.get("uploadId");
    // The length is known: R2 wants it, and a stream alone does not say it.
    const body = async () => request.arrayBuffer();
    try {
      switch (request.method) {
        case "GET": {
          const object = await bucket.get(key);
          if (!object) return new Response("Not found", { status: 404 });
          return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "content-length": String(object.size), etag: object.httpEtag } });
        }
        case "PUT": {
          if (!uploadId) {
            await bucket.put(key, await body(), { httpMetadata });
            return new Response(null);
          }
          const part = await bucket.resumeMultipartUpload(key, uploadId).uploadPart(Number(url.searchParams.get("partNumber")), await body());
          return new Response(null, { headers: { etag: part.etag } });
        }
        case "POST": {
          if (!uploadId) return xml(`<InitiateMultipartUploadResult><UploadId>${(await bucket.createMultipartUpload(key, { httpMetadata })).uploadId}</UploadId></InitiateMultipartUploadResult>`);
          const parts = [...(await request.text()).matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag>/g)].map(([, n, etag]) => ({ partNumber: Number(n), etag }));
          await bucket.resumeMultipartUpload(key, uploadId).complete(parts);
          return xml("<CompleteMultipartUploadResult/>");
        }
        case "DELETE":
          if (uploadId) await bucket.resumeMultipartUpload(key, uploadId).abort();
          else await bucket.delete(key);
          return new Response(null, { status: 204 });
        default:
          return new Response("Method not allowed", { status: 405 });
      }
    } catch (error) {
      return new Response((error as Error).message, { status: 502 });
    }
  };
}
