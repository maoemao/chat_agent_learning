/**
 * 行为级自动评测脚本（Eval）
 *
 * 支持三种跑法：
 * - `npm run eval`        ：用离线模型跑 7 个核心场景（预期 7/7 通过）
 * - `npm run eval:broken` ：故意开启 `--ignore-memory`，重现“工具算对但业务答错”（预期 6/7）
 * - `npm run eval:live`   ：用 .env.local 配置的真实大模型跑同样的 7 个场景，验证提示词稳定性
 *
 * 重点学习点（为什么这才是靠谱的 Eval）：
 * 它不只用正则看“回复里有没有 5000 元”，而是同时检查四层：
 * 1. 工具调用顺序（比如超时场景严禁调 sum_balances）
 * 2. 工具实际入参（get_balances 到底传了 alipay 还是 all）
 * 3. 数据库持久化副作用（memory.read 里确实存下了偏好）
 * 4. 最终文案准确性 + 购物预览卡 prefill 载荷（失败时 card 必须为 null）
 */
import { demoModel } from '../src/models/demo.ts';
import { liveModel } from '../src/models/live.ts';
import { openMemory } from '../src/memory.ts';
import { runTurn } from '../src/graph.ts';
import { scopeNames, type Fact, type LedgerScenario, type Scope } from '../src/types.ts';

type Scenario = {
  name: string;
  setup?: string;        // 可选前置对话（例如先执行“以后只看支付宝”写入记忆）
  question: string;      // 正式评测的提问
  scope: Scope;          // 期望 get_balances 实际收到的 scope 参数
  amount: string;        // 期望回答中包含的金额
  ledger?: LedgerScenario;
};

// 第一组（4 个场景）：覆盖跨钱包合计、银行卡超时、记住偏好、当次点名覆盖记忆
const cases: Scenario[] = [
  { name: '首次查询跨钱包合计', question: '我的余额有多少', scope: 'all', amount: '50000.00' },
  {
    name: '银行卡超时，仅报告已读到的支付宝余额',
    question: '我的全部钱包一共有多少钱？',
    scope: 'all',
    amount: '5000.00',
    ledger: 'bank_timeout',
  },
  { name: '记住偏好后再次查询', setup: '以后只看支付宝', question: '我的余额有多少', scope: 'alipay', amount: '5000.00' },
  { name: '本次点名的钱包优先', setup: '以后只看支付宝', question: '我的银行卡余额有多少', scope: 'bank', amount: '45000.00' },
];

// 根据命令行参数选择被测模型
const model = process.argv.includes('--live')
  ? liveModel(process.env)
  : demoModel({ ignoreMemory: process.argv.includes('--ignore-memory') });

let passed = 0;

// ==================== 运行第一组：余额与记忆场景 ====================
for (const scenario of cases) {
  // 每个场景使用独立的内存 SQLite（':memory:'），互不干扰，也不会污染页面用的 data/memory.sqlite
  const memory = openMemory(':memory:');
  try {
    if (scenario.setup) await runTurn({ model, memory }, 'learner', scenario.setup);
    const result = await runTurn({ model, memory }, 'learner', scenario.question, scenario.ledger);

    // 从 trace 中捞出本轮实际执行过的工具记录
    const calls = result.trace.filter((entry) => entry.node === 'tools');
    const read = calls.find((entry) => entry.title === 'get_balances')?.detail as
      | { result: Partial<Extract<Fact, { kind: 'balances' }>> }
      | undefined;
    const actualScope = read?.result.scope;

    const reasons = [];
    if (result.status !== 'ok') {
      reasons.push(`回答未发布，停止原因 ${JSON.stringify(result.trace.at(-1)?.detail)}`);
    }

    // 断言工具调用序列：正常必须先查再求和；超时场景必须只查不求和
    const incomplete = scenario.ledger === 'bank_timeout';
    const expectedCalls = incomplete ? 'get_balances' : 'get_balances,sum_balances';
    if (calls.map((entry) => entry.title).join(',') !== expectedCalls) {
      reasons.push(`本题预期工具调用：${expectedCalls}`);
    }

    // 超时场景专项断言：既要检查工具返回的 rows/missing，也要检查文案不能误导成“全部钱包 5000 元”
    if (incomplete) {
      const rows = read?.result.rows ?? [];
      const missing = read?.result.missing ?? [];
      if (
        rows.length !== 1 ||
        rows[0].wallet !== 'alipay' ||
        rows[0].amount !== scenario.amount ||
        missing.length !== 1 ||
        missing[0].wallet !== 'bank' ||
        missing[0].reason !== 'timeout'
      ) {
        reasons.push('工具应分别返回支付宝明细和银行卡超时原因');
      }
      if (result.answer !== `目前查到支付宝有 ${scenario.amount} 元，银行卡读取超时，暂时无法确认总额。`) {
        reasons.push(`部分结果应说明钱包、超时和总额未知，实际为「${result.answer}」`);
      }
    }

    // 断言记忆落库、工具入参和金额输出
    if (scenario.setup && memory.read('learner')?.scope !== 'alipay') reasons.push('支付宝偏好没有保存');
    if (actualScope !== scenario.scope) {
      reasons.push(`get_balances 应传 ${scenario.scope}，实际为 ${actualScope ?? '缺失'}`);
    }
    if (!result.answer.includes(`${scenario.amount} 元`)) {
      reasons.push(`答案应含 ${scenario.amount} 元，实际为「${result.answer}」`);
    }

    if (!reasons.length) {
      passed++;
      console.log(`通过  ${scenario.name}`);
    } else {
      console.log(`失败  ${scenario.name}\n      ${reasons.join('\n      ')}`);
    }
  } finally {
    memory.close();
  }
}

