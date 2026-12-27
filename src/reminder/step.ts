import { getActiveJudgment, listActiveNotifyJudgments } from "../judge/store";
import { logEvent } from "../log";
import { findNotified } from "../memory/history";
import {
  hasNotification,
  isWithdrawn,
  listPendingNotifications,
  withdrawNotification,
} from "../outbox/outbox";
import type { PatrolStep } from "../patrol/run";
import { readReminderConfig } from "./config";
import { dueInboxStep, enqueueDue, hasDueEvent, isDueEventSettled } from "./deliver";
import { queueReminder } from "./handler";
import { planReminder } from "./time";
import {
  type ReminderPayload,
  readReminderOutboxKey,
  readReminderPayload,
  reminderKey,
  reminderOutboxKey,
} from "./types";

/**
 * 時刻を過ぎた判定に、送る通知が 1 件も無いか。
 * `reminder.due` は処理済みなのに、いまの版の通知の行が無く、同じ内容の通知（送れた・送信中・
 * 送信待ち）も無い状態。版だけが変わって通知を貯めなかった（already_notified）あとで、前の版の通知が
 * 送り直しの上限で `failed` になると、こうなる。受信箱は同じ出来事を二度と入れないので、ここで拾う。
 * いまの版の行が取り下げ済み（`expired`・理由 `withdrawn`）のときも、同じに拾う。送る前に予定が消えて
 * 取り下げたあと、同じ版のまま戻った予定。取り下げの理由（消えた・「黙る」・timing の変更）は見分けない。
 * ここへ来るのは、いまの判定が有効な「知らせる」で、版と timing がその行と同じときだけ。
 * ふだんは、いまの版の行か、同じ内容の通知があるので、索引を 1〜2 回読んで終わる（書かない）。
 */
function notificationLost(sql: SqlStorage, payload: ReminderPayload): boolean {
  const key = reminderOutboxKey(payload);
  // いまの版の行が「取り下げ」のときも、送る通知が無い（消えて、同じ版のまま戻った予定）。
  // 送れた行・送信中・送信待ち・失敗の行・予定が始まって終えた行は、いままでどおり数えない。
  if (hasNotification(sql, key) && !isWithdrawn(sql, key)) return false;
  const subject = { eventId: payload.eventId, startsAt: payload.startsAt, timing: payload.timing };
  return findNotified(sql, subject, key) === undefined;
}

/**
 * 1 回の突き合わせで見る判定の上限。開始の早い順に読むので、超えた分は遠い予定。
 * 先読み 7 日で「知らせる」が 200 件を超えるカレンダーは想定していない（判定の枠は約 379 件/日）。
 */
export const RECONCILE_LIMIT = 200;

/** 夕方の時刻の設定が読めない。巡回の記録に、この step の失敗として残す。 */
export class ReminderConfigError extends Error {
  override name = "ReminderConfigError";
}

/**
 * 送信箱で送信待ちのまま、判定が変わった通知を取り下げる（夜間や 1 日の上限で持ち越した分）。
 * 予定が変わった・消えた・「黙る」になったあとに、古い版の通知を送らないため。
 * 版だけが変わった予定（開始時刻と timing が同じ）の通知は、取り下げない。同じ内容の通知なので、
 * 新しい版では貯め直さず、この通知をそのまま送る（handleReminderDue の `findNotified` と対になる。
 * ここで取り下げると、どちらの版でも通知されなくなる）。
 * 読むのは送信待ちの通知だけ（索引 outbox_status）。
 */
function withdrawStale(sql: SqlStorage, nowMs: number): number {
  let withdrawn = 0;
  for (const pending of listPendingNotifications(sql)) {
    const target = readReminderOutboxKey(pending.dedupeKey);
    if (target === null) continue;
    const judgment = getActiveJudgment(sql, target.eventId);
    const current =
      judgment?.decision === "notify" &&
      judgment.timing === target.timing &&
      (judgment.eventVersion === target.eventVersion ||
        judgment.startsAt === pending.eventStartsAt);
    if (!current && withdrawNotification(sql, pending.id, nowMs)) withdrawn += 1;
  }
  return withdrawn;
}

