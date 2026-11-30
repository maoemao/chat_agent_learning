import type { Memory } from './memory.ts';
import { checkPhonePurchase } from './phone.ts';
import { readBalances, sumBalances } from './wallets.ts';
import { isScope, type Fact, type LedgerScenario, type Scope, type ToolCall, type ToolSpec } from './types.ts';

const scopeArg = { type: 'string', enum: ['all', 'alipay', 'bank'] };
function define(name: string, description: string, properties: Record<string, unknown>): ToolSpec {
  return { type: 'function', function: { name, description, parameters:
    { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } } };
}
// 模型通过这份说明得知工具名称、用途和合法参数。与名称对应的后端实现位于下面的 execute。
export const toolSpecs = [
  define('check_phone_purchase', '查询模拟 iPhone 售价与选定钱包的余额，判断能否展示购物预览卡。', {
    sku: { type: 'string', enum: ['demo-iphone'] }, wallet: { type: 'string', enum: ['alipay', 'bank'] },
    budget: { type: ['string', 'null'], description: '客户的人民币预算。未给预算时填 null' },
  }),
  define('get_balances', '读取支付宝或银行卡的人民币余额。rows 是已读明细，missing 列出读取失败的钱包。', { scope: scopeArg }),
  define('sum_balances', '仅对查询范围已读全（missing 为空）的明细求总额。参数是 ref。', { ref: { type: 'string' } }),
  define('remember_scope', '保存客户明确要求的默认钱包。quote 传完整原话。', { scope: scopeArg, quote: { type: 'string' } }),
];

export type ToolContext = {
  userId: string; question: string; facts: Map<string, Fact>; memory: Memory; scenario?: LedgerScenario;
};

// 教学中把可写的偏好限制为单一、明确的句式。模型给出的 scope 要与原话一致。
export function explicitPreference(text: string): Scope | null {
  const match = /^(?:以后|今后)(?:请)?(?:默认|只|都)?(?:只)?(?:帮我)?(?:看|查|查询)(全部钱包|所有钱包|支付宝|银行卡)[。！!\s]*$/.exec(text.trim());
  switch (match?.[1]) {
    case '支付宝': return 'alipay';
    case '银行卡': return 'bank';
    case '所有钱包': case '全部钱包': return 'all';
    default: return null;
  }
}

function execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Fact {
  switch (name) {
    case 'check_phone_purchase':
      return checkPhonePurchase(args, ctx.question, ctx.scenario);
    case 'get_balances':
      if (!isScope(args.scope)) throw new Error('scope 必须是 all、alipay 或 bank');
      return readBalances(args.scope, ctx.scenario);
    case 'sum_balances': {
      // 模型只需传查询结果的编号（如 f1）。用本轮保存的原始行求和，金额和钱包范围就能一起追溯到同一份明细。
      const source = typeof args.ref === 'string' ? ctx.facts.get(args.ref) : null;
      if (source?.kind !== 'balances') throw new Error('需要本轮 get_balances 返回的 ref');
      // 求和前检查原始证据。缺任一钱包就无法生成该范围的总额引用。
      if (source.missing.length) throw new Error('查询范围未读全，请用 view="incomplete" 发布原查询引用');
      return { kind: 'total', scope: source.scope, amount: sumBalances(source.rows), source: source.source, asOf: source.asOf };
    }
    case 'remember_scope': {
      const { scope, quote } = args;
      if (!isScope(scope) || quote !== ctx.question || explicitPreference(ctx.question) !== scope) {
        throw new Error('需客户明确指定，例如“以后只看支付宝”，quote 必须是本轮原话');
      }
      return { kind: 'preference', preference: ctx.memory.save(ctx.userId, scope, ctx.question) };
    }
    default: throw new Error('工具未注册');
  }
}

export function runTool(call: ToolCall, ctx: ToolContext) {
  try {
    // 收到的参数是模型输出的文本。先解析 JSON 并核对工具名、字段，再交给具体工具检查取值。
    const args = JSON.parse(call.function.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是 JSON 对象');
    const spec = toolSpecs.find(tool => tool.function.name === call.function.name);
    if (!spec) throw new Error('工具未注册');
    const keys = spec.function.parameters.required as string[];
    if (Object.keys(args).some(key => !keys.includes(key)) || keys.some(key => !(key in args))) {
      throw new Error(`此工具只接受这些必填参数：${keys.join(', ')}`);
    }
    const fact = execute(call.function.name, args, ctx);
    // 每轮从 f1 开始编号。后续工具或发布函数可以凭编号找回这一轮实际产生的结果。
    const ref = `f${ctx.facts.size + 1}`;
    ctx.facts.set(ref, fact);
    return { ok: true, ref, ...fact };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '工具执行失败' };
  }
}