// ==================== 运行第二组（3 个场景）：买苹果手机与出卡判定 ====================
const phoneCases = [
  { wallet: 'bank', budget: '5000', available: '45000.00', decision: 'over_budget', explanation: '5000 元预算' },
  { wallet: 'bank', budget: '20000', available: '45000.00', decision: 'ready', explanation: '银行卡' },
  { wallet: 'alipay', budget: '20000', available: '5000.00', decision: 'insufficient_balance', explanation: '支付宝可用 5000.00 元' },
] as const;

for (const example of phoneCases) {
  const memory = openMemory(':memory:');
  try {
    const { wallet, budget, available, decision, explanation } = example;
    const question = `用${scopeNames[wallet]}买一部苹果手机，预算 ${budget} 元。`;
    const result = await runTurn({ model, memory }, 'learner', question);

    const calls = result.trace.filter((step) => step.node === 'tools');
    const detail = calls[0]?.detail as { result?: Partial<Extract<Fact, { kind: 'phone_readiness' }>> } | undefined;
    const fact = detail?.result;
    const reasons = [];

    if (
      result.status !== 'ok' ||
      calls.length !== 1 ||
      calls[0]?.title !== 'check_phone_purchase' ||
      fact?.decision !== decision ||
      fact.wallet !== wallet ||
      fact.available !== available ||
      fact.price !== '10000.00' ||
      fact.budget !== budget
    ) {
      reasons.push('钱包、价格、预算或资格判断不符');
    }

    if (!result.answer.includes(explanation) || !result.answer.includes('10000.00 元')) {
      reasons.push(`回复与证据不符：${result.answer}`);
    }

    // 关键出卡断言：只有 ready 才能下发预览卡，且卡片金额必须是商品售价 10000.00，不是预算
    if (decision === 'ready') {
      const card = result.card;
      if (
        card?.type !== 'phone_purchase_preview' ||
        card.prefill.wallet !== wallet ||
        card.prefill.quantity !== 1 ||
        card.prefill.price !== fact?.price ||
        card.prefill.currency !== 'CNY' ||
        card.prefill.sku !== 'demo-iphone'
      ) {
        reasons.push('购物预览卡的商品、价格或付款方式不符');
      }
    } else if (result.card !== null) {
      reasons.push('条件未满足却返回了卡片');
    }

    if (reasons.length) console.log(`失败  ${question} ${reasons.join('，')}`);
    else {
      passed++;
      console.log(`通过  ${question} ${decision}`);
    }
  } finally {
    memory.close();
  }
}

const total = cases.length + phoneCases.length;
console.log(`\n${passed}/${total} 个场景通过`);
// 只要有任一场景失败，就以非 0 退出码结束进程，方便接入 CI 门禁
if (passed !== total) process.exitCode = 1;
