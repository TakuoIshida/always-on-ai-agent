/** カレンダーの巡回が読む Secrets と vars。Secrets は巡回の処理だけが使う。 */
export type CalendarEnv = {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  CALENDAR_ID?: string;
  CALENDAR_LOOKAHEAD_DAYS?: string;
};

export type GoogleCredentials = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
};

export type CalendarConfig = {
  credentials: GoogleCredentials;
  calendarId: string;
  lookaheadDays: number;
};

export type CalendarConfigResult =
  | { kind: "ok"; config: CalendarConfig }
  /** Secrets が揃っていない。Google を呼ばない。 */
  | { kind: "no_credentials" }
  /** vars が読めない。Google を呼ばない。 */
  | { kind: "invalid" };

export const DEFAULT_CALENDAR_ID = "primary";
/**
 * 先読みの既定は 7 日。通知の判定（前日の夕方 / 1 時間前）には 2 日あれば足りるが、
 * 週の予定を先に受信箱へ入れておけるよう 1 週間にする。
 */
export const DEFAULT_LOOKAHEAD_DAYS = 7;
/** 先読みの上限。期間を広げるほど、最初の巡回の書き込みとページ数が増える。 */
export const MAX_LOOKAHEAD_DAYS = 31;

function filled(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

/** 設定を読む。指定の無い vars は既定値にし、読めない値は既定値で埋めない。 */
export function readCalendarConfig(env: CalendarEnv): CalendarConfigResult {
  const clientId = filled(env.GOOGLE_CLIENT_ID);
  const clientSecret = filled(env.GOOGLE_CLIENT_SECRET);
  const refreshToken = filled(env.GOOGLE_REFRESH_TOKEN);
  if (clientId === null || clientSecret === null || refreshToken === null) {
    return { kind: "no_credentials" };
  }

  const days = filled(env.CALENDAR_LOOKAHEAD_DAYS);
  let lookaheadDays = DEFAULT_LOOKAHEAD_DAYS;
  if (days !== null) {
    if (!/^\d{1,3}$/.test(days)) return { kind: "invalid" };
    lookaheadDays = Number(days);
    if (lookaheadDays < 1 || lookaheadDays > MAX_LOOKAHEAD_DAYS) return { kind: "invalid" };
  }

  return {
    kind: "ok",
    config: {
      credentials: { clientId, clientSecret, refreshToken },
      calendarId: filled(env.CALENDAR_ID) ?? DEFAULT_CALENDAR_ID,
      lookaheadDays,
    },
  };
}
