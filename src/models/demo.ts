/**
 * 离线脚本模型替身（MODEL_MODE=demo 时的默认实现）
 *
 * 为什么要写一个“假模型”？
 * 1. 零成本、零网络延迟、100% 确定性：让你在离线状态下反复单步调试 Harness / Tools / SQLite / Publish 链路。
 * 2. 严格遵守真模型协议：它**只看**传入的 `messages`，自己**绝不执行**查账或写库，
 *    而是像真实大模型一样吐出标准格式的 `tool_calls` 或最终 `{"replyTo":"f2"}`，交给后端去跑。
 * 3. 支持故障注入：`options.ignoreMemory = true`（对应 `npm run eval:broken`）用来模拟模型“忘了看记忆”的真实 Bug。
 */
import type { Assistant, Message, Model } from '../types.ts';
import { explicitPreference } from '../tools.ts';
import { phoneTerms } from '../phone.ts';

/** 辅助函数：构造一条标准的“请求调用工具”的 assistant 消息（注意 arguments 必须是 JSON 字符串） */
function tool(name: string, args: Record<string, unknown>, id: string): Assistant {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  };
}

/** 辅助函数：构造一条“提交最终证据引用”的 assistant 消息 */
function final(replyTo: string): Assistant {
  return { role: 'assistant', content: JSON.stringify({ replyTo }) };
}

/**
 * 创建离线脚本模型。
 * @param options.ignoreMemory 设为 true 时故意忽略 SQLite 读出的默认钱包偏好，用于 eval:broken 教学演示
 */
export function demoModel(options: { ignoreMemory?: boolean } = {}): Model {
  return {
    async next(messages: Message[]) {
      const last = messages.at(-1)!;

      // ==================== 情况 A：刚收到后端回填的 tool 结果 ====================
      if (last.role === 'tool') {
        const result = JSON.parse(last.content);
        if (!result.ok) return final('help');

        // 如果刚查完余额（get_balances）：
        if (result.kind === 'balances') {
          // 看到 missing 非空（例如银行卡超时），直接按 incomplete 视图提交原引用，绝不请求求和
          if (result.missing.length) {
            return {
              role: 'assistant',
              content: JSON.stringify({ replyTo: result.ref, view: 'incomplete' }),
            };
          }
          // 明细完整时，发起第 2 步工具调用：把 ref 交给 sum_balances 让后端按分求和
          return tool('sum_balances', { ref: result.ref }, 'call_sum');
        }

        // 其他工具（sum_balances / remember_scope / check_phone_purchase）完成后，直接提交它的 ref 去发布
        return final(result.ref);
      }

      // ==================== 情况 B：首次看到用户提问（user 消息） ====================
      if (last.role !== 'user') return final('help');
      const text = last.content;

      // 意图 1：买苹果手机 -> 调 check_phone_purchase
      const terms = phoneTerms(text);
      if (terms) return tool('check_phone_purchase', terms, 'call_readiness');

      // 意图 2：明确设置默认钱包（如“以后只看支付宝”）-> 调 remember_scope
      const preference = explicitPreference(text);
      if (preference) return tool('remember_scope', { scope: preference, quote: text }, 'call_remember');

      // 意图 3：不是问余额，或者提到了手机但格式不对 -> 返回帮助提示
      if (!/余额|多少钱|多少元|有多少/.test(text) || /苹果手机|iPhone/i.test(text)) {
        return final('help');
      }

      // 意图 4：问余额 -> 按“当次点名 > 持久记忆 > 默认 all”决定 scope
      const background = messages.find(
        (message) => message.role === 'system' && message.content.startsWith('{'),
      );
      const saved = JSON.parse(background?.content ?? '{}').defaultScope;

      // eval:broken 开关：故意丢掉 saved 偏好，强行查 all，用来重现“记住了支付宝却查了全部”的 Bug
      let scope = options.ignoreMemory ? 'all' : saved ?? 'all';

      // 若用户本句明确点名了某个钱包，则本次查询覆盖默认记忆（不修改数据库）
      const alipay = text.includes('支付宝');
      const bank = text.includes('银行卡');
      if ((alipay && bank) || /全部|所有|两个钱包/.test(text)) scope = 'all';
      else if (alipay) scope = 'alipay';
      else if (bank) scope = 'bank';

      return tool('get_balances', { scope }, 'call_read');
    },
  };
}
