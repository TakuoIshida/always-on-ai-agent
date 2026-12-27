import type { AdminRoutes } from "../admin/routes";
import { memoryConfig } from "./config";
import type { HistoryView } from "./history";
import {
  checkInstructions,
  type InstructionsView,
  type WriteInstructionsResult,
} from "./instructions";

/** 指示と履歴を持つ側（Agent）への呼び出し。 */
export type MemoryBackend = {
  getHistory(days: number): Promise<HistoryView>;
  getInstructions(): Promise<InstructionsView>;
  setInstructions(text: string): Promise<WriteInstructionsResult>;
};

function rejected(reason: string, status: number): Response {
  return Response.json({ error: reason, maxChars: memoryConfig.instructionsMaxChars }, { status });
}

/** 本文を UTF-8 のテキストとして読む。大きすぎる・UTF-8 でないときは、理由を返す。 */
async function readBody(request: Request): Promise<string | { error: string; status: number }> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > memoryConfig.instructionsMaxBytes) return { error: "too_long", status: 413 };
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > memoryConfig.instructionsMaxBytes) {
    return { error: "too_long", status: 413 };
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { error: "invalid_encoding", status: 400 };
  }
}

/**
 * `?days=` を読む。無ければ既定値。1〜上限の整数（10 進の数字だけ）でなければ null。
 * 同じ名前を 2 つ以上付けた要求も null（どちらを使うかを決めない）。
 */
export function parseHistoryDays(url: URL): number | null {
  const values = url.searchParams.getAll("days");
  if (values.length === 0) return memoryConfig.historyDefaultDays;
  if (values.length > 1 || !/^[1-9]\d?$/.test(values[0]!)) return null;
  const days = Number(values[0]);
  return days <= memoryConfig.historyMaxDays ? days : null;
}

/**
 * 管理用の受け口のうち、指示と履歴の分。認証は handleAdminRequest が先に済ませる。
 * 指示を書き換える経路は、この `PUT /admin/instructions` だけ。
 * - 本文はテキスト（UTF-8）。空にすれば「指示なし」。
 * - 上限を超えた本文は、切り詰めずに 413。入れられない文字は 400。どちらも Agent を呼ばない。
 * - `GET /admin/history?days=7`: 通知と承認の履歴。`days` が 1〜90 の整数でなければ 400（Agent を
 *   呼ばない）。応答の中身はログに出さない。
 */
export function memoryAdminRoutes(backend: MemoryBackend): AdminRoutes {
  return {
    "GET /admin/history": async (request) => {
      const days = parseHistoryDays(new URL(request.url));
      if (days === null) {
        return Response.json(
          {
            error: "invalid_days",
            defaultDays: memoryConfig.historyDefaultDays,
            minDays: 1,
            maxDays: memoryConfig.historyMaxDays,
          },
          { status: 400 },
        );
      }
      return Response.json(await backend.getHistory(days));
    },
    "GET /admin/instructions": async () => Response.json(await backend.getInstructions()),
    "PUT /admin/instructions": async (request) => {
      const body = await readBody(request);
      if (typeof body !== "string") return rejected(body.error, body.status);
      const checked = checkInstructions(body);
      if (!checked.ok) return rejected(checked.reason, checked.reason === "too_long" ? 413 : 400);
      // Agent の側でも同じ確かめをする（保存する場所が、最後に確かめる）。
      const result = await backend.setInstructions(body);
      if (!result.ok) return rejected(result.reason, result.reason === "too_long" ? 413 : 400);
      return Response.json(result);
    },
  };
}
