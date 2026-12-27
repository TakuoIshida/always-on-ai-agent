export const LLM_PROVIDER_NAMES = ["workers-ai", "openrouter"] as const;
export type LlmProviderName = (typeof LLM_PROVIDER_NAMES)[number];

/**
 * 失敗の種類。
 * - rate_limit: 上限到達（429）
 * - provider_error: 提供元のエラー（5xx、そのほかの HTTP エラー、例外）
 * - timeout: 時間切れ
 * - invalid_response: JSON として読めない、または形が違う
 * - empty_response: 応答はあるが、中身（content）が null か空
 * - truncated: 出力が途中で切れた（finish_reason が "length"）
 * - not_configured: キーかモデル ID が無い（呼び出していない）
 * - config: 設定（vars）が読めない（どこも呼び出していない）
 */
export type LlmFailureKind =
  | "rate_limit"
  | "provider_error"
  | "timeout"
  | "invalid_response"
  | "empty_response"
  | "truncated"
  | "not_configured"
  | "config";

/** LLM に渡す文。予定名・日時・自分が書いた指示まで。本文と参加者は入れない。 */
export type LlmPrompt = {
  system?: string;
  user: string;
};

export type LlmValidation<T> = { ok: true; value: T } | { ok: false };

/** JSON として読めた値を受け取り、形を確かめる。例外を投げたら「形が違う」として扱う。 */
export type LlmValidator<T> = (value: unknown) => LlmValidation<T>;

/**
 * 呼び出しごとの調整。指定しない項目は送らない（提供元の既定のまま）。
 * 提供元ごとの項目名は docs/llm.md の「呼び出しごとの調整」。
 */
export type LlmOptions = {
  /** 出力の上限（トークン）。思考が有効なモデルでは、思考の分もこの中に数えられる。 */
  maxOutputTokens?: number;
  /** 思考（reasoning）を使うか。Gemma 4 26B と GLM-4.7-Flash は、指定しなければ有効。 */
  thinking?: boolean;
  /** 0〜2。0 に近いほど、同じ入力に同じ答えを返しやすい。 */
  temperature?: number;
};

export type LlmRequest<T> = {
  prompt: LlmPrompt;
  validate: LlmValidator<T>;
  options?: LlmOptions;
};

/** 提供元 1 つを 1 回試した記録。プロンプトと応答の本文は持たない。 */
export type LlmAttempt = {
  provider: LlmProviderName;
  model: string;
  /** 成功なら null。 */
  failure: LlmFailureKind | null;
  durationMs: number;
};

export type LlmResult<T> =
  | {
      ok: true;
      value: T;
      /** 実際に答えを返した提供元とモデル。 */
      provider: LlmProviderName;
      model: string;
      attempts: LlmAttempt[];
    }
  | {
      ok: false;
      /** 最後に試した提供元の失敗の種類。 */
      failure: LlmFailureKind;
      attempts: LlmAttempt[];
    };

/** 提供元の呼び出しの結果。content は JSON の文字列か、すでに読まれた値。 */
export type ProviderOutcome =
  | { ok: true; content: unknown }
  | { ok: false; failure: LlmFailureKind };

/** Workers AI の binding のうち、使う部分だけ。テストでは偽物を渡す。 */
export type LlmAiBinding = {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
};

/** 切り替え層が読む設定と binding。`Env` をそのまま渡せる。 */
export type LlmEnv = {
  AI: LlmAiBinding;
  /** Secret。無ければ OpenRouter を呼ばない。 */
  OPENROUTER_API_KEY?: string;
  LLM_PROVIDERS?: string;
  LLM_WORKERS_AI_MODEL?: string;
  LLM_OPENROUTER_MODEL?: string;
  LLM_TIMEOUT_SECONDS?: string;
  /** "omit"（既定。OpenRouter に思考の指定を送らない）/ "send"。 */
  LLM_OPENROUTER_REASONING?: string;
};
