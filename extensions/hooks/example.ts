/**
 * Lifecycle hooks. Each file in extensions/hooks default-exports one module or an array.
 * before* hooks are blocking: throw to abort (the message becomes the HTTP error), or return
 * a new object to replace data/query. after* hooks run in the background after the response.
 */
import type { HookModule } from "../../server/src/core/hooks.js";
import { HttpError } from "../../server/src/core/types.js";

const slugify = (s: string) =>
  s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const hooks: HookModule[] = [
  {
    // Runs for every model: normalises a `slug` field from `title` when the model has both.
    model: "*",
    beforeCreate({ model, data }) {
      const hasSlug = model.fields.some((f) => f.name === "slug");
      if (hasSlug && data && !data.slug && typeof data.title === "string") data.slug = slugify(data.title);
    },
    afterCreate({ model, id, ctx }) {
      if (process.env.STINGRAY_LOG_HOOKS) console.log(`[hook] ${model.name} #${id} created by ${ctx.user?.email ?? ctx.kind}`);
    },
  },
  {
    model: "posts",
    beforeUpdate({ data, previous }) {
      if (previous?.status === "archived" && data?.status === "draft") throw new HttpError(422, "An archived post cannot go back to draft");
    },
  },
];

export default hooks;
