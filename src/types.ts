/**
 * 全局核心类型定义（整个项目的“数据字典”）
 *
 * 建议按三块来读：
 * 1. 业务领域类型：钱包（Wallet）、查询范围（Scope）、账本行（Row）、购物判断（PhoneReadiness）、预览卡（PhoneCard）
 * 2. 后端证据类型（Fact）：所有工具执行完后都会生成一种 Fact 存入本轮 facts Map，供后续计算和发布校验引用
 * 3. 模型与运行协议类型：Message / ToolCall / ToolSpec / Model / Trace / TurnResult
 */

// ==================== 1. 业务领域类型 ====================

/** 支持的单个付款/查询钱包 */
export type Wallet = 'alipay' | 'bank';

/** 余额查询范围：单个钱包或全部钱包 */
export type Scope = Wallet | 'all';

/** 模拟账本场景：正常读取 vs 演练银行卡超时 */
export type LedgerScenario = 'normal' | 'bank_timeout';

/** 记录读取失败的钱包及原因（用于“部分失败”防漏算护栏） */
export type MissingWallet = { wallet: Wallet; reason: 'timeout' };

/** 内部枚举值 -> 给用户看的中文名称映射 */
export const scopeNames: Record<Scope, string> = {
  all: '全部钱包',
  alipay: '支付宝',
  bank: '银行卡',
};

/** 运行时类型守卫：检查模型传过来的任意值是不是合法的 Scope */
export function isScope(value: unknown): value is Scope {
  return value === 'all' || value === 'alipay' || value === 'bank';
}

/** 持久化在 SQLite 中的用户默认查询偏好 */
export type Preference = {
  scope: Scope;
  quote: string;      // 触发保存的那句客户原话，方便审计和前端展示
  updatedAt: string;  // ISO 时间戳
};

/** 单个钱包的余额明细行（金额统一用两位小数字符串，避免 JS 浮点精度坑） */
export type Row = { wallet: Wallet; amount: string };

/** 购买苹果手机资格检查的结果事实（由 src/phone.ts 生成） */
export type PhoneReadiness = {
  kind: 'phone_readiness';
  sku: string;
  name: string;
  price: string;           // 商品售价（如 "10000.00"）
  currency: 'CNY';
  wallet: Wallet;          // 本轮客户点名的付款钱包
  budget: string | null;   // 客户说出的预算上限，没说则为 null
  available: string | null;// 该钱包当前可用余额，若钱包超时则为 null
  /** 后端代码硬算出的四种结论，决定是否出卡以及回复什么话术 */
  decision: 'over_budget' | 'insufficient_balance' | 'wallet_unavailable' | 'ready';
  source: string;          // 数据来源标注
  asOf: string;            // 快照时间
};

/** 后端下发给前端渲染的购物预览卡结构（只有 decision === 'ready' 时才非空） */
export type PhoneCard = {
  type: 'phone_purchase_preview';
  name: string;
  prefill: {
    sku: string;
    quantity: 1;
    price: string;
    currency: 'CNY';
    wallet: Wallet;
  };
};

/** 发布校验层（publishReply）的最终输出：文案 + 可选卡片 */
export type PublishedReply = { answer: string; card: PhoneCard | null };

// ==================== 2. 后端证据（Fact）联合类型 ====================

/**
 * 本轮工具执行产生的“可信证据”：
 * - 存在 graph.ts 的 facts Map 中（key 为 f1、f2...）
 * - 模型不能直接编数字或拼卡片，只能引用这些 Fact 的编号
 */
export type Fact =
  | PhoneReadiness
  | { kind: 'balances'; scope: Scope; rows: Row[]; missing: MissingWallet[]; source: string; asOf: string }
  | { kind: 'total'; scope: Scope; amount: string; source: string; asOf: string }
  | { kind: 'preference'; preference: Preference };

// ==================== 3. 模型协议与状态机轨迹类型 ====================

/** 模型发起的一次工具调用请求（遵循 OpenAI Chat Completions 标准格式） */
export type ToolCall = {
  id: string;              // 协议层配对 ID（如 "call_read"），回填 tool 消息时必须原样对应
  type: 'function';
  function: {
    name: string;          // 要调用的工具名
    arguments: string;     // 注意：协议规定这里是 JSON【字符串】，不是已解析的对象！
  };
};

/** 模型单步返回的助手消息：要么带 tool_calls（要调工具），要么带 content（要发布回复） */
export type Assistant = {
  role: 'assistant';
  content: string | null;
  tool_calls?: ToolCall[];
};

/**
 * 对话消息数组的元素类型：
 * 同一轮 Loop 中，assistant 提出 tool_calls，后端执行后追加对应的 role: 'tool' 消息，
 * 两者通过 tool_call_id 配对，并一起送入下一次模型调用。
 */
export type Message =
  | { role: 'system' | 'user'; content: string }
  | Assistant
  | { role: 'tool'; tool_call_id: string; content: string };

/** 传给模型的工具说明书（JSON Schema 格式），让模型知道有哪些工具可用以及怎么传参 */
export type ToolSpec = {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

/** 模型抽象接口：demo.ts（离线脚本）和 live.ts（真实大模型）都实现这同一个接口 */
export interface Model {
  next(messages: Message[], tools: ToolSpec[]): Promise<Assistant>;
}

/** 状态机（Graph）的所有节点名称 */
export type NodeName = 'memory' | 'model' | 'tools' | 'publish' | 'done' | 'stop';

/** 单步执行记录（“行车记录仪”），返回给前端 web/app.js 渲染右侧折叠面板 */
export type Trace = { node: NodeName; title: string; detail?: unknown };

/** 一轮 runTurn 结束后的完整返回值 */
export type TurnResult = PublishedReply & {
  status: 'ok' | 'stopped'; // ok 表示通过校验正常发布；stopped 表示超步数、报错或改写仍被拒
  steps: number;            // 本轮实际调用了几次模型
  trace: Trace[];           // 每一步的完整轨迹快照
};
