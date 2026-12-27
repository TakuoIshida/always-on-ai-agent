import { APPROVAL_RESPONDED } from "../approval/respond";
import { CALENDAR_EVENT_CHANGED } from "../calendar/types";
import { judgeEventBounds } from "../judge/time";
import { REMINDER_DUE, readReminderPayload } from "../reminder/types";

/**
 * 受信箱の済んだ行・登録した準備タスク・判定を、保存期間（90 日）で消す。pruneHistory（history.ts）から呼ぶ。
 * 受信箱と準備タスクは、予定名か準備タスクの案を持つ（受信箱の payload・prep_tasks.items）。
 * 判定は予定名も案も持たないが、予定 1 件につき 1 行が残り続けるので消す。
 * 条件は送信箱・提案と同じ: 記録してから 90 日を過ぎ、予定がすでに始まっている行だけ。
 *
 * 消しても、通知は繰り返さない:
 * - 同じ出来事がもう一度入るのは、始まった予定だけ（消すのが、始まった予定の行だけなので）。
 *   判定は始まった予定に LLM を呼ばず、通知の処理は始まった予定に何も貯めない。
 * - 受信箱の ID は AUTOINCREMENT で、消しても使い回さない。判定の行が持つ「最後に書いた出来事の ID」
 *   との大小は、消したあとも崩れない（判定の行を消したときの扱いは、pruneJudgments）。
 * - 承認の返答は、提案の状態（返答済み・無し）で 2 回目を拒む。受信箱の行に頼らない。
 */

function field(payload: unknown, name: string): unknown {
  return typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)[name]
    : undefined;
}

/**
 * 受信箱の出来事が指す予定の、開始時刻（UNIX ミリ秒）。引けなければ null。
 * - calendar.event_changed: payload の start（判定と同じ数え方。終日は日本時間の 0 時）。
 * - reminder.due: payload の startsAt。
 * - approval.responded: 提案の開始時刻。提案がもう無ければ null（提案は、始まった予定の分だけ消える）。
 * payload は外から来た値を含む。形を確かめるだけで、ログに出さない。
 */
function inboxEventStart(sql: SqlStorage, type: string, rawPayload: string): number | null {
  let payload: unknown;
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  if (type === CALENDAR_EVENT_CHANGED) {
    const start = field(payload, "start");
    const end = field(payload, "end");
    const allDay = field(payload, "allDay");
    if (typeof start !== "string" || typeof end !== "string" || typeof allDay !== "boolean") {
      return null;
    }
    return judgeEventBounds({ start, end, allDay })?.startMs ?? null;
  }
  if (type === REMINDER_DUE) return readReminderPayload(payload)?.startsAt ?? null;
  if (type === APPROVAL_RESPONDED) {
    const proposalId = field(payload, "proposalId");
    if (typeof proposalId !== "string") return null;
    const row = sql
      .exec<{ starts_at: number }>("SELECT starts_at FROM proposals WHERE id = ?", proposalId)
      .toArray()[0];
    return row?.starts_at ?? null;
  }
  return null;
}

/**
 * 受信箱の済んだ行（done・failed）を消す。未処理・処理中（次の巡回へ回した行を含む）は消さない。
 *
 * - 入れてから 90 日を過ぎた行を、古い順に `limit` 件まで読む（索引 inbox_events_closed の古い側だけ）。
 * - そのうち、予定が始まっている行と、予定の開始時刻を引けない行（形の読めない payload・提案が
 *   もう無い承認の返答）を消す。始まっていない予定の行は残す。
 * - 残した行も `limit` に数える。先読みは最長 31 日なので、90 日を過ぎて始まっていない行は
 *   ふつう無い。あっても、予定が始まれば消える。
 * created_at は ISO 8601 の UTC の文字列なので、境目（`beforeMs`）も同じ形にして比べる。
 */
