import type { LlmPrompt } from "./types";

export type ChatMessage = { role: "system" | "user"; content: string };

export function toMessages(prompt: LlmPrompt): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (prompt.system !== undefined) {
    messages.push({ role: "system", content: prompt.system });
  }
  messages.push({ role: "user", content: prompt.user });
  return messages;
}
