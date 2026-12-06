/**
 * 苹果手机购物与预览卡专项单元测试（运行命令：npm test）
 *
 * 验证的核心业务边界：
 * 1. 预算边界值（5000 / 9999.99 超预算；10000 / 20000 / 50000 允许购买且卡片价格永远是售价 10000.00）
 * 2. 余额不足（支付宝 5000 < 10000）拒绝出卡
 * 3. 参数篡改防御（模型改预算或改钱包会被工具打回；模型自己塞 card 字段会被 publishReply 打回）
 * 4. 记忆隔离（之前存过“以后只看支付宝”不会影响“用银行卡买手机”）、无预算可省略、多钱包混买拒出卡、超时不误判
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runTurn } from '../src/graph.ts';
import { openMemory } from '../src/memory.ts';
import { demoModel } from '../src/models/demo.ts';
import { publishReply } from '../src/harness.ts';
import { runTool } from '../src/tools.ts';
import { scopeNames, type Fact, type ToolCall } from '../src/types.ts';

test('同一部手机按预算与选定钱包出卡，用售价预填，即使预算更高也只计一部的价格', async (t) => {
  const memory = openMemory(':memory:');
  t.after(() => memory.close());

  // 覆盖临界点：9999.99 差 1 分钱超预算；10000 刚好够；50000 预算高但卡片仍只填 10000.00
  for (const [wallet, budget, decision] of [
    ['bank', '5000', 'over_budget'],
    ['bank', '9999.99', 'over_budget'],
    ['bank', '10000', 'ready'],
    ['bank', '20000', 'ready'],
    ['bank', '50000', 'ready'],
    ['alipay', '20000', 'insufficient_balance'],
  ] as const) {
    const question = `用${scopeNames[wallet]}买一部苹果手机，预算 ${budget} 元。`;
    const out = await runTurn({ memory, model: demoModel() }, 'a', question);

    assert.equal(out.status, 'ok');
    assert.equal(out.steps, 2);

    const tools = out.trace.filter((step) => step.node === 'tools');
    assert.deepEqual(
      tools.map((step) => step.title),
      ['check_phone_purchase'],
    );

    const detail = tools[0].detail as { request: ToolCall; result: Extract<Fact, { kind: 'phone_readiness' }> };
    assert.deepEqual(JSON.parse(detail.request.function.arguments), { sku: 'demo-iphone', wallet, budget });
    assert.equal(detail.result.decision, decision);
    assert.equal(detail.result.available, wallet === 'bank' ? '45000.00' : '5000.00');

    const publication = out.trace.find((step) => step.node === 'publish')?.detail as { card: unknown };
    assert.deepEqual(publication.card, out.card);

    if (decision === 'ready') {
      assert.deepEqual(out.card?.prefill, {
        sku: 'demo-iphone',
        quantity: 1,
        price: '10000.00',
        currency: 'CNY',
        wallet,
      });
    } else {
      assert.equal(out.card, null);
    }
  }
});

test('工具核对本轮原话，发布端拒绝模型自带的卡片', (t) => {
  const memory = openMemory(':memory:');
  t.after(() => memory.close());
  const facts = new Map<string, Fact>();
  const ctx = { memory, facts, userId: 'a', question: '用银行卡买苹果手机，预算 5,000 元。' };

  const request = (budget: string | null, wallet = 'bank'): ToolCall => ({
    type: 'function',
    id: 'read',
    function: {
      name: 'check_phone_purchase',
      arguments: JSON.stringify({ sku: 'demo-iphone', wallet, budget }),
    },
  });

  // 模型擅自篡改预算（20000 / null）或偷换钱包（alipay）全部打回
  assert.equal(runTool(request('20000'), ctx).ok, false);
  assert.equal(runTool(request(null), ctx).ok, false);
  assert.equal(runTool(request('5000', 'alipay'), ctx).ok, false);
  // 只有忠实还原用户原话（bank + 5000）才放行
  assert.equal(runTool(request('5000'), ctx).ok, true);

  // 禁止模型在最终 JSON 里私自塞 card 字段
  assert.throws(() => publishReply('{"replyTo":"f1","card":{"type":"phone_purchase_preview"}}', facts), /卡片由后端/);
  // 正常提交 f1 时，由于预算 5000 < 10000，后端发布层返回 card: null
  assert.equal(publishReply('{"replyTo":"f1"}', facts).card, null);
});

test('预算可省略，购物使用本次点名的唯一钱包，银行卡超时时仍可读取支付宝', async (t) => {
  const memory = openMemory(':memory:');
  t.after(() => memory.close());
  const deps = { memory, model: demoModel() };

  // 先存“查余额默认只看支付宝”，再验证“用银行卡买苹果手机”不会被历史查账偏好带偏
  await runTurn(deps, 'a', '以后只看支付宝');
  const ready = await runTurn(deps, 'a', '用银行卡买苹果手机');
  assert.equal(ready.card?.prefill.wallet, 'bank');

  // 未点名钱包、同时点名两个钱包、非法三位小数预算，均不出卡
  for (const question of [
    '买苹果手机',
    '用银行卡和支付宝买苹果手机',
    '用银行卡买苹果手机，预算 1.001 元',
  ]) {
    assert.equal((await runTurn(deps, 'a', question)).card, null);
  }

  // 银行卡超时时买手机：明确提示读取超时，不出卡；此时用支付宝买手机仍能正常读到支付宝余额
  const missing = await runTurn(deps, 'a', '用银行卡买苹果手机', 'bank_timeout');
  assert.equal(missing.card, null);
  assert.match(missing.answer, /银行卡读取超时/);

  const known = await runTurn(deps, 'a', '用支付宝买苹果手机', 'bank_timeout');
  assert.match(known.answer, /支付宝可用 5000.00 元，余额不足/);
});
