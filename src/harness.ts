/**
 * Harness 执行规则与发布安检门（套在模型外面的“缰绳”）
 *
 * 负责三件核心安全与调度工作：
 * 1. `maxModelSteps`：限制单轮提问最多调用 6 次模型，防止死循环烧光预算
 * 2. `returnToolResults`：派发本步的 tool_calls，把执行结果包装成 `role: 'tool'` 消息塞回 messages
 * 3. `publishReply`：发给用户前的最后一道“安检门”——
 *    - 模型只能提交证据编号（如 `{"replyTo":"f2"}`），禁止模型自己编数字、禁止模型自带 card
 *    - 强制防“静默漏算”：只要本轮查全部钱包出现过缺口，就必须按 `view: "incomplete"` 交代超时
 *    - 所有给用户看的数字和购物预览卡，均由后端直接从 `facts` Map 渲染出来
 */
import { scopeNames, type Assistant, type Fact, type Message, type PublishedReply, type Trace } from './types.ts';
import { publishPhone } from './phone.ts';
import { runTool, type ToolContext } from './tools.ts';

/** 单轮对话允许调用大模型的最大次数（步数预算硬上限） */
export const maxModelSteps = 6;

/** 当用户问了超出范围或含糊的问题（模型提交 {"replyTo":"help"}）时的固定引导话术 */
export const help =
  '可以问“我的余额有多少”，说“以后只看支付宝”保存查询范围，或点名付款钱包，例如“用银行卡买一部苹果手机，预算 20000 元”。';

/**
 * 批量执行本步模型请求的 tool_calls，并将结果以 `role: "tool"` 消息回填进 `messages` 数组。
 *
 * 注意区分两个容易混的 ID：
 * - `tool_call_id`（如 "call_read"）：协议层配对号，由模型产生，用来告诉模型“这条 tool 消息对应你刚才哪个请求”。
 * - `ref`（如 "f1"）：业务层证据编号，由后端 runTool 产生，用来让后续工具和发布层引用真实数据。
 */
export function returnToolResults(
  reply: Assistant,
  ctx: ToolContext,
  messages: Message[],
  trace: Trace[],
) {
  const calls = reply.tool_calls ?? [];
  const ids = new Set(calls.map((call) => call.id));

  // 单步防爆炸护栏：一次最多调 4 个工具，且调用 ID 不能重复
  if (calls.length > 4 || ids.size !== calls.length) {
    throw new Error('单步工具请求过多或 ID 重复');
  }

  for (const call of calls) {
    const result = runTool(call, ctx);
    // 构造协议要求的 tool 消息，tool_call_id 必须原样对应 call.id
    const message: Message = {
      role: 'tool',
      tool_call_id: call.id,
      content: JSON.stringify(result),
    };
    // 追加进 messages 后，graph.ts 的下一次 while 循环会把更新后的数组交给 model.next
    messages.push(message);
    trace.push({ node: 'tools', title: call.function.name, detail: { request: call, result, message } });
  }
}

/**
 * 发布校验门控（Output Guardrail）：
 * 校验模型提交的 JSON 引用是否合法；通过后直接由后端从 `facts` 拼出最终文案与卡片。
 * 校验不通过会抛出 Error，由 graph.ts 捕获并把报错反馈给模型触发改写（最多允许改写 1 次）。
 */
export function publishReply(content: string | null, facts: Map<string, Fact>): PublishedReply {
  // 1. 格式安检：必须是合法 JSON 对象
  let selection;
  try {
    selection = JSON.parse(content ?? '');
  } catch {
    throw new Error('请返回 {"replyTo":"ref"}');
  }

  // 2. 控卡安检：禁止模型自己伪造 card 字段，卡片只能由后端根据真实查询结果下发
  if (selection && typeof selection === 'object' && 'card' in selection) {
    throw new Error('请仅提交结果引用。卡片由后端根据本轮查询结果生成');
  }

  // 根据模型提交的编号，从本轮后端证据 Map 中取出对应事实
  const fact = facts.get(selection?.replyTo);

  // 3. 全局防漏算安检：扫描整轮 facts，检查是否发生过“查全部钱包但有缺失”
  //    即使模型后来耍小聪明单查了一次支付宝并想发布那个结果，这里也会把它拦下来！
  const incompleteAll = [...facts].find(
    ([, item]) => item.kind === 'balances' && item.scope === 'all' && item.missing.length > 0,
  );
  if (incompleteAll && !(fact?.kind === 'balances' && fact.scope === 'all' && fact.missing.length)) {
    throw new Error(`全部钱包未读全，请引用 ${incompleteAll[0]} 并使用 view="incomplete"`);
  }

  // 4. 部分失败视图渲染：分别列出已查到的金额、超时的钱包，并明确告知总额未知
  if (selection?.view === 'incomplete') {
    if (fact?.kind !== 'balances' || !fact.missing.length) {
      throw new Error('incomplete 需要引用本轮未读全的余额明细');
    }
    // 若单查银行卡且超时，rows 为空，这里不会凭空拼出任何金额
    const known = fact.rows.map((row) => `目前查到${scopeNames[row.wallet]}有 ${row.amount} 元`);
    const gaps = fact.missing.map(({ wallet }) => `${scopeNames[wallet]}读取超时`);
    return { answer: [...known, ...gaps, '暂时无法确认总额'].join('，') + '。', card: null };
  }

  // 如果引用的余额明细有缺失，却忘了标 view="incomplete"，打回要求改写
  if (fact?.kind === 'balances' && fact.missing.length) {
    throw new Error('余额明细未读全，请使用 view="incomplete"');
  }

  // 5. 四类合法发布出口：帮助文案 / 手机购物预览 / 完整总额 / 偏好保存回执
  if (selection?.replyTo === 'help') return { answer: help, card: null };
  if (fact?.kind === 'phone_readiness') return publishPhone(fact);
  if (fact?.kind === 'total') {
    return { answer: `${scopeNames[fact.scope]}的余额为 ${fact.amount} 元。`, card: null };
  }
  if (fact?.kind === 'preference') {
    return { answer: `已记住，以后默认查询${scopeNames[fact.preference.scope]}。`, card: null };
  }

  // 引用了不存在的编号或未汇总的普通余额明细，一律打回
  throw new Error('请引用本轮可发布的工具结果');
}

/** 仅需纯文本回答的便捷包装函数（供部分单元测试直接调用） */
export function publish(content: string | null, facts: Map<string, Fact>): string {
  return publishReply(content, facts).answer;
}
