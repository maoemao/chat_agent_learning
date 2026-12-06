/**
 * 状态机与主循环入口（Graph + Loop 的核心所在）
 *
 * 怎么读懂这个文件（前端类比）：
 * - `node` 变量就是当前所处的状态，类似前端 Reducer 的状态枚举；
 * - `switch (node)` 里的每个 case 就是一个 Graph 节点（普通函数），决定执行完下一步跳去哪；
 * - 外层的 `while (true)` 就是 Agent Loop：只要模型还想调工具，或者发布被拒需要改写，就继续转下一圈。
 *
 * 典型路径示例（「我的余额有多少」）：
 * memory(读偏好) -> model(第1次:调get_balances) -> tools(执行查账得f1)
 * -> model(第2次:调sum_balances) -> tools(执行求和得f2)
 * -> model(第3次:提交{"replyTo":"f2"}) -> publish(校验通过) -> done(返回)
 */
import type { Memory } from './memory.ts';
import { initialMessages } from './prompt.ts';
import { toolSpecs } from './tools.ts';
import { maxModelSteps, publishReply, returnToolResults } from './harness.ts';
import type { Assistant, Fact, LedgerScenario, Message, Model, TurnResult, Trace } from './types.ts';

/**
 * 执行一轮完整的用户对话。
 * 每次提问都会新建独立的 trace / facts / messages，保证本轮状态与上一轮彻底隔离。
 *
 * @param deps     依赖注入：模型适配器（demo 或 live）和 SQLite 记忆实例
 * @param userId   由服务端提供的可信用户 ID
 * @param question 本轮用户原始提问
 * @param scenario 模拟账本场景：'normal'（正常）或 'bank_timeout'（银行卡超时演练）
 */
export async function runTurn(
  deps: { model: Model; memory: Memory },
  userId: string,
  question: string,
  scenario: LedgerScenario = 'normal',
): Promise<TurnResult> {
  // 1. 本轮临时状态（State）：这轮结束就销毁，不会污染下一轮
  const trace: Trace[] = [];           // “行车记录仪”，返回给前端右侧逐条回放
  const facts = new Map<string, Fact>(); // 后端证据仓库：key 为 f1/f2...，防止模型瞎编数字
  const ctx = { userId, question, facts, memory: deps.memory, scenario };

  let messages: Message[] = [];        // 真正喂给大模型的上下文消息数组（Context）
  let reply: Assistant = { role: 'assistant', content: null };
  let node: 'memory' | 'model' | 'tools' | 'publish' = 'memory';
  let steps = 0;                       // 已调用模型的次数，用于步数预算控制
  let retried = false;                 // 发布被拒后的改写标记：每轮最多只允许改写 1 次

  // 2. 主循环（Loop）+ 状态跳转（Graph）
  try {
    while (true) {
      switch (node) {
        // 节点 1：读取 SQLite 里的持久化偏好，拼装初始的 3 条 messages
        case 'memory': {
          const saved = deps.memory.read(userId);
          messages = initialMessages(question, saved);
          // 注意这里用 [...messages] 拍一份浅拷贝快照！
          // 否则后面继续 push 新消息后，回看 trace 时会“剧透”看到未来的工具结果。
          trace.push({ node, title: '读取默认钱包', detail: { saved, messages: [...messages] } });
          node = 'model';
          break;
        }

        // 节点 2：调用模型做决策（请求工具，或直接提交发布引用）
        case 'model': {
          // 预算护栏：超过最大步数（默认 6 步）强制抛出异常进入 stop 出口
          if (steps >= maxModelSteps) throw new Error('达到模型调用上限');
          steps++;

          // 把当前累计的 messages 和工具说明书 toolSpecs 一起发给模型
          reply = await deps.model.next(messages, toolSpecs);
          trace.push({
            node,
            title: `第 ${steps} 次模型决策`,
            detail: { output: reply, input: { messages: [...messages], tools: toolSpecs } },
          });

          // 必须把模型刚返回的 assistant 消息原样放进 messages（含 tool_calls），
          // 这样下一轮才能和即将追加的 role: 'tool' 消息按 tool_call_id 配对。
          messages.push(reply);

          // 条件边（Edge）：模型请求了工具就去 tools 节点；否则去 publish 节点接受安检
          node = reply.tool_calls?.length ? 'tools' : 'publish';
          break;
        }

        // 节点 3：后端执行工具，并将结果以 role: 'tool' 塞回 messages
        case 'tools': {
          returnToolResults(reply, ctx, messages, trace);
          // 执行完回到 model 节点，让模型带着新拿到的证据做下一轮决定
          node = 'model';
          break;
        }

        // 节点 4：发布安检门（校验引用、防漏算、由后端渲染数字与卡片）
        case 'publish': {
          try {
            const published = publishReply(reply.content, facts);
            trace.push({ node, title: '回复通过校验', detail: { draft: reply.content, ...published } });
            trace.push({ node: 'done', title: '返回给客户' });
            return { status: 'ok', ...published, steps, trace };
          } catch (error) {
            // 校验没过：记录被拒原因，若还没改写过，则把反馈喂回模型让它修正一次
            const feedback = error instanceof Error ? error.message : '引用无效';
            trace.push({ node, title: '回复被拒', detail: { draft: reply.content, feedback } });

            // 改写过一次还通不过，直接强停，避免模型和安检门无限踢皮球
            if (retried) throw new Error('改写后仍未通过校验');
            retried = true;

            // 运行框架代发的纠错反馈（沿用 user 角色），无需客户在页面上重新输入
            messages.push({ role: 'user', content: `发布校验反馈：${feedback}` });
            node = 'model';
            break;
          }
        }
      }
    }
  } catch (error) {
    // 统一兜底出口（stop）：无论是步数超限、改写仍被拒还是网络异常，都体面退出并保留完整 trace
    const reason = error instanceof Error ? error.message : '执行失败';
    trace.push({ node: 'stop', title: '本轮停止', detail: { reason } });
    return {
      status: 'stopped',
      answer: '本轮未能生成可发布的回答。请查看执行记录。',
      card: null,
      steps,
      trace,
    };
  }
}
