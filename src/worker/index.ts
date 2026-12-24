import type { WorkerBindings } from "./env";
import { createGatewayTargetExecutor } from "./gateway/dispatcher";
import { createApp } from "./http/app";
import { runScheduledMaintenanceCycle } from "./outbox/scheduler";
import { createDefaultInboundRouter } from "./routing/inboundRouter";

const app = createApp();

export default {
  async fetch(
    request: Request,
    env: WorkerBindings,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  async scheduled(
    _controller: ScheduledController,
    env: WorkerBindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      runScheduledMaintenanceCycle({
        db: env.DB,
        env,
        runKind: "cron",
        inboundProcessor: createDefaultInboundRouter({ env }),
        targetExecutor: env.DB
          ? createGatewayTargetExecutor({ db: env.DB, env })
          : undefined,
      }),
    );
  },
};
