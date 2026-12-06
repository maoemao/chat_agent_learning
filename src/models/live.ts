/**
 * 真实大模型 HTTP 适配器（MODEL_MODE=live 时使用）
 *
 * 职责：
 * 将 `messages` 和 `tools` 原样发给任何兼容 OpenAI Chat Completions 原生 function tools 的服务，
 * 并把返回结果校验成统一的 `Assistant` 结构交给 `src/graph.ts`。
 *
 * 安全与健壮性细节：
 * 1. 远端地址强制要求 HTTPS（仅本机 localhost / 127.0.0.1 允许 HTTP），防 API Key 明文泄露
 * 2. 禁止自动重定向（redirect: 'error'），防止重定向时把 Authorization 头带给第三方域名
 * 3. 单次请求硬超时 20 秒（AbortSignal.timeout），防止上游卡死拖垮 Node 进程
 * 4. 严格校验模型返回体结构（isCall），不盲信外部 JSON
 */
import type { Assistant, Model, ToolCall } from '../types.ts';

/** 运行时类型守卫：校验单条 tool_call 是否符合 Chat Completions 协议 */
function isCall(value: unknown): value is ToolCall {
  if (!value || typeof value !== 'object') return false;
  const call = value as Partial<ToolCall>;
  return (
    call.type === 'function' &&
    typeof call.id === 'string' &&
    call.id.length > 0 &&
    typeof call.function?.name === 'string' &&
    typeof call.function.arguments === 'string'
  );
}

/** 根据环境变量创建真实模型适配器 */
export function liveModel(env: NodeJS.ProcessEnv): Model {
  const { MODEL_BASE_URL, MODEL_NAME, MODEL_API_KEY } = env;
  if (!MODEL_BASE_URL || !MODEL_NAME || !MODEL_API_KEY) {
    throw new Error('live 模式需要在 .env.local 设置 MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY');
  }

  // 拼接标准 /chat/completions 端点并校验传输协议安全
  const url = new URL(MODEL_BASE_URL.replace(/\/+$/, '') + '/chat/completions');
  const isLocalHttp =
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('远端模型请使用 HTTPS 基址');
  }

  return {
    async next(messages, tools) {
      // tool_choice: 'auto' 表示由模型自行决定是调工具（返回 tool_calls），还是直接结束（返回 content）
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${MODEL_API_KEY}`,
        },
        body: JSON.stringify({ model: MODEL_NAME, messages, tools, tool_choice: 'auto' }),
      });

      if (!response.ok) throw new Error(`模型服务返回 HTTP ${response.status}`);

      // 提取首条候选消息并校验字段完整性
      const message = (await response.json()).choices?.[0]?.message;
      const calls = message?.tool_calls ?? [];
      if (
        message?.role !== 'assistant' ||
        !Array.isArray(calls) ||
        !calls.every(isCall) ||
        (message.content != null && typeof message.content !== 'string')
      ) {
        throw new Error('模型响应格式不符合 Chat Completions 工具协议');
      }

      const answer: Assistant = { role: 'assistant', content: message.content ?? null };
      if (calls.length) answer.tool_calls = calls;
      return answer;
    },
  };
}
