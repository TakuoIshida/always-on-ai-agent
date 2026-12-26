import type { AdminRoutes } from "../admin/routes";
import { memoryConfig } from "./config";
import {
  checkInstructions,
  type InstructionsView,
  type WriteInstructionsResult,
} from "./instructions";

/** 指示を持つ側（Agent）への呼び出し。 */
export type MemoryBackend = {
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
 * 管理用の受け口のうち、指示の分。認証は handleAdminRequest が先に済ませる。
 * 指示を書き換える経路は、この `PUT /admin/instructions` だけ。
 * - 本文はテキスト（UTF-8）。空にすれば「指示なし」。
 * - 上限を超えた本文は、切り詰めずに 413。入れられない文字は 400。どちらも Agent を呼ばない。
 */
export function memoryAdminRoutes(backend: MemoryBackend): AdminRoutes {
  return {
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
