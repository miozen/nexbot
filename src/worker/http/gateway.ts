import type { NexBotHonoApp } from "./app";
import type { GatewayRouteOptions } from "./gateway/auth";
import { registerGatewayMediaRoutes } from "./gateway/media";
import { registerGatewayMessageRoutes } from "./gateway/messages";
import { registerGatewayQueryRoutes } from "./gateway/queries";

export function registerGatewayRoutes(
  app: NexBotHonoApp,
  options?: GatewayRouteOptions,
): void {
  registerGatewayMessageRoutes(app, options);
  registerGatewayQueryRoutes(app, options);
  registerGatewayMediaRoutes(app, options);
}
