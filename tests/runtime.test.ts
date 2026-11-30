import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemory } from '../src/memory.ts';
import { demoModel } from '../src/models/demo.ts';
import { liveModel } from '../src/models/live.ts';
import { runTurn } from '../src/graph.ts';
import { runTool, toolSpecs } from '../src/tools.ts';
import { maxModelSteps, publish } from '../src/harness.ts';
import type { Fact, Model, ToolCall } from '../src/types.ts';

function call(name: string, args: unknown, id = 'sample'): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

test('查余额要经过两次工具执行，原样关联两次 tool_call_id', async t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const spy = demoModel();
  const model: Model = { async next(messages, specs) {
    const last = messages.at(-1);
    if (last?.role === 'tool') {
      const assistant = messages.at(-2);
      assert.equal(assistant?.role === 'assistant' && assistant.tool_calls?.[0]?.id, last.tool_call_id);
      assert.equal(JSON.parse(last.content).ok, true);
    }
    return spy.next(messages, specs);
  } };
  const turn = await runTurn({ model, memory }, 'a', '我的余额有多少');
  assert.equal(turn.answer, '全部钱包的余额为 50000.00 元。');
  assert.deepEqual(turn.trace.map(row => row.node), ['memory', 'model', 'tools', 'model', 'tools', 'model', 'publish', 'done']);
  assert.equal(turn.steps, 3);
});

test('重开 SQLite 后偏好仍有效，并且按用户隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iphone-lab-test-'));
  const path = join(dir, 'memory.sqlite');
  let memory = openMemory(path);
  try {
    const model = demoModel();
    const first = await runTurn({ memory, model }, 'a', '以后只看支付宝');
    assert.equal(first.status, 'ok');
    memory.close(); memory = openMemory(path);
    const second = await runTurn({ memory, model }, 'a', '我的余额有多少');
    assert.match(second.answer, /5000\.00 元/);
    assert.equal(memory.read('b'), null);
    assert.match((await runTurn({ memory, model }, 'b', '我的余额有多少')).answer, /50000\.00 元/);
    await runTurn({ memory, model }, 'a', '以后默认看全部钱包');
    assert.equal(memory.read('a')?.scope, 'all');
  } finally { memory.close(); rmSync(dir, { recursive: true }); }
});

test('拒绝假引用、额外参数与未经客户表达的写入', t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const ctx = { memory, userId: 'a', question: '我的余额有多少', facts: new Map() };
  for (const request of [
    call('sum_balances', { ref: 'old' }),
    call('get_balances', { scope: 'all', userId: 'b' }),
    call('remember_scope', { scope: 'alipay', quote: ctx.question }),
    call('unknown', {}),
  ]) assert.equal(runTool(request, ctx).ok, false);
  assert.equal(memory.read('a'), null);
});

test('错误工具参数返回给模型，发布校验反馈允许一次改写', async t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const model: Model = { async next(messages) {
    const last = messages.at(-1)!;
    if (last.role === 'tool') {
      assert.equal(JSON.parse(last.content).ok, false);
      return { role: 'assistant', content: '{"replyTo":"bad_ref"}' };
    }
    if (last.role === 'user' && last.content.startsWith('发布校验反馈')) {
      return { role: 'assistant', content: '{"replyTo":"help"}' };
    }
    return { role: 'assistant', content: null, tool_calls: [call('sum_balances', { ref: 'missing' })] };
  } };
  const result = await runTurn({ memory, model }, 'a', '我的余额有多少');
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.trace.filter(s => s.node === 'publish').map(s => s.title), ['回复被拒', '回复通过校验']);
});

