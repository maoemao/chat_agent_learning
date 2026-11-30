import type { Assistant, Model, ToolCall } from '../types.ts';

function isCall(value: unknown): value is ToolCall {
  if (!value || typeof value !== 'object') return false;
  const call = value as Partial<ToolCall>;
  return call.type === 'function' && typeof call.id === 'string' && call.id.length > 0
    && typeof call.function?.name === 'string' && typeof call.function.arguments === 'string';
}

export function liveModel(env: NodeJS.ProcessEnv): Model {
  const { MODEL_BASE_URL, MODEL_NAME, MODEL_API_KEY } = env;
  if (!MODEL_BASE_URL || !MODEL_NAME || !MODEL_API_KEY) {
    throw new Error('live 模式需要在 .env.local 设置 MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY');
  }
  const url = new URL(MODEL_BASE_URL.replace(/\/+$/, '') + '/chat/completions');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('远端模型请使用 HTTPS 基址');
  }
  return { async next(messages, tools) {
    // 真实模式把 messages 和工具说明发给模型服务。tool_choice 为 auto，模型可请求工具，也可直接提交回复。
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MODEL_API_KEY}` },
      body: JSON.stringify({ model: MODEL_NAME, messages, tools, tool_choice: 'auto' }),
    });
    if (!response.ok) throw new Error(`模型服务返回 HTTP ${response.status}`);
    const message = (await response.json()).choices?.[0]?.message;
    const calls = message?.tool_calls ?? [];
    if (message?.role !== 'assistant' || !Array.isArray(calls) || !calls.every(isCall)
        || (message.content != null && typeof message.content !== 'string')) {
      throw new Error('模型响应格式不符合 Chat Completions 工具协议');
    }
    const answer: Assistant = { role: 'assistant', content: message.content ?? null };
    if (calls.length) answer.tool_calls = calls;
    return answer;
  } };
}
