# 飞书提醒桥（feishu-bridge）设计

日期：2026-12-10

## 目标

各台机器（本机和远程机器）上的 agent 需要人处理或做完时，在飞书里提醒我，并且可以直接在飞书里回答它。

- agent 进入 blocked、error 或 done 时，立即推一条飞书消息，不管我在不在电脑前。
- 消息放在一个话题群里，每个 agent 一个话题。
- 在卡片上点按钮或输入文字，内容会送回对应的终端。

## 不做的事

- Mac 睡眠或合盖时不推送。桥跑在 Mac 上，Mac 停了它也停。
- 不解析 agent 屏幕上的选项文字。卡片只给固定的按键按钮，外加一个文字输入框。
- 不做多用户。只接受我本人的操作。
- 不做从飞书跳回 Herdr 窗口的链接。
- 不支持在远程机器上跑，也不做成 Herdr mod。代码只依赖 `hc` 和 `lark-cli`，以后要搬过去也不难。

## 运行方式

- 代码在独立仓库 feishu-bridge-herdr 里，可以克隆到任意目录。用 Node（本机 v26），不依赖第三方包。
- 启动：运行 `start.sh`。它执行

  ```sh
  hc run --bg --outlive-parent --no-parent --name feishu-bridge -- sh <目录>/run.sh
  ```

  所以桥在 Herdr 里看得见。`run.sh` 在一个循环里跑 `node bridge.mjs`，进程崩溃后 5 秒重启。
- 不用 hc 的 `--keep`：没有 OSC 7577 恢复命令时，它恢复出来的是一个 shell，不是桥；而实现 7577 需要签名令牌，不值得。Mac 重启后要重新运行 `start.sh`。
- 运行状态和日志放在 `~/.local/state/herdr-feishu-bridge/`：`state.json` 和 `bridge.log`。可以用环境变量 `FEISHU_BRIDGE_STATE_DIR` 换目录。
- 我的 open_id 启动时从 `lark-cli auth status` 读取，也可以用环境变量 `FEISHU_BRIDGE_OWNER` 指定。读不到就拒绝启动。

## 已验证的事实

以下内容在 2026-12-10 用 hc 0.1.23 和 lark-cli 1.0.100 实际跑过：

- 本机的 `hc events --json` 同时包含远程机器的终端，地址形如 `devbox/t1s`。
- 输出的第一行是快照 `{seq, terminals: [...]}`，每个终端带 `address`、`status`、`labels.where`、`state`、`name`，以及完整记录里的 `cwd`、`argv`、`created_ms`。`created` 事件的 `data` 也是这样一份完整记录。
- 之后每行是一个 JSON-RPC 通知：`{"method":"event","params":{"type","terminal","seq","data"}}`。
  - `type` 包括：`created`、`foreground`、`status`、`turn`、`title`、`labels`、`finished`、`removed`、`missed`、`heartbeat`。
  - `status` 事件的 `data.status` 是 `{state, app, msg?, kind?}`，`kind` 只有 blocked 时才可能出现，取值 `permission`、`question` 或 `auth`。
- 一个 shell 脚本输出 `ESC]7501;state=blocked:app=fake:kind=question:msg=<base64>BEL` 就会被识别成 agent。对它执行 `hc keys <t> y enter`，按键能送达。端到端测试用这个办法做模拟 agent。
- lark-cli 的 bot 和 user 身份都已就绪。
- `lark-cli event consume card.action.trigger --as bot` 和 `im.message.receive_v1` 都走长连接，不需要公网地址。
- 消息事件里有 `root_id` 和 `thread_id`，可以用来把话题对应回终端。

## 结构

一个主进程，带 3 个子进程：

| 子进程 | 作用 |
|---|---|
| `hc events --json` | 所有机器上 agent 的状态变化 |
| `lark-cli event consume card.action.trigger --as bot` | 卡片上的按钮和输入框操作 |
| `lark-cli event consume im.message.receive_v1 --as bot` | 在话题里直接打的字 |

