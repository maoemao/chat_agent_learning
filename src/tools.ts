/**
 * 工具注册表、参数安检与证据（Fact）生成中心
 *
 * 重点学习点：
 * 1. `toolSpecs` 是发给模型的“菜单”（告诉模型有哪些工具、每个参数什么类型、禁止多传字段）。
 * 2. `runTool` 是后端的“参数安检 + 异常兜底”：
 *    - 把模型返回的 JSON 字符串解析成对象
 *    - 严格核对白名单字段（比如模型试图偷偷传 `userId: "b"` 会被当场拒绝）
 *    - 成功时把结果存进本轮 `ctx.facts` Map 并颁发编号（f1、f2...）
 *    - 失败时不抛异常炸掉整轮对话，而是返回 `{ ok: false, error: "..." }` 让模型看到错因后自行修正
 */
import type { Memory } from './memory.ts';
import { checkPhonePurchase } from './phone.ts';
import { readBalances, sumBalances } from './wallets.ts';
import { isScope, type Fact, type LedgerScenario, type Scope, type ToolCall, type ToolSpec } from './types.ts';

/** 复用的 scope 字段 Schema 定义 */
const scopeArg = { type: 'string', enum: ['all', 'alipay', 'bank'] };

/** 构造单个 OpenAI Function Tool Schema 的小工具，默认所有字段必填且禁止额外字段 */
function define(name: string, description: string, properties: Record<string, unknown>): ToolSpec {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

/**
 * 暴露给模型的 4 个工具说明书（每次调 model.next 时一起发给模型）：
 * 1. check_phone_purchase：查手机售价与指定钱包余额，判断能否出购物预览卡
 * 2. get_balances        ：按 scope 查模拟账本，返回 rows 和 missing
 * 3. sum_balances        ：只接收 ref，对已读全的明细按分求和（不让模型自己传数字）
 * 4. remember_scope      ：保存用户明确要求的默认查询钱包到 SQLite
 */
export const toolSpecs = [
  define('check_phone_purchase', '查询模拟 iPhone 售价与选定钱包的余额，判断能否展示购物预览卡。', {
    sku: { type: 'string', enum: ['demo-iphone'] },
    wallet: { type: 'string', enum: ['alipay', 'bank'] },
    budget: { type: ['string', 'null'], description: '客户的人民币预算。未给预算时填 null' },
  }),
  define('get_balances', '读取支付宝或银行卡的人民币余额。rows 是已读明细，missing 列出读取失败的钱包。', {
    scope: scopeArg,
  }),
  define('sum_balances', '仅对查询范围已读全（missing 为空）的明细求总额。参数是 ref。', {
    ref: { type: 'string' },
  }),
  define('remember_scope', '保存客户明确要求的默认钱包。quote 传完整原话。', {
    scope: scopeArg,
    quote: { type: 'string' },
  }),
];

/** 每次执行工具时由后端注入的可信上下文（userId、本轮原话、证据 Map、数据库句柄） */
export type ToolContext = {
  userId: string;
  question: string;
  facts: Map<string, Fact>;
  memory: Memory;
  scenario?: LedgerScenario;
};

/**
 * 校验用户是否“明确要求修改默认偏好”（如“以后只看支付宝”）。
 * 作用：防止用户只是随口问一句“我支付宝有多少钱”，模型就擅自把长期记忆改掉。
 */
export function explicitPreference(text: string): Scope | null {
  const match = /^(?:以后|今后)(?:请)?(?:默认|只|都)?(?:只)?(?:帮我)?(?:看|查|查询)(全部钱包|所有钱包|支付宝|银行卡)[。！!\s]*$/.exec(
    text.trim(),
  );
  switch (match?.[1]) {
    case '支付宝':
      return 'alipay';
    case '银行卡':
      return 'bank';
    case '所有钱包':
    case '全部钱包':
      return 'all';
    default:
      return null;
  }
}

/** 内部路由：按工具名分发到具体业务实现，返回可信的 Fact 对象 */
function execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Fact {
  switch (name) {
    case 'check_phone_purchase':
      return checkPhonePurchase(args, ctx.question, ctx.scenario);

    case 'get_balances':
      if (!isScope(args.scope)) throw new Error('scope 必须是 all、alipay 或 bank');
      return readBalances(args.scope, ctx.scenario);

    case 'sum_balances': {
      // 关键防幻觉设计：模型只能传编号（如 "f1"），后端自己从 facts Map 找回原始明细来求和
      const source = typeof args.ref === 'string' ? ctx.facts.get(args.ref) : null;
      if (source?.kind !== 'balances') throw new Error('需要本轮 get_balances 返回的 ref');

      // 关键防漏算护栏：只要有任一钱包读取超时（missing 非空），就拒绝生成总额证据！
      if (source.missing.length) {
        throw new Error('查询范围未读全，请用 view="incomplete" 发布原查询引用');
      }
      return {
        kind: 'total',
        scope: source.scope,
        amount: sumBalances(source.rows),
        source: source.source,
        asOf: source.asOf,
      };
    }

    case 'remember_scope': {
      const { scope, quote } = args;
      // 写前校验：quote 必须是本轮客户原话，且解析出的意图必须和模型传的 scope 一致
      if (!isScope(scope) || quote !== ctx.question || explicitPreference(ctx.question) !== scope) {
        throw new Error('需客户明确指定，例如“以后只看支付宝”，quote 必须是本轮原话');
      }
      return { kind: 'preference', preference: ctx.memory.save(ctx.userId, scope, ctx.question) };
    }

    default:
      throw new Error('工具未注册');
  }
}

/**
 * Harness 调用的工具执行入口：
 * 负责反序列化参数 -> 白名单校验 -> 执行业务 -> 分配 ref 编号（f1, f2...）-> 返回结构化结果
 */
export function runTool(call: ToolCall, ctx: ToolContext) {
  try {
    // 1. 解析模型输出的 JSON 字符串参数
    const args = JSON.parse(call.function.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('参数必须是 JSON 对象');
    }

    // 2. 核对工具名是否在注册表内
    const spec = toolSpecs.find((tool) => tool.function.name === call.function.name);
    if (!spec) throw new Error('工具未注册');

    // 3. 严格核对必填字段与禁止额外字段（例如拦截模型私自传入的 userId）
    const keys = spec.function.parameters.required as string[];
    if (Object.keys(args).some((key) => !keys.includes(key)) || keys.some((key) => !(key in args))) {
      throw new Error(`此工具只接受这些必填参数：${keys.join(', ')}`);
    }

    // 4. 执行真实业务逻辑，并把产出的证据存入本轮 facts Map
    const fact = execute(call.function.name, args, ctx);
    const ref = `f${ctx.facts.size + 1}`;
    ctx.facts.set(ref, fact);

    // 5. 返回 ok: true 和 ref 编号，供模型在下一轮引用
    return { ok: true, ref, ...fact };
  } catch (error) {
    // 工具参数错或校验不通过时，返回友好报错给模型（不崩溃），让模型在下一轮决定怎么修正
    return { ok: false, error: error instanceof Error ? error.message : '工具执行失败' };
  }
}
