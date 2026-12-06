/**
 * 服务端 HTTP 入口（整个系统的“前台接待”）
 *
 * 职责：
 * 1. 根据环境变量 MODEL_MODE 决定装配“离线脚本模型（demo）”还是“真实大模型（live）”
 * 2. 打开本地 SQLite 持久化记忆库（data/memory.sqlite）
 * 3. 托管静态前端页面（web/index.html、app.js、style.css）
 * 4. 暴露两个接口：
 *    - GET  /api/session：告诉前端当前是 demo 还是 live 模式，以及数据库里已保存的偏好
 *    - POST /api/turn：接收前端问题，校验入参，调用 runTurn 跑完一整轮 Agent 循环并返回结果
 *
 * 重点学习点：
 * - 身份（userId）由服务端直接定死/从登录态获取，绝不相信前端或模型传进来的 userId。
 * - 无论 demo 还是 live 模式，往下走的 graph / harness / tools / memory 全是同一套代码。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openMemory } from './src/memory.ts';
import { runTurn } from './src/graph.ts';
import { demoModel } from './src/models/demo.ts';
import { liveModel } from './src/models/live.ts';

// 1. 读取运行模式（默认 demo 离线模式，可在 .env.local 里改为 live）
const mode = process.env.MODEL_MODE ?? 'demo';
if (!['demo', 'live'].includes(mode)) throw new Error('MODEL_MODE 只支持 demo 或 live');

// 2. 依赖注入：两种模型都实现同一个 Model 接口（只有一个 next(messages, tools) 方法）
//    所以切换模式后，底层的工具执行、记忆读写、发布校验完全不需要改一行代码。
const model = mode === 'live' ? liveModel(process.env) : demoModel();

// 3. 初始化 SQLite 持久化数据库（重启服务后偏好不会丢）
const dir = new URL('./data/', import.meta.url);
mkdirSync(dir, { recursive: true });
const memory = openMemory(fileURLToPath(new URL('memory.sqlite', dir)));

// 教学版固定本地用户 ID；真实生产项目里，这里应从 Cookie / JWT 会话中解析可信用户身份
const userId = 'local-learner';
const port = Number(process.env.PORT ?? 4317);
const host = '127.0.0.1';

// 静态前端文件白名单映射：路由路径 -> [文件名, Content-Type]
const assets: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};

/** 统一的 JSON 响应工具，禁用缓存（no-store）避免读到过期的余额或偏好 */
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

/**
 * 处理 POST /api/turn：跑完一轮完整的 Agent 对话
 * 包含基础安全护栏：同源校验、Content-Type 校验、请求体大小上限（8 KB）、参数合法性校验
 */
async function turn(req: IncomingMessage, res: ServerResponse) {
  // 防跨站请求：只接受来自本页 Origin 的调用
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
    return json(res, 403, { error: '仅接受本页请求' });
  }
  if (!req.headers['content-type']?.startsWith('application/json')) {
    return json(res, 415, { error: '请发送 JSON' });
  }

  // 逐块读取请求体，超过 8 KB 直接返回 413 拒绝，防止大包打爆内存
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 8192) return json(res, 413, { error: '请求太长' });
    chunks.push(chunk);
  }

  // 解析 JSON 并校验用户问题长度（1 ~ 500 字）
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return json(res, 400, { error: 'JSON 格式错误' });
  }
  if (typeof input?.question !== 'string' || !input.question.trim() || input.question.length > 500) {
    return json(res, 400, { error: '请输入 1 至 500 字的问题' });
  }

  // scenario 只用于教学演练：'normal' 读正常账本，'bank_timeout' 模拟本次银行卡接口超时
  const scenario = input.scenario === undefined ? 'normal' : input.scenario;
  if (scenario !== 'normal' && scenario !== 'bank_timeout') {
    return json(res, 400, { error: '未知的账本场景' });
  }

  // 从 HTTP 层正式进入 Agent 状态机（src/graph.ts）
  // 注意：本教学项目是一次性等全部循环跑完再返回 JSON；生产项目通常会改为 SSE 流式推送
  const result = await runTurn({ model, memory }, userId, input.question.trim(), scenario);

  // 这一轮对话可能刚执行了 remember_scope 修改偏好，所以返回前重新读一次 SQLite 同步给页面左下角
  json(res, 200, { ...result, memory: memory.read(userId) });
}

// 启动原生 Node HTTP 服务（仅绑定 127.0.0.1 本地回环地址）
const server = createServer(async (req, res) => {
  try {
    const path = req.url ?? '/';
    if (req.method === 'POST' && path === '/api/turn') return await turn(req, res);
    if (req.method === 'GET' && path === '/api/session') return json(res, 200, { mode, memory: memory.read(userId) });
    if (req.method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      const body = readFileSync(new URL(`./web/${file}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return res.end(body);
    }
    json(res, 404, { error: '未找到' });
  } catch {
    json(res, 500, { error: '服务器未能完成请求' });
  }
});

server.on('error', (error) => {
  console.error(error.message);
  memory.close();
  process.exitCode = 1;
});

server.listen(port, host, () => {
  const address = server.address();
  console.log(`iPhone Agent Lab · http://${host}:${typeof address === 'object' ? address?.port : port} · ${mode}`);
});