源码按职责拆开。纯逻辑和调用外部命令的代码分开放，方便测试：

| 文件 | 职责 | 纯函数 |
|---|---|---|
| `bridge.mjs` | 入口：拉起子进程，把各模块串起来 | 否 |
| `run.sh` / `start.sh` | 崩溃后重启的循环；以 hc 终端启动桥 | 否 |
| `lib/executor.mjs` | 执行 policy 和 actions 给出的动作：调 hc 和 lark，更新状态 | 否（依赖注入，可用假对象测试） |
| `lib/run.mjs` | 起一个子进程、喂 stdin、收集输出，带超时 | 否 |
| `lib/hc-events.mjs` | 把 hc 输出的每一行解析成统一格式的事件 | 是 |
| `lib/policy.mjs` | 根据当前记录和新事件，决定要发什么、要改什么 | 是 |
| `lib/cards.mjs` | 生成卡片 JSON | 是 |
| `lib/actions.mjs` | 校验飞书回调，翻译成要执行的 hc 命令 | 是 |
| `lib/store.mjs` | `state.json` 的读写（先写临时文件再改名，保证不会写坏） | 否 |
| `lib/lark.mjs` | 调 lark-cli：建群、发消息、在话题里回复、改消息 | 否 |
| `lib/hc.mjs` | 调 hc：读屏幕和历史、发按键、发文字、查终端记录、在某台机器上跑命令 | 否 |
| `lib/reply.mjs` | 从终端文字里找出 agent 最后一次的完整回复；把 markdown 回复处理成卡片能用的样子 | 是 |
| `lib/sessions.mjs` | 三个会话记录读取器共用的小工具：解析输出、按时间对账 | 是 |
| `lib/pi-session.mjs` | 从 pi 的会话记录里读它最后一次的回复 | 读取那一步不是 |
| `lib/codex-session.mjs` | 从 codex 的会话记录里读它最后一次的回复 | 读取那一步不是 |
| `lib/agy-session.mjs` | 从 agy 的对话数据库里读它最后一次的回复 | 读取那一步不是 |
| `lib/protobuf.mjs` | 不靠 schema，按字段号从 protobuf 里取字段（给 agy 用） | 是 |
| `lib/supervise.mjs` | 子进程退出后重启，重试间隔逐次拉长 | 否 |
| `test/*.test.mjs` | 纯函数的单测，用 `node --test` 跑 | — |

## 数据流

### 1. agent 状态变化 → 飞书

1. `hc-events` 解析出一个 `status` 事件。
2. `policy` 判断要不要发：
   - 新状态是 blocked、error 或 done，并且和上一次记录相比状态变了或 `msg` 变了，并且这个 `status_ms` 没发过 → 发一张新卡片。
   - 从 blocked、error 或 done 变成 working → 把这个终端最新那张卡片改成“已继续”；变成 idle → 改成“已查看”。改卡片不会推送。
   - 其他情况什么都不做。
3. 要发的话：
   - 用 `hc read --lines 200 <地址>` 读屏幕和上方 200 行历史（去掉 hc 自己的 `[hc] …` 提示行）：屏幕部分取最后 15 个非空行；done、error 时再从里面找完整回复（见“卡片”）。
   - 如果这个终端还没有话题，先在群里发一张话题首卡，开一个新话题。
   - 在话题里回复状态卡片。
   - 把上一张状态卡片改成折叠状态，去掉按钮。
4. 收到 `finished` 或 `removed` 时，如果这个终端有话题，就在话题里发“已结束”，并把最新卡片的按钮去掉。

### 2. 卡片操作 → 终端

1. 收到 `card.action.trigger` 事件。
2. `actions` 校验：
   - 操作人必须是我本人，卡片必须在桥建的那个群里，否则直接忽略，不回复。
   - 被点的卡片（按事件里的 `message_id` 识别）必须是这个终端当前最新的那张卡片，并且还没被标成已处理。
   - 终端必须还在运行，并且里面有 agent（状态不为空）。agent 退出回到 shell 后，任何按键和文字都不会发进去。
   - 同一个 `event_id` 只处理一次。
   - 不满足这些条件，就在话题里回复原因（“已过期”“已结束”“现在没有 agent 在运行”）。
