import { scopeNames, type Assistant, type Fact, type Message, type PublishedReply, type Trace } from './types.ts';
import { publishPhone } from './phone.ts';
import { runTool, type ToolContext } from './tools.ts';

export const maxModelSteps = 6;
export const help = '可以问“我的余额有多少”，说“以后只看支付宝”保存查询范围，或点名付款钱包，例如“用银行卡买一部苹果手机，预算 20000 元”。';

// tool_call_id 配对协议消息；ref 则把业务数据绑定到当前轮的证据。两者用途不同。
export function returnToolResults(reply: Assistant, ctx: ToolContext, messages: Message[], trace: Trace[]) {
  const calls = reply.tool_calls ?? [];
  const ids = new Set(calls.map(call => call.id));
  if (calls.length > 4 || ids.size !== calls.length) throw new Error('单步工具请求过多或 ID 重复');
  for (const call of calls) {
    const result = runTool(call, ctx);
    // 例如 call_read 发起查账，这里就用同一个 ID 回应它。content 里同时带回明细和结果编号 f1。
    const message: Message = { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) };
    // graph.ts 下一次调用 model.next 时会把这个数组传进去；此处就是工具结果回到模型的交接点。
    messages.push(message);
    trace.push({ node: 'tools', title: call.function.name, detail: { request: call, result, message } });
  }
}

// 模型只提交要引用的结果。将金额与范围一起从同一条工具证据渲染，避免模型编数字。
export function publishReply(content: string | null, facts: Map<string, Fact>): PublishedReply {
  let selection;
  try { selection = JSON.parse(content ?? ''); } catch { throw new Error('请返回 {"replyTo":"ref"}'); }
  if (selection && typeof selection === 'object' && 'card' in selection) {
    throw new Error('请仅提交结果引用。卡片由后端根据本轮查询结果生成');
  }
  const fact = facts.get(selection?.replyTo);
  // 同一轮已知全部钱包没读齐。即使后来单查支付宝成功，也必须向客户交代原查询的缺口。
  const incompleteAll = [...facts].find(([, item]) =>
    item.kind === 'balances' && item.scope === 'all' && item.missing.length > 0);
  if (incompleteAll && !(fact?.kind === 'balances' && fact.scope === 'all' && fact.missing.length)) {
    throw new Error(`全部钱包未读全，请引用 ${incompleteAll[0]} 并使用 view="incomplete"`);
  }
  if (selection?.view === 'incomplete') {
    if (fact?.kind !== 'balances' || !fact.missing.length) throw new Error('incomplete 需要引用本轮未读全的余额明细');
    // 金额只跟随已成功读取的钱包；只查银行卡且超时时，rows 为空，回复中不会出现任何金额。
    const known = fact.rows.map(row => `目前查到${scopeNames[row.wallet]}有 ${row.amount} 元`);
    const gaps = fact.missing.map(({ wallet }) => `${scopeNames[wallet]}读取超时`);
    return { answer: [...known, ...gaps, '暂时无法确认总额'].join('，') + '。', card: null };
  }
  if (fact?.kind === 'balances' && fact.missing.length) throw new Error('余额明细未读全，请使用 view="incomplete"');
  if (selection?.replyTo === 'help') return { answer: help, card: null };
  if (fact?.kind === 'phone_readiness') return publishPhone(fact);
  if (fact?.kind === 'total') return { answer: `${scopeNames[fact.scope]}的余额为 ${fact.amount} 元。`, card: null };
  if (fact?.kind === 'preference') return { answer: `已记住，以后默认查询${scopeNames[fact.preference.scope]}。`, card: null };
  throw new Error('请引用本轮可发布的工具结果');
}

// 只关注回答文本的调用方沿用原入口，校验与带卡片的发布共用一份实现。
export function publish(content: string | null, facts: Map<string, Fact>): string {
  return publishReply(content, facts).answer;
}
