import { Hono } from "hono";
import { createFolder, deleteFolder, deleteMedia, listFolders, listMedia, replaceMedia, updateFolder, updateMediaInfo, uploadMedia } from "../core/media.js";
import { mediaUsage, usedMedia } from "../core/mediausage.js";
import { authorize } from "../core/permissions.js";
import { HttpError } from "../core/types.js";
import { body, type AppEnv } from "./env.js";

/** The media library. Mounted twice: /system/media for the panel, /media for API keys. */
export const mediaRoutes = new Hono<AppEnv>()
  // ?unused=1: only the files no record uses.
  .get("/", async (c) => c.json(await listMedia(c.req.query("folder"), c.req.query("q"), c.req.query("unused") ? await usedMedia() : undefined)))
  // Records this account may not read are counted, not named.
  .get("/:id/usage", async (c) =>
    c.json(
      (await mediaUsage(Number(c.req.param("id")))).map((use) => {
        try {
          const { hidden, filter } = authorize(c.get("ctx"), use.model, "read");
          if (!hidden.includes(use.field) && !filter) return use;
        } catch {
          /* not readable */
        }
        return { model: null, id: null, field: null };
      }),
    ),
  )
  .get("/folders", async (c) => c.json(await listFolders()))
  .post("/folders", async (c) => {
    const b = await body(c);
    return c.json(await createFolder(b.name, b.parentId), 201);
  })
  .patch("/folders/:id", async (c) => c.json(await updateFolder(Number(c.req.param("id")), await body(c))))
  .delete("/folders/:id", async (c) => {
    await deleteFolder(Number(c.req.param("id")));
    return c.json({ ok: true });
  })
  .post("/", async (c) => {
    const form = await c.req.parseBody({ all: true });
    const files = ([] as unknown[]).concat(form.file ?? form["file[]"] ?? []).filter((f): f is File => f instanceof File);
    if (!files.length) throw new HttpError(400, "No file in field 'file'");
    const out: any[] = [];
    for (const f of files) out.push(await uploadMedia(f, typeof form.alt === "string" ? form.alt : undefined, typeof form.folder === "string" ? form.folder : undefined));
    return c.json(out, 201);
  })
  .post("/:id/replace", async (c) => {
    const form = await c.req.parseBody();
    if (!(form.file instanceof File)) throw new HttpError(400, "No file in field 'file'");
    return c.json(await replaceMedia(Number(c.req.param("id")), form.file));
  })
  .patch("/:id", async (c) => c.json(await updateMediaInfo(Number(c.req.param("id")), await body(c))))
  .delete("/:id", async (c) => {
    await deleteMedia(Number(c.req.param("id")));
    return c.json({ ok: true });
  });