3. 执行：
   - 按钮执行 `hc keys <地址> <键>`。非授权提问卡片上的 y、n 按钮会再补一个回车（`hc keys <地址> y enter`）；补回车前再确认一次终端此刻不是授权请求。
   - 输入框执行 `hc send <地址> "<文字>"`。如果终端是 blocked 状态，加 `--force`，因为这时是我本人在回答它的问题。
   - 授权请求（blocked 且 `kind` 为 `permission`）不接受文字：`hc send` 会在文字后按回车，而回车会确认菜单里高亮的默认项（通常是“Yes”）。这时回复“这是授权请求，请用卡片上的按钮回答。”
4. 在话题里回复“已发送到 <地址>”，失败就回报错信息。

### 3. 在话题里打字 → 终端

1. 收到 `im.message.receive_v1` 事件。只处理同时满足这几条的消息：在桥建的那个群里、发送人是我本人、有 `root_id`、并且这个 `root_id` 对应某个终端的话题。
2. 去掉开头的 @机器人，剩下的文字按上面“输入框”的规则发出去。
3. 用 `message_id` 去重，同一条消息不会处理两次。

### 4. 在群里用命令新开 agent

在群里新发 `@机器人 /<agent> [项目] <任务>`（不在任何 agent 的话题里），或在和机器人的私聊里发 `/<agent> [项目] <任务>`：

1. 只认我本人、在桥建的群里或私聊（`chat_type` 为 `p2p`）里、文字或富文本消息；同一条消息只处理一次。在 agent 话题里发的 `/codex` 照常作为文字发给那个 agent。私聊里发的不是命令时，回复用法提示，告诉我要和已开的 agent 说话得去群里它的话题。
2. agent 只能是 `codex`（`codex --no-daemon`）、`claude`、`pi`、`agy`（`agy --dangerously-skip-permissions`，和我 shell 里的别名一致），启动命令是固定的。codex、claude、pi 的任务由 herdr-app 的 `task` 作为位置参数传入；agy 只从 `--prompt-interactive` 读开场任务，所以它的任务直接放进 argv，不传 `task`。
3. 项目只能是 `~/.config/herdr-feishu-bridge/projects.json`（`FEISHU_BRIDGE_PROJECTS` 可覆盖）登记的别名：`{"projects": {"myapp": {"machine": "devbox", "folder": "~/code/myapp"}}}`，不写 `machine` 是本机。每次收到命令都重新读取；文件有误时回复错误原因。
   - 可选 `"default": "<别名>"`，必须是登记过的项目。设了默认项目时：`/<agent>` 后的第一个词是登记过的项目就照常用它；不是就把 `/<agent>` 后的整段文字当任务，在默认项目里启动。没设默认项目时，没登记的项目名照旧被拒绝。
4. 任务文字只作为 agent 的第一条消息。用 `herdr-app do space.new '<JSON>'` 打开一个不抢焦点的 space（参数是一个 JSON 对象，不经过 shell）。herdr-app 不展开 `~`，所以目录先按那台机器的 home 解析（远程机器的 home 用 `hc exec` 问一次并缓存）。
5. 私聊发的命令：成功后先在群里发一张话题首条卡片（和第一次提醒时开的话题一样；发不出去就等第一次提醒时再开），在私聊里回复“已在 <机器:目录> 启动 <agent>（<地址>），提醒会发在群里的「<项目> · <agent>」话题。”。群里发的命令：成功后，这条命令消息就是新 agent 的话题首条：在状态文件里登记 `root_message_id` 为它，并在话题里回复“已在 <机器:目录> 启动 <agent>（<地址>）”；用的是默认项目时回复“已在默认项目 <项目>（<机器:目录>）启动 …”，方便发现项目名打错。之后的提醒都回复在这个话题里。
6. `/help`、不认识的 agent、没登记的项目（且没有默认项目）、缺任务时回复用法和项目列表（有默认项目时会写明）；启动失败（如 Herdr 窗口没开）时回复原因。herdr-app 只保证终端已建好：那台机器上没装这个 agent 时，窗口里会弹报错，不会有卡片。

