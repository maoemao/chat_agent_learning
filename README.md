# 苹果手机购物实验室

<p align="center">
  <img src="./docs/images/agent-lab-demo.png" width="92%" alt="Chat Agent Learning 工具调用与 6 步执行记录" />
</p>

面向前端开发的 TypeScript 后端练习。用支付宝和银行卡练习余额查询、记忆与工具调用，再对照购买同一部苹果手机时后端怎样按预算、余额生成购物预览卡。

## 第一次运行

需要 Node.js 22.18 或以上。在项目目录执行：

```sh
npm run dev
```

打开 http://127.0.0.1:4317 。项目使用 Node 自带的 HTTP、SQLite 和 TypeScript 类型擦除能力，没有 npm 依赖。首次运行会创建 `data/memory.sqlite`。看到 SQLite 实验特性提示也可以继续。使用 Ctrl+C 停止服务。

默认运行**离线脚本模型**。它按示例问题返回标准的工具调用消息，方便反复观察相同路径。后端会实际执行工具、计算、写 SQLite、校验回复。选择真实模型后仍走这些代码。两种模式都使用同一份模拟账本。支付宝有 5,000 元，银行卡有 45,000 元。手机的模拟售价是 10,000 元。

### 先做三次操作

| 在页面发送 | 应看到的结果 | 右侧展开哪里 |
| --- | --- | --- |
| 我的余额有多少 | 全部钱包合计 50000.00 元 | 第一次模型决策的 `output.tool_calls`；紧接着的 `tools → get_balances` |
| 以后只看支付宝 | 保存默认查询范围 | `tools → remember_scope` 的 `quote` 和 `scope`；左下方显示已保存的原话 |
| 我的余额有多少 | 支付宝 5000.00 元 | `memory` 读到了什么；第一次模型决策是否传了 `scope: "alipay"` |

刷新页面或重启服务，再问第三句，结果仍是 5,000 元。网页中的聊天记录只保存在当前页面。后台会为每次提问新建消息数组，所以这个实验能验证偏好确实来自数据库。发送「以后默认看全部钱包」就能恢复初始查询范围。也可以问「我的银行卡余额有多少」，观察本次显式指定的钱包如何覆盖默认值；查询结束后，持久偏好仍在。

### 演练一次银行卡超时

点击页面的 **演练：银行卡超时**。按钮会问「我的全部钱包一共有多少钱？」，只给这次查询注入模拟超时。之前的默认钱包偏好继续生效于普通提问。

| 展开执行记录 | 看什么 |
| --- | --- |
| 第一次模型决策 | 客户明确问全部钱包，调用 `get_balances({scope:"all"})`。 |
| 工具 `get_balances` | `rows` 只有支付宝的 5000.00 元；`missing` 指出 `bank`（银行卡）超时；两者都在 `f1` 内。 |
| 第二次模型决策 | 看到缺口，直接提交 `{"replyTo":"f1","view":"incomplete"}`。 |
| 发布校验 | 依据 `f1` 分别说明已知金额、超时钱包和总额未知。即使模型强行请求求和，工具也会拒绝生成总额引用。 |

回到普通查询可以手动问「我的全部钱包一共有多少钱？」对照完整结果。接口调用方可以选传 `scenario: "bank_timeout"`，省略时读正常账本。

### 对照购买苹果手机的执行记录

在页面依次点击三条购物示例。每次只买一部相同的 iPhone，模拟售价都是 10,000 元。先看前两轮的预算差异，再对比后两轮的钱包差异。右侧「查看哪一轮」可以切换记录。

| 本轮钱包和预算 | 工具结论 | 页面结果 |
| --- | --- | --- |
| 银行卡，预算 5,000 元 | `over_budget`，手机售价超过预算 | 显示售价和预算，`card: null` |
| 银行卡，预算 20,000 元 | `ready`，预算和该钱包余额都能覆盖售价 | 显示购物预览卡，预填一部、10,000 元、银行卡 |
| 支付宝，预算 20,000 元 | `insufficient_balance`，支付宝只有 5,000 元 | 显示余额不足，`card: null` |

