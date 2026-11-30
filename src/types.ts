export type Wallet = 'alipay' | 'bank';
export type Scope = Wallet | 'all';
export type LedgerScenario = 'normal' | 'bank_timeout';
export type MissingWallet = { wallet: Wallet; reason: 'timeout' };
export const scopeNames: Record<Scope, string> = {
  all: '全部钱包', alipay: '支付宝', bank: '银行卡',
};
export function isScope(value: unknown): value is Scope {
  return value === 'all' || value === 'alipay' || value === 'bank';
}

export type Preference = { scope: Scope; quote: string; updatedAt: string };
export type Row = { wallet: Wallet; amount: string };
export type PhoneReadiness = {
  kind: 'phone_readiness'; sku: string; name: string; price: string; currency: 'CNY';
  wallet: Wallet; budget: string | null; available: string | null;
  decision: 'over_budget' | 'insufficient_balance' | 'wallet_unavailable' | 'ready';
  source: string; asOf: string;
};
export type PhoneCard = {
  type: 'phone_purchase_preview'; name: string;
  prefill: { sku: string; quantity: 1; price: string; currency: 'CNY'; wallet: Wallet };
};
export type PublishedReply = { answer: string; card: PhoneCard | null };
export type Fact =
  | PhoneReadiness
  | { kind: 'balances'; scope: Scope; rows: Row[]; missing: MissingWallet[]; source: string; asOf: string }
  | { kind: 'total'; scope: Scope; amount: string; source: string; asOf: string }
  | { kind: 'preference'; preference: Preference };

export type ToolCall = {
  id: string; type: 'function'; function: { name: string; arguments: string };
};
export type Assistant = { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] };
// 同一轮里，assistant 消息可以提出工具请求，tool 消息用 tool_call_id 回应它。两条都会进入下次模型调用。
export type Message =
  | { role: 'system' | 'user'; content: string }
  | Assistant
  | { role: 'tool'; tool_call_id: string; content: string };
export type ToolSpec = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};
export interface Model {
  next(messages: Message[], tools: ToolSpec[]): Promise<Assistant>;
}

export type NodeName = 'memory' | 'model' | 'tools' | 'publish' | 'done' | 'stop';
export type Trace = { node: NodeName; title: string; detail?: unknown };
export type TurnResult = PublishedReply & {
  status: 'ok' | 'stopped'; steps: number; trace: Trace[];
};
