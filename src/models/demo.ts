import type { Assistant, Message, Model } from '../types.ts';
import { explicitPreference } from '../tools.ts';
import { phoneTerms } from '../phone.ts';

// 模型协议里的 arguments 是 JSON 字符串。这里仅生成调用请求，实际函数稍后由后端执行。
function tool(name: string, args: Record<string, unknown>, id: string): Assistant {
  return { role: 'assistant', content: null, tool_calls: [
    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] };
}

function final(replyTo: string): Assistant {
  return { role: 'assistant', content: JSON.stringify({ replyTo }) };
}

// 离线替身只看传给模型的消息。它发出与真模型相同的 tool_calls，不能执行工具。
export function demoModel(options: { ignoreMemory?: boolean } = {}): Model {
  return { async next(messages: Message[]) {
    const last = messages.at(-1)!;
    if (last.role === 'tool') {
      const result = JSON.parse(last.content);
      if (!result.ok) return final('help');
      if (result.kind === 'balances') {
        // 决策依据来自工具返回的 missing。模型无须知道页面选了哪种模拟场景。
        if (result.missing.length) {
          return { role: 'assistant', content: JSON.stringify({ replyTo: result.ref, view: 'incomplete' }) };
        }
        return tool('sum_balances', { ref: result.ref }, 'call_sum');
      }
      return final(result.ref);
    }
    if (last.role !== 'user') return final('help');
    const text = last.content;
    const terms = phoneTerms(text);
    if (terms) return tool('check_phone_purchase', terms, 'call_readiness');
    const preference = explicitPreference(text);
    if (preference) return tool('remember_scope', { scope: preference, quote: text }, 'call_remember');
    if (!/余额|多少钱|多少元|有多少/.test(text) || /苹果手机|iPhone/i.test(text)) return final('help');
    // 走到这里说明命中了余额问题。先读默认钱包，再让客户本句点名的钱包覆盖它。
    const background = messages.find(message => message.role === 'system' && message.content.startsWith('{'));
    const saved = JSON.parse(background?.content ?? '{}').defaultScope;
    // eval:broken 故意跳过已保存的范围，用来重现“记住了支付宝，却查了全部钱包”。
    let scope = options.ignoreMemory ? 'all' : saved ?? 'all';
    const alipay = text.includes('支付宝');
    const bank = text.includes('银行卡');
    if ((alipay && bank) || /全部|所有|两个钱包/.test(text)) scope = 'all';
    else if (alipay) scope = 'alipay';
    else if (bank) scope = 'bank';
    return tool('get_balances', { scope }, 'call_read');
  } };
}