test('模型持续选工具会用尽预算；持续伪造结果只能改写一次', async t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const loop: Model = { async next() { return { role: 'assistant', content: null, tool_calls: [call('get_balances', { scope: 'all' })] }; } };
  const fake: Model = { async next() { return { role: 'assistant', content: '{"replyTo":"旧引用"}' }; } };
  for (const [model, steps] of [[loop, maxModelSteps], [fake, 2]] as const) {
    const result = await runTurn({ memory, model }, 'a', '查余额');
    assert.equal(result.status, 'stopped'); assert.equal(result.steps, steps);
    assert.equal(result.trace.at(-1)?.node, 'stop');
  }
});

test('未读全的事实不能求总额，也不能改查支付宝后按全部范围发布', t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const facts = new Map<string, Fact>();
  const ctx = { facts, memory, userId: 'a', question: '我的全部钱包一共有多少钱？', scenario: 'bank_timeout' as const };
  runTool(call('get_balances', { scope: 'all' }), ctx);
  const rejected = runTool(call('sum_balances', { ref: 'f1' }), ctx);
  assert.equal(rejected.ok, false);
  assert.equal(facts.size, 1);
  assert.throws(() => publish('{"replyTo":"f1"}', facts), /未读全/);

  runTool(call('get_balances', { scope: 'alipay' }), ctx);
  runTool(call('sum_balances', { ref: 'f2' }), ctx);
  assert.throws(() => publish('{"replyTo":"f3"}', facts), /全部钱包未读全/);
  assert.throws(() => publish('{"replyTo":"help"}', facts), /全部钱包未读全/);
  assert.equal(publish('{"replyTo":"f1","view":"incomplete"}', facts),
    '目前查到支付宝有 5000.00 元，银行卡读取超时，暂时无法确认总额。');
});

test('超时按查询范围和本轮隔离：单查银行卡不报零，单查支付宝仍完整', async t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const deps = { memory, model: demoModel() };
  const missing = await runTurn(deps, 'a', '我的银行卡余额有多少？', 'bank_timeout');
  assert.equal(missing.answer, '银行卡读取超时，暂时无法确认总额。');
  const alipay = await runTurn(deps, 'a', '我的支付宝余额有多少？', 'bank_timeout');
  assert.equal(alipay.answer, '支付宝的余额为 5000.00 元。');
  const normal = await runTurn(deps, 'a', '我的全部钱包有多少钱？');
  assert.equal(normal.answer, '全部钱包的余额为 50000.00 元。');
});

test('模型把部分明细当普通答案时，发布拒绝并允许引用同一份事实改写', async t => {
  const memory = openMemory(':memory:'); t.after(() => memory.close());
  const model: Model = { async next(messages) {
    const last = messages.at(-1)!;
    if (last.role === 'tool') return { role: 'assistant', content: '{"replyTo":"f1"}' };
    if (last.role === 'user' && last.content.startsWith('发布校验反馈')) {
      assert.match(last.content, /incomplete/);
      return { role: 'assistant', content: '{"replyTo":"f1","view":"incomplete"}' };
    }
    return { role: 'assistant', content: null, tool_calls: [call('get_balances', { scope: 'all' })] };
  } };
  const out = await runTurn({ memory, model }, 'a', '我的全部钱包有多少钱？', 'bank_timeout');
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.trace.filter(step => step.node === 'publish').map(step => step.title), ['回复被拒', '回复通过校验']);
  assert.match(out.answer, /暂时无法确认总额/);
});

test('真实模型适配器向兼容接口发送 messages 和 tools，并接收原生 tool_calls', async t => {
  const tool = call('get_balances', { scope: 'all' });
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.pathname, '/v1/chat/completions');
    const body = JSON.parse(String(options.body));
    assert.equal(body.messages[0].role, 'user');
    assert.deepEqual(body.tools, toolSpecs);
    return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [tool] } }] });
  });
  const adapter = liveModel({ MODEL_BASE_URL: 'http://127.0.0.1/v1', MODEL_NAME: 'fixture', MODEL_API_KEY: 'fixture' });
  const reply = await adapter.next([{ role: 'user', content: '查询余额' }], toolSpecs);
  assert.deepEqual(reply.tool_calls, [tool]);
});
