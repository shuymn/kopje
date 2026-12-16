import type { Hono } from "hono";

import { registerAccountRoutes } from "./account";
import { registerAdminRoutes } from "./admin";
import type { Web } from "./context";
import { registerInfoPages } from "./info";
import { registerInteractionRoutes } from "./interaction";
import { registerOAuthPages } from "./oauth";
import { registerPublicPages } from "./public";
import { registerSettingsRoutes } from "./settings";
import { registerSetupRoutes } from "./setup";

export function registerAppRoutes(app: Hono<Web>): void {
  registerAdminRoutes(app);
  registerSetupRoutes(app);
  registerAccountRoutes(app);
  registerSettingsRoutes(app);
  registerOAuthPages(app);
  registerInfoPages(app);
  registerInteractionRoutes(app);
  registerPublicPages(app);
}
