const $ = id => document.getElementById(id);
const scopes = { all: '全部钱包', alipay: '支付宝', bank: '银行卡' };

function showMemory(memory) {
  $('memory').textContent = memory
    ? `${scopes[memory.scope]} · 客户原话「${memory.quote}」`
    : '暂无偏好。查询时默认看全部钱包。';
}
function bubble(who, text) {
  const chat = $('chat');
  chat.querySelector('.empty')?.remove();
  const p = document.createElement('p');
  p.className = who === '你' ? 'bubble user' : 'bubble';
  const name = document.createElement('strong');
  name.textContent = who;
  const body = document.createElement('span');
  body.textContent = text;
  p.append(name, body);
  chat.append(p);
  chat.scrollTop = chat.scrollHeight;
}
function showCard(card) {
  if (card?.type !== 'phone_purchase_preview') return;
  // card 为 null 时聊天里只有文字。浏览器只渲染后端允许的卡片类型，价格、预算与余额判断留在服务端。
  const panel = document.createElement('article');
  panel.className = 'phone-card';
  const title = document.createElement('h3');
  title.textContent = '苹果手机购物预览';
  const fields = document.createElement('dl');
  for (const [label, value] of [
    ['商品', card.name], ['数量', String(card.prefill.quantity)],
    ['商品价格', `${card.prefill.price} 元`], ['付款方式', scopes[card.prefill.wallet]],
  ]) {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label; dd.textContent = value;
    fields.append(dt, dd);
  }
  const preview = document.createElement('details');
  const action = document.createElement('summary');
  action.textContent = '查看预填参数';
  const params = document.createElement('pre');
  params.textContent = JSON.stringify(card.prefill, null, 2);
  preview.append(action, params);
  panel.append(title, fields, preview);
  $('chat').append(panel);
  $('chat').scrollTop = $('chat').scrollHeight;
}

const turns = [];
function keepTrace(question, result) {
  turns.push(result);
  const index = turns.length - 1;
  $('trace-turn').add(new Option(`第 ${index + 1} 轮 · ${question}`, String(index)));
  $('trace-turn').value = String(index);
  $('turn-picker').hidden = turns.length < 2;
  showTrace(result);
}
$('trace-turn').addEventListener('change', () => showTrace(turns[Number($('trace-turn').value)]));

function showTrace(result) {
  $('steps').textContent = `模型调用 ${result.steps} 次`;
  const entries = result.trace.map((step, index) => {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const node = document.createElement('span');
    node.className = 'node';
    node.textContent = `${index + 1} · ${step.node}`;
    summary.append(node, step.title);
    details.append(summary);
    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(step.detail ?? { status: result.status }, null, 2);
    details.append(pre);
    return details;
  });
  $('trace').replaceChildren(...entries);
}

const form = $('form');
form.addEventListener('submit', async event => {
  event.preventDefault();
  if ($('send').disabled) return;
  const scenario = event.submitter?.value === 'bank_timeout' ? 'bank_timeout' : 'normal';
  // 演练明确询问全部钱包，避免上次保存的“只看支付宝”缩小本次范围。偏好仍保存在 SQLite。
  const question = scenario === 'bank_timeout' ? '我的全部钱包一共有多少钱？' : $('question').value.trim();
  if (!question) return;
  for (const control of form.elements) control.disabled = true;
  bubble('你', question);
  $('steps').textContent = '';
  $('trace').textContent = '后端正在执行本轮对话…';
  try {
    // scenario 只控制本次模拟账本的可读性；模型从工具的返回数据判断该如何回答。
    const response = await fetch('/api/turn', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question, scenario }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? '请求失败');
    bubble('购物助手', result.answer);
    showCard(result.card);
    // 为本页的每次请求保留独立记录，便于对照两次发布各自返回的 card。
    keepTrace(question, result);
    showMemory(result.memory);
    $('question').value = '';
  } catch (error) {
    bubble('系统', error.message);
    $('trace').textContent = '这次请求没有返回执行记录。';
  } finally {
    for (const control of form.elements) control.disabled = false;
    $('question').focus();
  }
});
for (const button of document.querySelectorAll('.examples button[type="button"]')) {
  button.addEventListener('click', () => { $('question').value = button.dataset.question ?? button.textContent; form.requestSubmit(); });
}
try {
  const response = await fetch('/api/session');
  if (!response.ok) throw new Error();
  const session = await response.json();
  $('mode').textContent = session.mode === 'demo' ? '离线脚本模型' : '真实模型 · 模拟账本';
  showMemory(session.memory);
} catch {
  $('mode').textContent = '后端未连接'; $('memory').textContent = '读取失败';
}