1. 展开第 2 步 `model`，看 `tool_calls` 中的 `check_phone_purchase`。模型从本轮问题取商品、钱包、预算。你也可以输入「用银行卡买一部苹果手机」，这时 `budget` 为 `null`。
2. 展开第 3 步 `tools`。后端从商品目录取售价，通过与余额查询共用的[账本](src/wallets.ts)读取本轮点名的钱包，在[购物工具](src/phone.ts)中算出 `decision`。预算是最多愿意花多少，卡片金额取商品售价。
3. 展开第 4 步 `model`。工具结果以 `role: "tool"` 回到模型。模型提交的 `{"replyTo":"f1"}` 引用本轮结果。
4. 展开第 5 步 `publish`。后端根据 `decision` 发布说明和 `card`。[前端](web/app.js)收到 `phone_purchase_preview` 才渲染卡片。展开「查看预填参数」可看到商品、数量、价格、币种和钱包。

本地预览只读模拟数据。SQLite 单独保存这组钱包的查询偏好。旧版偏好保存在原表，两个场景各自读取自己的数据。

## 把五个概念放回同一段代码

| 概念 | 在这个练习里具体指什么 | 代码入口 |
| --- | --- | --- |
| Agent | 把客户的话、记忆、工具说明交给模型。模型每一步可决定请求工具或提交结果 | [提示词](src/prompt.ts)、[模型接口](src/types.ts)、[真实模型适配器](src/models/live.ts) |
| Tool calling | 模型返回函数名和 JSON 参数。服务端校验并执行，将结果作为角色为 `tool` 的消息回传 | [工具注册与实现](src/tools.ts)、[returnToolResults](src/harness.ts) |
| Harness（运行框架） | 包住模型的一层后端代码，负责准备上下文、运行工具、限制步数、校验回复、记录经过 | [运行入口](src/graph.ts)、[执行与发布规则](src/harness.ts) |
| Loop（循环） | 同一条客户请求里可以调用模型多次。每轮模型都能看到追加的工具结果 | [runTurn 的 while 循环](src/graph.ts) |
| Graph（流程图） | 描述有哪些状态、各状态可以走向哪里。代码里的 `node` 类似前端 reducer 的状态；switch 实际驱动这些跳转 | [节点和跳转](src/graph.ts) |
| 记忆 | `messages` 和 `facts` 只属于本轮；默认钱包按用户写进 SQLite，跨请求、跨服务重启可用 | [本轮上下文](src/graph.ts)、[持久偏好](src/memory.ts) |

```mermaid
flowchart LR
  M[读取记忆] --> A[模型决策]
  A -->|tool_calls| T[后端执行工具]
  T -->|role=tool| A
  A -->|提交回复引用| P[发布校验]
  P -->|校验通过| D[返回客户]
  P -->|第一次被拒| A
  P -->|再次被拒| S[停止并记录原因]
  A -->|超过步数或模型异常| S
```

**Loop 和 Graph 怎么区分？** 图上 `model → tools → model` 是允许回到原点的一条路径。执行时，`while` 让程序沿着这条路径继续跑。没有工具调用时，它走另一条边去发布。你可以直接打开 [graph.ts](src/graph.ts)，从 `let node = 'memory'` 往下读。

## 沿「我的余额有多少」走一次