/**
 * 巡回のたびに、判定と予約を突き合わせる PatrolStep を作る。受信箱（判定）のあと、送信箱の前に置く。
 *
 * 1. 有効な「知らせる」の判定（まだ始まっていない予定だけ）から、あるべき予約を決める。
 * 2. 通知の時刻を過ぎた判定は、受信箱に `reminder.due` を入れ、その場で処理する
 *    （送信は、同じ巡回の送信箱）。判定が遅れた・callback が動かなかった・停止していた、を拾う。
 *    すでに受信箱にある分は入れない（通知は 1 件）。未処理のまま残った分も、ここで処理する。
 *    3・4 より先に行う（予約の書き換えが失敗しても、通知は遅らせない）。
 * 3. あるべき予約に無い予約（予定の変更・削除・「黙る」・時刻の変更・重複）を取り消す。
 * 4. 予約の無い判定を予約する。
 * 5. 送信箱で送信待ちのまま、判定が変わった通知を取り下げる。
 *
 * 読むのは、まだ始まっていない「知らせる」の判定（索引 judgments_notify）・SDK の予約・
 * 送信待ちの通知だけ。
 * 終わった予定・取り消した判定は読まない。変化が無ければ、何も書かない。
 *
 * 並行に 2 本走っても壊れない: 予約は同じ payload を 1 件にまとめ（idempotent）、重複は次の回が
 * 取り消す。重複した予約が両方動いても、受信箱と送信箱の dedupeKey で通知は 1 件。
 */
export function createReminderStep(options: { limit?: number } = {}): PatrolStep {
  const limit = options.limit ?? RECONCILE_LIMIT;
  return {
    name: "reminder",
    async run(context) {
      const sql = context.storage.sql;
      const config = readReminderConfig(context.env);
      const eveningHour = config.kind === "ok" ? config.eveningHour : null;

      // 予約の一覧を先に読む。このあと、時刻を過ぎた分を受信箱に入れるまでは同期で進める。
      const existing = context.reminders ? await context.reminders.list() : null;
      // 巡回の開始時刻でなく、ここが動く時点の実時刻で見る（前段の判定が長引きうる）。
      const nowMs = Date.now();
      const judgments = listActiveNotifyJudgments(sql, { startsAfterMs: nowMs, limit });
      // 上限で切れたとき、読んでいない（もっと遠い）予定の予約には触らない。
      const horizon =
        judgments.length >= limit ? (judgments.at(-1)?.startsAt ?? Infinity) : Infinity;

      const desired = new Map<string, ReminderPayload>();
      const counts = {
        due: 0,
        requeued: 0,
        scheduled: 0,
        cancelled: 0,
        unscheduled: 0,
        withdrawn: 0,
      };
      counts.withdrawn = withdrawStale(sql, nowMs);
      for (const judgment of judgments) {
        if (judgment.timing === null) continue;
        const plan = planReminder(judgment, nowMs, eveningHour);
        if (plan.kind === "none") {
          if (plan.reason === "no_evening_hour") counts.unscheduled += 1;
          continue;
        }
        const payload: ReminderPayload = {
          eventId: judgment.eventId,
          eventVersion: judgment.eventVersion,
          timing: judgment.timing,
          at: plan.at,
          startsAt: judgment.startsAt,
        };
        if (plan.kind === "schedule") {
          desired.set(reminderKey(payload), payload);
        } else if (!hasDueEvent(sql, payload)) {
          enqueueDue(context.storage, payload);
          counts.due += 1;
        } else if (notificationLost(sql, payload) && isDueEventSettled(sql, payload)) {
          // いまの版で貯め直す（取り下げた行は、送信待ちに戻す）。確かめてから貯めるまで await は
          // 無いので、並行に動いても 1 件。貯めた行が失敗で終われば、いまの版の行が残るので、繰り返さない。
          // 未処理・処理中の `reminder.due` は、貯め直しでない（下の dueInboxStep か、取った側が貯める）。
          // 数えるのは、実際に行を足した・戻したときだけ。
          if (queueReminder(context.storage, payload)) counts.requeued += 1;
        }
      }

      // 時刻を過ぎた分を、送信箱（次の step）の前に処理する。予約の書き換えより先に流す
      // （書き換えが失敗しても、通知は遅らせない）。前の回に処理されずに残った reminder.due も、
      // ここで拾う。読むのは未処理・処理中の索引だけで、無ければ何も書かない。
      await dueInboxStep.run(context);

      if (context.reminders && existing) {
        const kept = new Set<string>();
        for (const schedule of existing) {
          const payload = readReminderPayload(schedule.payload);
          if (payload && payload.startsAt > horizon) continue;
          const key = payload === null ? null : reminderKey(payload);
          const wanted = key === null ? undefined : desired.get(key);
          if (key !== null && wanted?.at === payload?.at && !kept.has(key)) {
            kept.add(key);
            continue;
          }
          await context.reminders.cancel(schedule.id);
          counts.cancelled += 1;
        }
        for (const [key, payload] of desired) {
          if (kept.has(key)) continue;
          await context.reminders.set(payload);
          counts.scheduled += 1;
        }
      }

      const changed = Object.values(counts).some((count) => count > 0);
      if (changed || config.kind !== "ok") {
        logEvent("reminder_sync", {
          active: judgments.length,
          ...counts,
          ...(config.kind === "ok" ? {} : { config: config.reason }),
        });
      }
      if (config.kind !== "ok") throw new ReminderConfigError();
    },
  };
}

/** 巡回に入れる、通知の予約の突き合わせ。 */
export const reminderStep: PatrolStep = createReminderStep();
