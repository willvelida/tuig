export type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
export type Message = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  log?: string;
  providerContent?: Record<string, unknown>[];
  tool_call_id?: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
};
export type ToolDefinition = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};
export type Usage = {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  cost: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  reasoningKnown?: boolean;
};
export type ModelResponse = {
  message: string | null;
  toolCalls: ToolCall[];
  usage: Usage;
  stopReason: string;
  providerContent?: Record<string, unknown>[];
};
export type ModelRequest = {
  step: number;
  messages: Message[];
  tools?: ToolDefinition[];
  signal?: AbortSignal;
};
export interface ModelAdapter {
  endpoint: string;
  model: string;
  historyMode?: 'append-only';
  complete(request: ModelRequest): Promise<ModelResponse>;
}
export type Prices = {
  input: number;
  cached: number;
  output: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
};
export type ModelConfig = {
  baseURL: string;
  model: string;
  apiKeyEnv?: string;
  allowedEndpoints: string[];
  prices: Record<string, Prices>;
  timeoutMs?: number;
  maxOutputTokens?: number;
  effort?: 'low' | 'medium' | 'high';
  /**
   * Anthropic prompt caching (ADR 0059): when true, the native adapter adds cache_control
   * breakpoints to the stable prefix and the latest turn. Off unless set; other adapters ignore it.
   */
  promptCaching?: boolean;
};