7. 在 agent 话题里重开：这个话题的终端已结束、已不在、或里面没有 agent（只剩 shell）时，话题里的 `/<agent> [补充说明]` 不再回“没有 agent 在运行”，而是在原来的目录新开一个 space 跑这个 agent，并让它接管这个话题：
   - 目录和机器取话题记下的 `launch`；没有（不是从飞书启动的话题）就用 `hc get` 问旧终端的目录，旧终端也不在了就回复让我新发命令。
   - 任务是 `launch.prompt`（原来的任务）加上补充说明，中间空一行；两样都没有就回复让我写上任务。
   - 成功后收起旧终端的最新卡片（“已换成 <新地址>”），把话题记录从旧地址移到新地址（`launch.prompt` 保留原来的任务），回复“已在 <机器:目录> 重新启动 <agent>（<地址>），之后的提醒接着发在这个话题里。”。旧 space 不关。
   - agent 还在运行时，话题里的 `/xxx`（包括四个 agent 名）照旧当文字发给它；其他文字在没有 agent 时的回复会附上怎么重开的提示。

8. 窗口没及时应答：herdr-app 报 “the window did not answer”，或桥等它超过 60 秒时，space 可能还在打开（比如远程机器刚重连，建终端慢），不当作失败：
   - 回复“启动 <agent> 时 Herdr 窗口没有及时应答（<原因>），它可能还在打开；开出来后会在这里回复。”（重开时是“重新启动 <agent>”）。话题不登记，重开时旧终端的话题也先不动。
   - 桥在内存里记下这次启动：机器、解析后的目录、argv 的结尾（agent 命令加任务，herdr-app 把任务放在 argv 最后）、开始时间，等 10 分钟。
   - hc 的 `created` 事件或快照里出现的新终端，满足这几条就是它：在同一台机器上、终端 `cwd` 等于那个目录、`argv` 以同样的结尾收尾、`created_ms` 不早于开始时间减 2 分钟（远程机器的时钟可能有偏差）、还没有话题。认出后照第 5、7 步登记话题并回复“已在 … 启动”。
   - 10 分钟内没出现就不再等，也不再回复。桥重启后不再等。

## 状态文件 `state.json`

```json
{
  "version": 1,
  "chat_id": "oc_xxx",
  "terminals": {
    "devbox/t1s": {
      "root_message_id": "om_root",
      "root_card": false,
      "title": "修一下登录页的 bug",
      "detail": "codex · myapp",
      "app": "codex",
      "folder": "/home/me/code/myapp",
      "latest_card": {
        "message_id": "om_x", "state": "blocked", "msg": "要继续吗？", "preview": null, "status_ms": 1796833040226, "resolved": false,
        "screen": "要继续吗？\n❯ 1. 是\n  2. 否", "reply": null
      },
      "notified_status_ms": 1796833040226,
      "ended": false,
      "ended_at": null,
      "launch": { "project": "myapp", "agent": "codex", "machine": "devbox", "folder": "~/code/myapp", "prompt": "修一下登录页的 bug" }
    }
  },
  "handled_message_ids": ["om_a", "ev_b"]
}
```

