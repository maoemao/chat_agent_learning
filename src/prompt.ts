/**
 * 系统提示词与初始上下文拼装（Context Engineering 入口）
 *
 * 重点学习点：
 * 1. 静态规则放第 1 条 system 消息，动态的用户偏好放第 2 条 system 消息——这种“不变在前、变化在后”的排布
 *    天然契合大模型厂商的 Prompt Caching（前缀缓存），能省钱提速。
 * 2. 每次提问都从这 3 条干净消息重新开始，不把页面上旧的聊天记录堆进上下文，
 *    从而清晰验证“跨轮记忆靠的是 SQLite 里的 defaultScope，而不是聊天历史”。
 */
import type { Message, Preference } from './types.ts';

/**
 * 给大模型的行为规范（仅在 live 真实模型模式下起作用；demo 离线脚本的规则写死在 src/models/demo.ts 中）。
 * 里面明确约定了：
 * - 余额查询优先级：当次明确点名 > 记忆里的 defaultScope > all
 * - 严禁自己算总和、严禁自己填金额，必须先 get_balances 再 sum_balances(ref)
 * - 遇到 missing 非空（部分超时）时，直接提交 {"replyTo":"ref","view":"incomplete"}
 * - 买手机必须用当次点名的钱包，历史查询偏好不能替代付款方式
 * - 最终只能输出 JSON 引用对象，由后端 publishReply 渲染最终话术和卡片
 */
export const instructions = `你是钱包余额和苹果手机购物教学助手。每一轮带有服务端读出的钱包偏好。
一轮处理一个意图。用户问余额时，明确点名的钱包优先，否则用记忆里的 scope，没有就用 all。
先调用 get_balances 读取模拟账本。missing 为空时，用返回的 ref 调 sum_balances。不要自行填金额。
missing 非空说明查询范围未读全：保留原范围，直接输出 {"replyTo":"原查询的 ref","view":"incomplete"}，由后端列出已知金额和超时钱包。
用户明确要求以后默认看某钱包时，调用 remember_scope；quote 填本轮原话。
工具出错可按反馈重试。最终只输出 JSON 对象。完整查询和偏好回执的格式为 {"replyTo":"工具返回的 ref"}。
客户明确说用支付宝或银行卡买一部苹果手机时，调用 check_phone_purchase。sku 用 demo-iphone，wallet 用 alipay 或 bank，budget 用本轮说出的人民币金额字符串，没给预算时用 null。
购物只使用这次点名的钱包。余额查询的历史偏好不能代替付款方式。收到工具结果后只提交其 ref，由服务端按售价、预算和可用余额决定是否出卡。
普通回复的 ref 来自 sum_balances、remember_scope 或 check_phone_purchase；incomplete 回复的 ref 来自未读全的 get_balances。其他话题或含糊请求输出 {"replyTo":"help"}。`;

/**
 * 组装进入第 1 次模型决策前的初始消息数组（固定 3 条）：
 * [0] system：静态规则说明
 * [1] system：从 SQLite 读出的持久化默认范围（没存过则默认 'all'）
 * [2] user  ：本轮用户的原始提问
 */
export function initialMessages(question: string, preference: Preference | null): Message[] {
  return [
    { role: 'system', content: instructions },
    { role: 'system', content: JSON.stringify({ defaultScope: preference?.scope ?? 'all' }) },
    { role: 'user', content: question },
  ];
}
