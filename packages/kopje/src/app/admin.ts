import type { Hono } from "hono";

import { type LocalEmoji, localEmojis } from "../core/stored";
import { coreStore } from "../db/core-store";
import { NEW_SHORTCODE } from "../mastodon/emojis";
import { flag, formFields } from "../mastodon/http";
import { EMAIL_SHAPE, NEW_USERNAME } from "../mastodon/types";
import { deleteStored, storeImage, uploadOf } from "../mastodon/uploads";
import { safeFetch } from "../platform/safe-fetch";
import { verifyAccessClaims } from "../security/access-jwt";
import { exportBackup, importBackup } from "./backup";

const EMOJI_BYTES = 256 * 1024;

// /admin/*, the admin CLI's endpoints: behind the Access application of their own, whose assertion must name the
// admin or the configured service token. The instance's custom emojis are kept in its configuration, each image in
// R2.
export function registerAdminRoutes(app: Hono<{ Bindings: Env }>): void {
  app.use("/admin/*", async (c, next) => {
    const { config, admin } = await coreStore(c.env).instance();
    const claims = await verifyAccessClaims(
      c.req.header("cf-access-jwt-assertion"),
      { teamDomain: config.access_team_domain ?? "", aud: config.access_admin_aud ?? "" },
      { fetch: safeFetch, now: Date.now },
    );
    const allowed =
      admin !== null &&
      claims.ok &&
      ((claims.email !== null && claims.email.toLowerCase() === admin.email) ||
        (claims.commonName !== null && claims.commonName === config.service_token_client_id));
    return allowed ? next() : c.json({ error: "Forbidden" }, 403);
  });

  app.get("/admin/health", async (c) => c.json(await coreStore(c.env).health()));

  app.get("/admin/export", exportBackup);
  app.post("/admin/import", importBackup);

  app.get("/admin/invitations", async (c) => c.json((await coreStore(c.env).invitations()).invitations));

  app.post("/admin/invitations", async (c) => {
    const form = await formFields(c);
    const email = (form.email ?? "").trim().toLowerCase();
    const username = (form.username ?? "").trim();
    if (!EMAIL_SHAPE.test(email) || !NEW_USERNAME.test(username)) {
      return c.json({ error: "An invitation needs an email and a username of letters, digits or underscores" }, 422);
    }
    const { ok } = await coreStore(c.env).invitations({ add: { email, username } });
    return ok ? c.json({ email, username }, 201) : c.json({ error: "The email or username is already taken" }, 409);
  });

  app.delete("/admin/invitations/:email", async (c) => {
    await coreStore(c.env).invitations({ remove: c.req.param("email").toLowerCase() });
    return c.body(null, 204);
  });

  app.get("/admin/emojis", async (c) => c.json(localEmojis((await coreStore(c.env).instance()).config)));

  app.post("/admin/emojis", async (c) => {
    const form = await formFields(c);
    const shortcode = (form.shortcode ?? "").trim();
    const file = await uploadOf(c, "file");
    if (!NEW_SHORTCODE.test(shortcode) || file === null || file.size > EMOJI_BYTES) {
      const needs = "a shortcode of 2 to 30 letters, digits or underscores and an image of up to 256 KiB";
      return c.json({ error: `An emoji needs ${needs}` }, 422);
    }
    const store = coreStore(c.env);
    if (localEmojis((await store.instance()).config).some((emoji) => emoji.shortcode === shortcode)) {
      return c.json({ error: "The shortcode is already taken" }, 409);
    }
    const stored = await storeImage(c.env, file, "full");
    if ("error" in stored) {
      return c.json({ error: `File ${stored.error}` }, 422);
    }
    const emoji: LocalEmoji = {
      shortcode,
      storage_key: stored.key,
      category: form.category?.trim() || null,
      visible_in_picker: form.visible_in_picker === undefined || flag(form.visible_in_picker),
    };
    if ((await store.saveInstance({}, { add: emoji })) === null) {
      await deleteStored(c.env, [stored.key]);
      return c.json({ error: "The shortcode is already taken" }, 409);
    }
    return c.json(emoji, 201);
  });

  app.delete("/admin/emojis/:shortcode", async (c) => {
    const removedKey = await coreStore(c.env).saveInstance({}, { remove: c.req.param("shortcode") });
    if (removedKey !== null) {
      await deleteStored(c.env, [removedKey]);
    }
    return c.body(null, 204);
  });
}
