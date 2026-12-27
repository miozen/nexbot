import type { NexBotHonoApp } from "../http/app";
import { registerAdminAuthAndOverviewRoutes } from "./routes/authAndOverview";
import { registerAdminBotsAndChatsRoutes } from "./routes/botsAndChats";
import { registerAdminJobsAndSettingsRoutes } from "./routes/jobsAndSettings";
import { registerAdminMessagesAndContactsRoutes } from "./routes/messagesAndContacts";
import { registerAdminNexBridgeRoutes } from "./routes/nexbridge";
import { registerAdminServicesAndRoutes } from "./routes/servicesAndRoutes";
import type { AdminRouteOptions } from "./routes/shared";

export function registerAdminRoutes(
  app: NexBotHonoApp,
  options?: AdminRouteOptions,
): void {
  registerAdminAuthAndOverviewRoutes(app);
  registerAdminBotsAndChatsRoutes(app, options);
  registerAdminServicesAndRoutes(app, options);
  registerAdminMessagesAndContactsRoutes(app, options);
  registerAdminJobsAndSettingsRoutes(app, options);
  registerAdminNexBridgeRoutes(app);
}