- 卡片用飞书的 `message_id` 识别，不另外编号。按钮的回调数据里只放按键：`{"op":"key","key":"y"}`；带回车的 y、n 按钮多一个 `"enter":true`。
- 话题结束时记下 `ended_at`（毫秒）。结束超过 7 天的话题在启动时和之后每天清理一次；没有 `ended_at` 的老记录先补上当时的时间。
- `launch` 只有从飞书启动（或在话题里重开）的 agent 才有，记下项目、agent、机器、目录和原来的任务，供在话题里重开时用。
- `title` 和 `detail` 是话题的名字（任务优先）：
  - 从飞书启动的：`title` 取任务开头（压成一行，最多 30 个字，超出加“…”），`detail` 是“agent · 项目”。之后不随 Herdr 的名字变。
  - 其他的：`labels.where` 形如“空间 / 标签 · 窗格”。窗格名不是 agent 进程所在文件夹的名字（看 `cwd` 和前台程序的 `cwd`），也不是 agent 类型时，就当它是对话名：`title` 取窗格名，`detail` 是“agent · 空间 / 标签”；否则 `title` 是“空间 / 标签 · agent”（没有 `where` 时用终端名），`detail` 为空。`app` 记下 agent 类型。
  - hc 的快照和 `labels` 事件会重新算一遍，名字变了就改话题首卡（`retitle`）。没有 `detail` 字段的老记录在启动时补算一次。
- `root_card` 表示话题首条是不是机器人自己发的首卡。在群里用命令启动的话题，首条是那条命令，改不了，只改记录里的名字（之后的状态卡片会用新名字）。老记录没有这个字段时，有 `launch` 的当作否。
- `folder` 是 agent 最近的工作目录（前台程序的 `cwd` 优先，其次终端的 `cwd`）。话题开出来时、hc 快照和 `labels` 事件里、终端结束前那一刻都会更新，所以终端没了话题首卡也还能显示目录。
- `latest_card.preview` 是状态消息为空时（pi、codex）回复全文压成一行的开头，给话题首卡用。`latest_card.screen` 和 `latest_card.reply` 是这张卡片上的屏幕最后几行和回复全文（`{ text, markdown }`，最多约 18 KB），收起卡片时用来照原样重画，收起后就从记录里删掉，所以每个话题最多只存一份。提醒被收起后多两个字段：`label` 是收起的原因（“已继续”等），`resolved_state` 是那时 agent 的状态（`null` 表示 agent 已退出），决定话题首卡的颜色。
- `handled_message_ids` 同时记已处理的消息 `message_id` 和卡片回调 `event_id`，只保留最近 200 条。
- 第一次启动、没有 `chat_id` 时，机器人建一个话题群，名字叫“Herdr Agents”，把我拉进去，再把 `chat_id` 写进来。

## 启动和重连

- 每次收到快照（启动、hc 重连、订阅落后后补的快照）都按它对账：
  - 快照里已结束（`finished`）的终端：在话题里发“已结束”，收起卡片。
  - 还在运行、但最新卡片已过时（状态或 `status_ms` 对不上）的：收起卡片，按当前状态标“已继续”“已查看”“已完成”或“agent 已退出”。
  - 快照里找不到的终端不动：它所在的机器可能只是断开了。
  - 补发：处于 blocked 或 error、并且这个 `status_ms` 没提醒过的 agent，补发一张卡片（旧卡片照常被它取代）。done 不补，免得一重启就涌入一堆“完成了”。已经提醒过的永远不重发。
- hc 的规则：`missed` 后会补一份新快照；凡是 `seq` 不大于最近一份快照的事件都丢掉。`missed` 事件里如果直接带着快照，就按快照处理。
- 只要终端有状态记录，就算 agent，子 agent 也一样。桥自己不上报状态，所以不会给自己发提醒。

## 卡片

用飞书卡片 2.0。机器人自己发的卡片可以直接改，不需要回调 token。具体 JSON 实现时按 lark-im 的卡片创建流程来生成，并通过它的 P0–P3 自检。

