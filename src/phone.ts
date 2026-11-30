import { scopeNames, type LedgerScenario, type PhoneReadiness, type PublishedReply, type Wallet } from './types.ts';
import { readBalances, toCents } from './wallets.ts';

const phone = { sku: 'demo-iphone', name: '苹果手机（iPhone）', price: '10000.00', currency: 'CNY' } as const;

// 离线课堂只覆盖一部手机、一个明确的钱包和可选预算。这样能用客户原话复核模型的工具参数。
export function phoneTerms(question: string) {
  let text = question.replace(/\s+/g, '').replace(/[,，]?可以吗[？?。]?$/, '').replace(/[？?。]$/, '');
  const budgetPattern = /预算((?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.\d{1,2})?)元/;
  const match = budgetPattern.exec(text);
  const budget = match ? match[1].replaceAll(',', '') : null;
  if (match) text = text.replace(match[0], '').replace(/^[,，]|[,，]$/g, '');
  const purchase = /^(?:我想|我要|我)?用(支付宝|银行卡)买(?:一部|一台)?(?:苹果手机|iPhone)$/i.exec(text);
  if (!purchase) return null;
  const wallet: Wallet = purchase[1] === '支付宝' ? 'alipay' : 'bank';
  return { sku: phone.sku, wallet, budget };
}

export function checkPhonePurchase(args: Record<string, unknown>, question: string, scenario?: LedgerScenario): PhoneReadiness {
  const terms = phoneTerms(question);
  if (!terms || args.sku !== terms.sku || args.wallet !== terms.wallet || args.budget !== terms.budget) {
    throw new Error('请使用本轮客户指定的苹果手机、钱包和预算。没有给预算时传 null');
  }
  // 购物只读客户点名的钱包。另一个账户的钱不能自动拼过来凑足售价。
  const account = readBalances(terms.wallet, scenario);
  const available = account.rows[0]?.amount ?? null;
  let decision: PhoneReadiness['decision'] = 'ready';
  if (available === null) decision = 'wallet_unavailable';
  else if (terms.budget !== null && toCents(terms.budget) < toCents(phone.price)) decision = 'over_budget';
  else if (toCents(available) < toCents(phone.price)) decision = 'insufficient_balance';
  return {
    kind: 'phone_readiness', ...phone, wallet: terms.wallet, budget: terms.budget, available, decision,
    source: `demo-catalog+${account.source}`, asOf: account.asOf,
  };
}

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
          type: 'phone_purchase_preview', name: fact.name,
          prefill: { sku: fact.sku, quantity: 1, price: fact.price, currency: fact.currency, wallet: fact.wallet },
        },
      };
  }
}
