import type { Hono } from "hono";

import { coreStore } from "../db/core-store";
import { formFields } from "../mastodon/http";
import { EMAIL_SHAPE, NEW_USERNAME } from "../mastodon/types";
import { safeFetch } from "../platform/safe-fetch";
import { verifyAccessClaims } from "../security/access-jwt";

// /admin/*, the admin CLI's endpoints: behind the Access application of their own, whose assertion must name the
// admin or the configured service token.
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
}
