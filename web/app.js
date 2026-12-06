/**
 * 前端页面交互脚本（零框架原生 DOM）
 *
 * 负责四件事：
 * 1. 发送提问到 POST /api/turn（支持普通提问和“演练：银行卡超时”两种 scenario）
 * 2. 渲染左侧对话气泡，以及当后端返回 `card.type === 'phone_purchase_preview'` 时渲染购物预览卡
 * 3. 在右侧渲染后端返回的完整 `trace`（每一步的节点名、输入输出 JSON），并支持按轮次切换回看
 * 4. 在左下角实时同步 SQLite 里保存的默认钱包偏好（页面刷新也会通过 GET /api/session 读回）
 *
 * 安全亮点：所有文本均使用 `textContent` 而非 `innerHTML`，天然防御 XSS 注入。
 */
const $ = (id) => document.getElementById(id);
const scopes = { all: '全部钱包', alipay: '支付宝', bank: '银行卡' };

/** 更新左下角“已保存偏好”展示区 */
function showMemory(memory) {
  $('memory').textContent = memory
    ? `${scopes[memory.scope]} · 客户原话「${memory.quote}」`
    : '暂无偏好。查询时默认看全部钱包。';
}

/** 向左侧聊天窗口追加一条用户或助手气泡 */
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

/**
 * 渲染后端下发的购物预览卡：
 * 注意前端本身不做任何预算或余额判断——只有后端校验通过并下发 `phone_purchase_preview` 时才画卡片。
 */
function showCard(card) {
  if (card?.type !== 'phone_purchase_preview') return;

  const panel = document.createElement('article');
  panel.className = 'phone-card';
  const title = document.createElement('h3');
  title.textContent = '苹果手机购物预览';

  const fields = document.createElement('dl');
  for (const [label, value] of [
    ['商品', card.name],
    ['数量', String(card.prefill.quantity)],
    ['商品价格', `${card.prefill.price} 元`],
    ['付款方式', scopes[card.prefill.wallet]],
  ]) {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    fields.append(dt, dd);
  }

  // 折叠区展示后端预填的完整 JSON 参数，方便对照校验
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

// 在浏览器内存里保存本页历次提问的 trace，方便通过下拉框切换对比多轮执行记录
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

/** 将后端返回的 trace 数组渲染为右侧可逐层展开的 <details> 折叠列表 */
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

// 监听表单提交：同时处理普通“发送”按钮和“演练：银行卡超时”按钮
const form = $('form');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('send').disabled) return;

  // 通过 submitter.value 区分是不是点了“演练：银行卡超时”按钮
  const scenario = event.submitter?.value === 'bank_timeout' ? 'bank_timeout' : 'normal';
  const question =
    scenario === 'bank_timeout' ? '我的全部钱包一共有多少钱？' : $('question').value.trim();
  if (!question) return;

  // 请求期间禁用所有表单控件，防止连点重复提交
  for (const control of form.elements) control.disabled = true;
  bubble('你', question);
  $('steps').textContent = '';
  $('trace').textContent = '后端正在执行本轮对话…';

  try {
    const response = await fetch('/api/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, scenario }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? '请求失败');

    bubble('购物助手', result.answer);
    showCard(result.card);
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

// 绑定快捷示例按钮：点击后自动填入问题并触发表单提交
for (const button of document.querySelectorAll('.examples button[type="button"]')) {
  button.addEventListener('click', () => {
    $('question').value = button.dataset.question ?? button.textContent;
    form.requestSubmit();
  });
}

// 页面首次加载时向服务端拉取当前模式（demo / live）和 SQLite 里的持久化记忆
try {
  const response = await fetch('/api/session');
  if (!response.ok) throw new Error();
  const session = await response.json();
  $('mode').textContent = session.mode === 'demo' ? '离线脚本模型' : '真实模型 · 模拟账本';
  showMemory(session.memory);
} catch {
  $('mode').textContent = '后端未连接';
  $('memory').textContent = '读取失败';
}