- **话题首卡**：标题是话题的名字（`title`），副标题是“`detail` · 地址”（本机的地址写成“本机 t7”）。
  - 正文第一行是 agent 现在的状态：还没提醒过是“运行中”；有没收起的提醒卡片时是它的状态和消息（状态消息为空时，比如 pi、codex，用回复全文压成一行的开头，最多 80 个字，存在 `latest_card.preview`）；提醒被收起后是收起的原因（“已继续”等）和上一次提醒；终端结束后是“已结束”。卡片头的颜色跟着状态走（运行中、已继续、已查看蓝，需要处理橙，出错红，完成和已完成绿，agent 已退出和结束灰），通知预览是“状态 · 话题名字”，群里一眼能看出哪个 agent 在等人。
  - 下面几行：从飞书启动的话题写任务（`launch.prompt` 的一行摘要）；目录是“机器 路径”，家目录写成 `~`（取 `folder`，没有时用 `launch.folder`）；最后一次提醒的时间，总带日期（“12-11 21:34”），因为卡片会挂好几天。
  - 每次发提醒、收起提醒、终端结束都会改一次首卡（`refreshRoot`）；首条是别人命令的话题不改。改不了的卡片（被删了、太旧、飞书出错）只记日志，不挡住后面对首卡的修改。
- **状态卡片**：
  - 标题是状态（“需要你处理”“出错了”“完成了”），副标题是话题的名字；通知预览是“状态 · 话题名字”。地址只在话题首卡上。
  - 标题颜色：blocked 橙色，error 红色，done 绿色。
  - 主体：agent 报告的那句状态消息（`msg`），去掉其中的 `**` 和反引号。blocked 时一并显示 `kind`。
  - pi、codex、agy 的 done、error 卡片：回复全文从它们自己的会话记录读，原文是 markdown，也不受终端宽度、折行和历史长度影响。pi 和 codex 报状态时不带 `msg`，pi 重画屏幕时还会清掉终端历史，所以从终端截取对它们行不通。三家的读法：
    - **pi**：用 `hc get` 拿 pi 进程所在目录，按 pi 自己的规则算出 `~/.pi/agent/sessions/--<目录>--/`，读最新两个 `.jsonl` 的末尾 256 KB，取每个文件最后一条 assistant 消息（没有文字就用 `errorMessage`）。
    - **codex**：在 `~/.codex/sessions/` 下找最近 3 天改过、第一行记录的目录等于终端目录或其前台程序目录的 `rollout-*.jsonl`，取最新 3 个的末尾 256 KB。每个文件看最后一个 `task_complete` 或 `error` 事件，取它的 `last_agent_message` 或 `message`。
    - **agy**：终端上的 `herdr.agy_conversation` 标签（由 Herdr 的 agy hook 写）给出对话 id，用 `python3` 只读打开 `~/.gemini/antigravity-cli/conversations/<id>.db`，取 `steps` 表最后一步。它必须是回复步骤（类型 15），回复文字在 protobuf 字段 20.1，完成时间（秒）在 5.6.1，`lib/protobuf.mjs` 按字段号直接读，不需要 schema。没有标签就不读。
    - 都用 `hc exec`（远程加 `--on <机器>`）在 agent 所在机器上读，只取那一点数据回来。
    - 时间要对得上，免得拿到上一轮的回复：pi 和 codex 的写入时间和状态时间相差 15 秒以内才算数，同一目录下有两个会话都对得上就不猜；agy 的完成时间要在状态时间之前 2 分钟内、之后 15 秒内（实测 agy 会在回复写完二三十秒后才报 done）。
    - 这段是 markdown：代码以外的 `<` 换成 `&lt;`（免得 `<at id=all>` 这类飞书标签生效），按 markdown 显示，不用代码块；太长时同样保留头尾，切开的代码块在省略处前后补上围栏，省略处写明完整内容在哪个 agent 的会话记录里。
    - 这些都是各家 agent 的内部格式（agy 的尤其没有公开说明），读不到或格式变了就退回下一条。
  - 其他 agent（比如 claude）的 done、error 卡片，以及上面读不到时：用 `hc read --lines 200` 读屏幕和上方历史，找到 `msg` 开头那句（去掉空白和 markdown 符号后比前 12 个字，从下往上找最后一处），从那里截到屏幕底部输入区上方的整行分隔线（只看最后 10 行里长度 ≥ 20 的 `─` 行），去掉公共缩进，作为“回复全文”默认展开，用代码块显示。超过 18 KB 时保留开头 6 KB 和结尾，中间写“中间省略 N 行”。找不到（`msg` 太短或不在屏幕上）就退回下一条。
  - 否则（以及 blocked 卡片）放屏幕最后 15 行，用代码块显示，blocked 时默认展开。
  - 只有 blocked 时有按键按钮：1、2、3、y、n、回车、Esc。非授权的提问卡片上 y、n 显示成“y ⏎”“n ⏎”，点一下就是字母加回车。
  - 除授权请求外，所有状态都有一个文字输入框（必填）和“发送”按钮。授权卡片只有按钮，并且没有突出显示的主按钮，免得诱导批准。
