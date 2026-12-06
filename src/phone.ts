/**
 * 苹果手机购物资格检查与预览卡发布（演示“代码规则 vs 模型判断”和“后端控卡”）
 *
 * 重点学习点：
 * 1. 模型只负责理解自然语言、提取出 { sku, wallet, budget }；
 *    但售价是多少、预算够不够、余额够不够、能不能出购物预览卡，全部由本文件里的确定性代码裁决。
 * 2. 业务边界隔离：买手机只检查本轮点名的【唯一】钱包，绝不把另一个钱包的钱自动拼过来凑数，
 *    也不会偷偷挪用之前保存的“查余额默认偏好”。
 * 3. 风险分级（L2 预览卡）：条件全满足时只输出 `phone_purchase_preview` 预览卡让前端展示，
 *    不直接扣款（真正的 L3 扣款需要用户点击确认按钮走幂等下单接口）。
 */
import { scopeNames, type LedgerScenario, type PhoneReadiness, type PublishedReply, type Wallet } from './types.ts';
import { readBalances, toCents } from './wallets.ts';

/** 模拟商品目录：固定一部售价 10,000 元的苹果手机 */
const phone = {
  sku: 'demo-iphone',
  name: '苹果手机（iPhone）',
  price: '10000.00',
  currency: 'CNY',
} as const;

/**
 * 教学用原话解析器：从本轮问题中提取商品、唯一付款钱包和可选预算。
 * 说明：教学项目用正则严格复核模型入参，防止模型瞎改用户的预算或钱包；
 * 真实生产场景口语更灵活，通常改用 Schema 校验 + 预览卡让用户肉眼二次确认。
 */
export function phoneTerms(question: string) {
  // 去掉空白和句尾客套词（如“，可以吗？”）
  let text = question.replace(/\s+/g, '').replace(/[,，]?可以吗[？?。]?$/, '').replace(/[？?。]$/, '');

  // 提取可选预算（支持千分位逗号和最多 2 位小数，如“预算 20,000 元”或“预算 9999.99 元”）
  const budgetPattern = /预算((?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.\d{1,2})?)元/;
  const match = budgetPattern.exec(text);
  const budget = match ? match[1].replaceAll(',', '') : null;
  if (match) text = text.replace(match[0], '').replace(/^[,，]|[,，]$/g, '');

  // 必须明确点名“支付宝”或“银行卡”之一，且只买一部苹果手机
  const purchase = /^(?:我想|我要|我)?用(支付宝|银行卡)买(?:一部|一台)?(?:苹果手机|iPhone)$/i.exec(text);
  if (!purchase) return null;

  const wallet: Wallet = purchase[1] === '支付宝' ? 'alipay' : 'bank';
  return { sku: phone.sku, wallet, budget };
}

/**
 * 工具 `check_phone_purchase` 的后端核心实现：
 * 1. 复核模型传来的 sku / wallet / budget 是否与本轮用户原话一致
 * 2. 通过共用账本 readBalances 读取该钱包余额
 * 3. 按优先级做出四选一裁决：钱包超时 -> 超预算 -> 余额不足 -> 可以购买（ready）
 */
export function checkPhonePurchase(
  args: Record<string, unknown>,
  question: string,
  scenario?: LedgerScenario,
): PhoneReadiness {
  const terms = phoneTerms(question);
  if (!terms || args.sku !== terms.sku || args.wallet !== terms.wallet || args.budget !== terms.budget) {
    throw new Error('请使用本轮客户指定的苹果手机、钱包和预算。没有给预算时传 null');
  }

  // 只查客户点名的这一个钱包（若银行卡超时，account.rows 为空，available 为 null）
  const account = readBalances(terms.wallet, scenario);
  const available = account.rows[0]?.amount ?? null;

  // 严格按分（BigInt）比较售价、预算和可用余额
  let decision: PhoneReadiness['decision'] = 'ready';
  if (available === null) {
    decision = 'wallet_unavailable';
  } else if (terms.budget !== null && toCents(terms.budget) < toCents(phone.price)) {
    decision = 'over_budget';
  } else if (toCents(available) < toCents(phone.price)) {
    decision = 'insufficient_balance';
  }

  return {
    kind: 'phone_readiness',
    ...phone,
    wallet: terms.wallet,
    budget: terms.budget,
    available,
    decision,
    source: `demo-catalog+${account.source}`,
    asOf: account.asOf,
  };
}

/**
 * 发布层（src/harness.ts）调用此函数，根据后端裁决结果生成最终回复文案与可选购物预览卡。
 * 注意：无论用户预算说了 20,000 还是 50,000，卡片预填金额永远取商品真实售价 `fact.price`（10000.00）！
 */
export function publishPhone(fact: PhoneReadiness): PublishedReply {
  const wallet = scopeNames[fact.wallet];
  switch (fact.decision) {
    case 'wallet_unavailable':
      return { answer: `${wallet}读取超时，暂时无法确认能否购买这部苹果手机。`, card: null };
    case 'over_budget':
      return { answer: `这部苹果手机售价 ${fact.price} 元，超出了你的 ${fact.budget} 元预算。`, card: null };
    case 'insufficient_balance':
      return { answer: `这部苹果手机售价 ${fact.price} 元，${wallet}可用 ${fact.available} 元，余额不足。`, card: null };
    case 'ready':
      return {
        answer: `这部苹果手机售价 ${fact.price} 元，可以使用${wallet}。请查看购物预览卡。`,
        card: {
          type: 'phone_purchase_preview',
          name: fact.name,
          prefill: {
            sku: fact.sku,
            quantity: 1,
            price: fact.price,
            currency: fact.currency,
            wallet: fact.wallet,
          },
        },
      };
  }
}
