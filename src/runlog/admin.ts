import type { AdminRoutes } from "../admin/routes";
import type { PauseState } from "./control";
import type { StatusReport } from "./status";

/** 記録と停止スイッチを持つ側（Agent）への呼び出し。 */
export type RunlogBackend = {
  status(): Promise<StatusReport>;
  setPaused(paused: boolean): Promise<PauseState>;
};

/** 管理用の受け口のうち、記録と停止の分。認証は handleAdminRequest が先に済ませる。 */
export function runlogAdminRoutes(backend: RunlogBackend): AdminRoutes {
  return {
    "GET /admin/status": async () => Response.json(await backend.status()),
    "POST /admin/pause": async () => Response.json(await backend.setPaused(true)),
    "POST /admin/resume": async () => Response.json(await backend.setPaused(false)),
  };
}