- **折叠卡片**：标题和副标题同状态卡片，灰色，标签写收起的原因，比如“已被新提醒取代”“已继续”“已查看”“已结束”。正文和原来的状态卡片一样（消息、回复全文或屏幕最后几行，展开与否也一样），只去掉按键按钮和回复框，免得点到过期的按钮，话题里还能看到中间的过程。在这之前收起、没存下屏幕和回复的卡片只有消息那一行。

## 出错时

- 子进程退出后重启，间隔从 1 秒开始翻倍，最多 60 秒；连续正常运行 5 分钟后重置。
- lark-cli 报“已有另一个长连接”（exit 2）时，写日志，按同样的退避节奏重试。
- 飞书发送或修改失败重试 3 次，还失败就写进日志，继续处理后面的事件。
- `bridge.log` 超过 5 MB 时改名为 `bridge.log.1`（替换更早的那份），再从新文件写起。
- 屏幕最后几行读不到时，卡片照发，只是不带屏幕内容。

## 需要在飞书开放平台做的一次性配置

针对 lark-cli 用的应用（`lark-cli auth status` 里的 `appId`）：

1. 打开“事件与回调 → 回调配置”，并选择长连接方式。
2. 订阅“接收消息”事件 `im.message.receive_v1`。
3. （可选）申请“获取群组中所有消息”权限。不申请的话，在话题里打字时要 @机器人，或者用卡片上的输入框。

## 测试

- **单测**（`node --test`）：
  - `hc-events`：快照、status、created（带 `argv` 和 `created_ms`）、finished、removed、missed（带或不带快照）、heartbeat、`seq`，以及非法行。
  - `policy`：每一种状态变化该不该发；同一个 `status_ms` 不重复发；快照对账（收起过时卡片、结束已结束的话题、补发 blocked/error、不补发 done）；`seq` 不大于快照的事件被丢掉；清理结束超过 7 天的话题；窗口没及时应答的启动，只认同一台机器、同一目录、argv 结尾相同、启动之后建的新终端，等满 10 分钟就忘掉。
  - `log`：按大小轮转，只留一份旧文件。
  - `projects`、`commands`、`herdr`：项目配置校验；命令解析与各种拒绝；space.new 的参数、`~` 解析和远程 home 缓存；窗口没及时应答或超时的报错带上怎么认出那个终端。
  - `actions`：非本人的操作被忽略；旧卡片被拒绝；终端已结束被拒绝；按钮翻译成 `hc keys`；blocked 时文字带 `--force`。
  - `cards`：每种状态生成的卡片结构正确，按钮的回调数据里带着按键；15 行、每行 200 字的屏幕内容生成的卡片不超过 30 KB（飞书改卡片的上限）。
- `executor`：用假的 hc、lark、store 检查发卡片、开话题、折叠旧卡片、回复确认和报错的调用顺序。
- **端到端**：
  1. 用上面的模拟 agent 脚本起一个 blocked 终端，确认话题群里出现话题和状态卡片。
  2. 在飞书里点“y”，确认终端收到按键，接着出现 done 卡片，上一张卡片已折叠。
  3. 在话题里打字，确认文字送到了终端。
  4. 再点一次已经折叠的旧卡片，确认收到“已过期”。
