import type { ProposalView } from "./proposals";

/** HTML の文字として埋め込めるようにする。外から来た文字列は、必ずこれを通す。 */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const DAY_MS = 24 * 60 * 60 * 1000;

const dateFormat = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "short",
});

const timeFormat = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** 予定の日時（日本時間）。終日の予定は日付だけ。 */
export function formatWhen(view: Pick<ProposalView, "startsAt" | "endsAt" | "allDay">): string {
  const startDate = dateFormat.format(view.startsAt);
  if (view.allDay) {
    // 終日の予定の終わりは、最後の日の次の日の 0 時。
    const lastDate = dateFormat.format(Math.max(view.startsAt, view.endsAt - 1));
    const oneDay = view.endsAt - view.startsAt <= DAY_MS || lastDate === startDate;
    return oneDay ? `${startDate}（終日）` : `${startDate}〜${lastDate}（終日）`;
  }
  const endDate = dateFormat.format(view.endsAt);
  const start = `${startDate} ${timeFormat.format(view.startsAt)}`;
  const end =
    endDate === startDate
      ? timeFormat.format(view.endsAt)
      : `${endDate} ${timeFormat.format(view.endsAt)}`;
  return `${start}〜${end}`;
}

/**
 * 「詳細を見る」の HTML。予定名と準備タスクの案は外から来た文字列なので、エスケープして埋め込む。
 * スクリプト・スタイル・外部の読み込み・リンクは置かない。
 */
export function renderProposalPage(view: ProposalView): string {
  const items = view.suggestions.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>準備タスクの案</title>
</head>
<body>
<h1>準備タスクの案</h1>
<h2>予定</h2>
<p>${escapeHtml(view.title)}</p>
<p>${escapeHtml(formatWhen(view))}</p>
<h2>準備タスクの案</h2>
<ul>${items}</ul>
<p>承認・却下は、通知のボタンから行ってください。</p>
</body>
</html>
`;
}