export function pruneInboxEvents(
  sql: SqlStorage,
  nowMs: number,
  beforeMs: number,
  limit: number,
): number {
  const candidates = sql
    .exec<{ id: number; type: string; payload: string }>(
      `SELECT id, type, payload FROM inbox_events INDEXED BY inbox_events_closed
       WHERE status IN ('done', 'failed') AND created_at < ?
       ORDER BY created_at LIMIT ?`,
      new Date(beforeMs).toISOString(),
      limit,
    )
    .toArray();
  let deleted = 0;
  for (const candidate of candidates) {
    const startsAt = inboxEventStart(sql, candidate.type, candidate.payload);
    if (startsAt !== null && startsAt > nowMs) continue;
    // 読んでから消すまで await は無い。状態の条件は、念のための二重の守り。
    deleted += sql
      .exec(
        "DELETE FROM inbox_events WHERE id = ? AND status IN ('done', 'failed') RETURNING id",
        candidate.id,
      )
      .toArray().length;
  }
  return deleted;
}

/**
 * 登録した準備タスクを消す。登録してから 90 日を過ぎ、予定が始まっている行を、古い順に `limit` 件まで。
 * 予定の開始時刻は、もとの提案から引く。提案がもう無ければ、始まった予定として消す
 * （提案は、始まった予定の分だけ消える）。提案より先に呼ぶこと（同じ回で提案が消える前に確かめる）。
 */
export function prunePrepTasks(
  sql: SqlStorage,
  nowMs: number,
  beforeMs: number,
  limit: number,
): number {
  return sql
    .exec(
      `DELETE FROM prep_tasks WHERE id IN (
         SELECT t.id FROM prep_tasks AS t INDEXED BY prep_tasks_registered
         WHERE t.registered_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM proposals AS p WHERE p.id = t.proposal_id AND p.starts_at > ?)
         ORDER BY t.registered_at LIMIT ?)
       RETURNING id`,
      beforeMs,
      nowMs,
      limit,
    )
    .toArray().length;
}

/**
 * 判定（judgments）を消す。最後に書いてから 90 日を過ぎ、予定が始まっている行を、古い順に `limit` 件まで。
 * 有効な行も、取り消しの行（予定が消えた・変わった）も、条件は同じ。開始時刻（starts_at）は
 * どの行にもある（NOT NULL）。
 *
 * 消しても、動きは変わらない:
 * - 通知の突き合わせ（reminder）は、まだ始まっていない「知らせる」の判定だけを読む。消すのは始まった予定だけ。
 * - 同じ通知を繰り返さない仕組みは、送信箱の行（dedupe_key・outbox_subject）で、判定の行に頼らない。
 * - 承認は、提案の行だけを見る。判定の行は読まない。
 * - 古い出来事の見分け（inbox_event_id の大小）: 消した行より古い出来事は、90 日より前に入った出来事。
 *   受信箱の出来事は、3 回の失敗か、予定の開始（回し続ける期限）で閉じるので、未処理のまま残らない。
 *   残っていても、先読みは最長 31 日なので、その版の予定はもう始まっている。判定は、始まった予定に
 *   LLM を呼ばず、有効な判定も提案も作らない（取り消しの行を 1 つ書き直すだけ）。
 * - 判定の処理が LLM を待つあいだの行は、待つ前に書き直している（updated_at がいま）ので、消えない。
 * - 消したあとで同じ予定がもう一度入る（先へ動かした・控えを失った）ときは、初めての予定と同じに扱う。
 */
export function pruneJudgments(
  sql: SqlStorage,
  nowMs: number,
  beforeMs: number,
  limit: number,
): number {
  return sql
    .exec(
      `DELETE FROM judgments WHERE event_id IN (
         SELECT event_id FROM judgments INDEXED BY judgments_updated
         WHERE updated_at < ? AND starts_at <= ?
         ORDER BY updated_at LIMIT ?)
       RETURNING event_id`,
      beforeMs,
      nowMs,
      limit,
    )
    .toArray().length;
}
