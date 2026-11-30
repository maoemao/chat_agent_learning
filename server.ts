import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openMemory } from './src/memory.ts';
import { runTurn } from './src/graph.ts';
import { demoModel } from './src/models/demo.ts';
import { liveModel } from './src/models/live.ts';

const mode = process.env.MODEL_MODE ?? 'demo';
if (!['demo', 'live'].includes(mode)) throw new Error('MODEL_MODE 只支持 demo 或 live');
// 两种模型都提供 next(messages, tools)。切换模式后，底下的工具执行和记忆读写走同一条链路。
const model = mode === 'live' ? liveModel(process.env) : demoModel();
const dir = new URL('./data/', import.meta.url);
mkdirSync(dir, { recursive: true });
const memory = openMemory(fileURLToPath(new URL('memory.sqlite', dir)));
const userId = 'local-learner';
const port = Number(process.env.PORT ?? 4317);
const host = '127.0.0.1';
const assets: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
};

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function turn(req: IncomingMessage, res: ServerResponse) {
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: '仅接受本页请求' });
  if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: '请发送 JSON' });
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 8192) return json(res, 413, { error: '请求太长' });
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString()); } catch { return json(res, 400, { error: 'JSON 格式错误' }); }
  if (typeof input?.question !== 'string' || !input.question.trim() || input.question.length > 500) {
    return json(res, 400, { error: '请输入 1 至 500 字的问题' });
  }
  // 从 HTTP 进入普通 TypeScript 函数。把服务端选定的模型、记忆库和用户 ID 传给本轮对话。
  const scenario = input.scenario === undefined ? 'normal' : input.scenario;
  if (scenario !== 'normal' && scenario !== 'bank_timeout') return json(res, 400, { error: '未知的账本场景' });
  const result = await runTurn({ model, memory }, userId, input.question.trim(), scenario);
  // 一轮可能刚保存了偏好，所以在返回给页面前再读一次 SQLite。
  json(res, 200, { ...result, memory: memory.read(userId) });
}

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
  } catch { json(res, 500, { error: '服务器未能完成请求' }); }
});
server.on('error', (error) => { console.error(error.message); memory.close(); process.exitCode = 1; });
server.listen(port, host, () => {
  const address = server.address();
  console.log(`iPhone Agent Lab · http://${host}:${typeof address === 'object' ? address?.port : port} · ${mode}`);
});
