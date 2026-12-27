import { logEvent } from "../log";
import type { PatrolStep } from "../patrol/run";
import { type InboxConfig, inboxConfig } from "./config";
import { type InboxHandlers, inboxHandlers } from "./handlers";
import { InboxDeferError } from "./defer";
import { claimEvent, deferEvent, finishEvent, listRunnable } from "./store";

/**
 * この isolate でいま処理している出来事の ID。
 * 処理が期限（leaseMs）より長引いても、同じ isolate の別の巡回が取り直さないために持つ。
 * isolate が落ちれば消えるので、落ちた出来事の再開は妨げない。
 */
const inFlightByStorage = new WeakMap<DurableObjectStorage, Set<number>>();

function inFlightFor(storage: DurableObjectStorage): Set<number> {
  let ids = inFlightByStorage.get(storage);
  if (!ids) {
    ids = new Set();
    inFlightByStorage.set(storage, ids);
  }
  return ids;
}

/**
 * 例外の種類だけを返す。name に本文を入れた例外でも中身が出ないよう、
 * 識別子の形（英数字と _、64 文字まで）でなければ "Error" にする。
 */
export function safeErrorName(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : "Error";
}

/**
 * 受信箱の未処理と、期限が過ぎた「処理中」を、古い順に 1 件ずつ処理する PatrolStep を作る。
 * 巡回が並行に 2 本走っても、出来事 1 件を処理するのは片方だけ（claimEvent）。
 * ログには ID・種類・状態・例外の種類だけを出す。
 */
export function createInboxStep(
  handlers: InboxHandlers,
  config: InboxConfig = inboxConfig,
): PatrolStep {
  return {
    name: "inbox",
    async run(patrolContext) {
      // 処理が書き込む印（llmUnavailable・llmResponded）を、この 1 回の中だけに留める。
      const context = { ...patrolContext };
      const startedAt = Date.now();
      const sql = context.storage.sql;
      const inFlight = inFlightFor(context.storage);
      const candidates = listRunnable(
        sql,
        Object.keys(handlers),
        startedAt,
        config.maxEventsPerRun,
      );
      if (candidates.length === 0) return;

      const counts = { done: 0, retry: 0, deferred: 0, failed: 0, skipped: 0 };
      for (const candidate of candidates) {
        if (Date.now() - startedAt >= config.timeBudgetMs) break;
        const handler = handlers[candidate.type];
        if (!handler || inFlight.has(candidate.id)) {
          counts.skipped += 1;
          continue;
        }

        const claim = claimEvent(sql, candidate.id, Date.now(), config.leaseMs, config.maxAttempts);
        if (claim.kind === "taken") {
          counts.skipped += 1;
          continue;
        }
        if (claim.kind === "exhausted" || claim.kind === "expired") {
          counts.failed += 1;
          logEvent("inbox_event", {
            id: candidate.id,
            type: candidate.type,
            status: "failed",
            attempts: claim.attempts,
            error: claim.kind === "exhausted" ? "AttemptsExhausted" : "DeferExpired",
          });
          continue;
        }

        // ここから finally まで、has() の確認と add() の間に await は無い。
        const { event } = claim;
        inFlight.add(event.id);
        let errorName: string | null = null;
        let deferUntilMs: number | null = null;
        let deferTried = false;
        try {
          await handler(event, context);
        } catch (error) {
          errorName = safeErrorName(error);
          if (error instanceof InboxDeferError) {
            deferUntilMs = error.untilMs;
            deferTried = error.tried;
          }
        } finally {
          inFlight.delete(event.id);
        }

        if (errorName !== null && deferUntilMs !== null) {
          // 回数に数えずに次の巡回へ回す。期限を過ぎていたら「失敗」。
          const deferred = deferEvent(sql, event, Date.now(), deferUntilMs, errorName, deferTried);
          if (deferred === "deferred") counts.deferred += 1;
          else if (deferred === "expired") counts.failed += 1;
          else counts.skipped += 1;
          logEvent("inbox_event", {
            id: event.id,
            type: event.type,
            status: deferred === "expired" ? "failed" : deferred,
            attempts: deferred === "deferred" ? event.attempts - 1 : event.attempts,
            ...(deferred === "superseded"
              ? {}
              : { error: deferred === "expired" ? "DeferExpired" : errorName }),
          });
          continue;
        }

        const status =
          errorName === null ? "done" : event.attempts >= config.maxAttempts ? "failed" : "pending";
        const written = finishEvent(sql, event, status, Date.now(), errorName);
        if (!written) {
          // 取り直されていた。結果は取り直した側が書く。
          counts.skipped += 1;
          logEvent("inbox_event", {
            id: event.id,
            type: event.type,
            status: "superseded",
            attempts: event.attempts,
          });
          continue;
        }
        if (status === "done") counts.done += 1;
        else if (status === "failed") counts.failed += 1;
        else counts.retry += 1;
        logEvent("inbox_event", {
          id: event.id,
          type: event.type,
          status,
          attempts: event.attempts,
          ...(errorName === null ? {} : { error: errorName }),
        });
      }

      logEvent("inbox", {
        picked: candidates.length,
        ...counts,
        durationMs: Date.now() - startedAt,
      });
    },
  };
}

/** 巡回に入れる受信箱の処理。 */
export const inboxStep: PatrolStep = createInboxStep(inboxHandlers);