1. **从熟悉的前端开始。** [web/app.js](web/app.js) 用 `fetch('/api/turn')` POST 一个 `{question}`。[server.ts](server.ts) 验证请求，从服务端取固定教学用户 `local-learner`，调用 `runTurn({ model, memory }, userId, question)`。整个实验是一个 Node 进程，函数之间直接传对象；选真实模型时才需向模型服务发 HTTP 请求。
2. **组装模型实际看到的消息。** [graph.ts](src/graph.ts) 的 `memory` 节点查 SQLite，[prompt.ts](src/prompt.ts) 拼出行为说明、默认钱包、本轮客户原话。`model` 节点还传入 [toolSpecs](src/tools.ts)，也就是工具名、用途和参数结构。右侧展开「第 1 次模型决策」可以看到完整的 `input` 和 `output`。
3. **第一次模型调用，请求查账。** 离线模型输出的核心是 `tool_calls[0].function.name = "get_balances"` 和 `arguments = "{\"scope\":\"all\"}"`。协议里的 arguments 是 JSON **字符串**，这时查账尚未发生。[harness.ts](src/harness.ts) 负责派发，[tools.ts](src/tools.ts) 解码和校验参数，再从模拟账本取出两行。返回结果包含 `ref: "f1"`、钱包明细、来源和快照时间。
4. **把查询结果还给模型。** [harness.ts](src/harness.ts) 向消息数组追加 `{role: "tool", tool_call_id: "call_read", content: ...}`，然后回到 `model` 节点。这里有两个容易混淆的 ID：`call_read` 让模型知道“这是对哪次调用的回应”；`f1` 是后端本轮证据的编号，让下一项工具可以使用确切的查询结果。调用 ID 由模型提供，本轮证据编号由后端产生。
5. **第二次模型调用，请求求和。** 模型读到两行明细后，请求 `sum_balances({ref: "f1"})`。后端从本轮 `facts` 找回明细，按分用 `bigint` 求和并转回 2 位小数字符串，产生总额证据 `f2`。模型既不用算数，也不能传一个自称正确的金额给求和工具。
6. **第三次模型调用，提交结果。** 模型回复 `{"replyTo":"f2"}`。[publish](src/harness.ts) 确认引用指向本轮可发布结果，从同一条事实取钱包范围与金额，拼出「全部钱包的余额为 50000.00 元。」。引用无效时允许改写一次，最多调用模型 6 次。[server.ts](server.ts) 一次性返回 `{answer, card, status, steps, trace, memory}`，浏览器用它画客户回答与执行记录。

**观察点。** 点开第二次、第三次模型决策的 `input.messages`，找出相比上一步新加的两条消息：一条是模型请求调用工具的 `assistant` 消息，一条是后端回填的 `tool` 消息。这一对消息就是这次练习最值得动手看的部分。

## 让记忆失效一次，再定位原因

在项目目录另开终端，服务可以继续运行：

```sh
npm run eval:broken
npm run eval
npm test
```

第一条故意让离线模型忽略已读出的偏好，预期进程返回失败。七个场景中有六个通过，「记住偏好后再次查询」失败。第二条运行正常策略，预期 7/7。每个评测场景用独立的内存 SQLite，页面里的偏好不受影响。

从 [eval/run.ts](eval/run.ts) 看失败原因：期望传 `alipay`，实际传了 `all`。继续看 [demo.ts](src/models/demo.ts) 的 `ignoreMemory` 分支：偏好已经保存并读进上下文，选工具参数时却丢掉了它。这个例子说明即使工具正确求出 50,000 元，仍可能答错客户的问题。正常策略先取记忆中的 scope，再用本轮明确点名的钱包覆盖它。评测同时核对工具顺序、查询范围、持久偏好和最终金额。

`npm test` 检查运行框架，包括工具消息的调用 ID、双用户隔离、SQLite 关闭重开、引用拒绝、改写和循环预算。

## 接真实模型，练习提示词

1. 在项目根目录复制 `.env.example` 为 `.env.local`。选择支持 **Chat Completions 原生 function tools** 的服务，填入 `MODEL_MODE=live`、`MODEL_BASE_URL`（含 API 版本路径）、`MODEL_NAME`、`MODEL_API_KEY`。只需后端读取这些变量。
2. 重启 `npm run dev`。页顶会显示「真实模型 · 模拟账本」。[live.ts](src/models/live.ts) 将同样的 messages 和 tools 发给模型服务，接回 `tool_calls`；页面、工具、循环、数据库和发布校验都复用。
3. 运行 `npm run eval:live`，对配置的模型执行相同的七个场景，会产生模型请求。试着改 [prompt.ts](src/prompt.ts) 关于「当次指定钱包优先」的一句指令，再跑同一组场景看差异。真实模型的选择可能波动。`npm run eval` 固定使用离线模型，适合练运行流程；脚本模型的决策规则在 [demo.ts](src/models/demo.ts)，修改提示词不会教会它新行为。

**第一个动手练习。** 给客户增加「哪个钱包余额更多」这一问。复用 `get_balances` 的两行明细，设计一个接收 `ref` 的只读工具，再在评测中断言它选中银行卡。先写出期望的工具消息，再改工具、模型指令和发布逻辑。这样可以从头走一遍添加 tool calling 能力需要触及的各层。
