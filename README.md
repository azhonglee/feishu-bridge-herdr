# feishu-bridge-herdr

飞书提醒桥：把 Herdr 里 agent 的状态推到飞书，再把飞书里的回复送回终端。

本机和远程机器上的 agent 进入 blocked、error 或 done 时，推送到飞书话题群“Herdr Agents”，每个 agent 一个话题。在卡片上点按钮或输入文字，内容会送回对应的终端。完成和出错的卡片会把 agent 最后一次的完整回复展开显示（pi、codex、agy 从它们自己的会话记录里读，其他 agent 从终端里截取；太长时省略中间）。原理见下面的[工作原理](#工作原理)，完整设计见 `docs/design.md`。

桥默认跑在开着 Herdr 窗口的那台电脑上；也可以在远程机器上再常驻一个，见[在远程机器上常驻](#在远程机器上常驻)。

## 安装

需要 Node（≥ 22）、`hc` 和已登录的 `lark-cli`，不依赖第三方包。克隆到任意目录，下面的命令都在仓库根目录里执行：

```sh
git clone git@github.com:azhonglee/feishu-bridge-herdr.git
cd feishu-bridge-herdr
```

## 一次性配置

在飞书开放平台，给 lark-cli 用的应用（`lark-cli auth status` 里的 `appId`）：

1. 打开“事件与回调 → 回调配置”，选长连接方式。不开的话，卡片按钮点了没反应。
2. 订阅“接收消息”事件 `im.message.receive_v1`。
3. （可选）申请“获取群组中所有消息”权限。不申请的话，在话题里打字要 @机器人，或用卡片上的输入框。
4. （可选）申请“发送、删除消息表情回复”权限（`im:message.reactions:write_only`）。有了它，话题里打的字送到终端后，机器人只给那条消息加一个表情；没有就回复一句“已发送到 …”。

## 启动和停止

```sh
sh start.sh
```

桥跑在名为 `feishu-bridge` 的 hc 终端里，崩溃后 5 秒自动重启。`start.sh` 从哪个目录执行都行，终端的工作目录总是仓库根目录。Mac 重启后要再运行一次 `start.sh`。停止：`hc kill feishu-bridge`。

第一次启动时，机器人会建一个话题群“Herdr Agents”并把你拉进去。

## 在远程机器上常驻

Mac 睡眠或关机后，Mac 上的桥就停了，远程机器上的 agent 却还在干活。可以在那台机器上再起一个桥，它一直开着。这是另一个桥，不是把 Mac 上的搬过去：它有自己的飞书应用、自己的群“Herdr Agents · <机器名>”、自己的状态和项目表。两个桥同时跑，Mac 的桥不再管那台机器上的 agent。

先在那台机器上准备一次（下面以 hc 里叫 `sgbox` 的机器为例）：

1. 装好 Node（≥ 22）、`hc` 和 `lark-cli`，并且能 clone 这个仓库。
2. 在飞书开放平台新建一个应用，照上面的“一次性配置”配好。那台机器上 lark-cli 的默认应用如果有别的程序在用，不能给桥用：两边会收到彼此的消息和卡片点击。
3. 把新应用加成名为 `herdr-bridge` 的 profile（不加 `--use`，默认应用不变），再登录一次，桥靠它知道哪些操作是你做的：

   ```sh
   lark-cli profile add --name herdr-bridge --app-id <App ID> --app-secret-stdin
   lark-cli --profile herdr-bridge auth login
   ```

然后在 Mac 上执行：

```sh
sh start.sh --on sgbox
```

它在 sgbox 上 clone 这个仓库（默认到 `~/feishu-bridge-herdr`，`--dir` 可改；已经有了就 `git pull --ff-only`），再在那里启动桥。更新不了、那边的代码太旧、没有 `herdr-bridge` profile，或者这个 profile 没登录时，它说明原因后停下，什么都不启动。也可以登录到那台机器上自己启动：`sh start.sh --name sgbox`，这样不做上面的检查。不管怎么启动，起了机器名的桥只用 `herdr-bridge` 这个 profile，没有它就停下，不会去用那台机器的默认应用。

- **分工**：Mac 的桥看到 sgbox 上有名为 `feishu-bridge` 的终端，就把 sgbox 上的 agent 交给它：原来话题里的最新卡片收起，写明“已由 sgbox 上的桥接管”，之后的提醒发在 sgbox 的群里。sgbox 的桥停了（终端结束），Mac 的桥 30 秒后接回来，并给那时还卡住或出错的 agent 补发提醒。
- Mac 的桥只看那个终端在不在。sgbox 的桥如果反复崩溃重启，终端还在，两边就都不提醒：没收到提醒时看它的日志。
- **新开 agent**：在 sgbox 的群里发命令。项目登记在 sgbox 上的 `~/.config/herdr-feishu-bridge/projects.json`，写 sgbox 本地的目录，不写 `machine`。那台机器没有 Herdr 窗口，agent 开在一个单独的 hc 终端里，不在窗口的任何 space 里；回复里的地址（如 `sgbox/t5`）可以在 Mac 上 `hc attach`。
- 在 Mac 的群里照旧可以往 sgbox 开 agent（经 Herdr 窗口，有 space），回复会说明它的提醒发在 sgbox 的群里。
- 停止（在 Mac 上）：`hc kill sgbox/feishu-bridge`。日志在那台机器的 `~/.local/state/herdr-feishu-bridge/bridge.log`。机器重启后要再执行一次 `sh start.sh --on sgbox`。

## 从飞书新开一个 agent

在“Herdr Agents”群里新发一条消息（它会成为一个新话题）：

```text
@机器人 /codex myapp 修一下登录页的 bug，改完跑测试
```

也可以在和机器人的私聊里发，不用 @：`/codex myapp 修一下登录页的 bug`。机器人在私聊里回复启动结果，再在群里为这个 agent 开一个话题，之后的提醒和按钮都在那个话题里。发的不是命令时，机器人回用法提示，群里和私聊都一样。

- 支持 `/codex`、`/claude`、`/pi`、`/agy`；`@机器人 /help` 看用法和可用项目。`/agy` 带 `--dangerously-skip-permissions` 启动，不会停下来问授权。
- 项目只能是登记过的别名，登记在 `~/.config/herdr-feishu-bridge/projects.json`（格式见 `projects.example.json`，`FEISHU_BRIDGE_PROJECTS` 可换路径）。每次收到命令都会重新读取。
- 可以在 `projects.json` 里写 `"default": "<项目>"` 设默认项目。设了以后项目可以不写：`/codex` 后面第一个词是登记过的项目就用它，不是就整段都当任务，在默认项目里启动，回复里会写明“默认项目”。没设默认项目时，没登记的项目名会被拒绝。
- 桥在 Herdr 窗口里新开一个 space 跑这个 agent（不抢焦点）。在群里发的命令，那条消息就是它的话题；私聊发的，话题开在群里。之后的提醒都在话题里。
- 话题里的 agent 退出或结束后，在这个话题里发 `@机器人 /agy 重新看一下`（四个 agent 都行，补充说明可省略），会在原来的目录重新开一个，接管这个话题：从飞书启动的话题会把原来的任务和补充说明一起交给它；其他话题要写上任务。agent 还在运行时，话题里的 `/xxx` 照旧当文字发给它（比如它自己的 `/compact`）。旧的那个 space 不会自动关。
- 命令写错或启动失败时，直接在那个话题里重发命令就行，新开的 agent 用这个话题。
- 任务文字只作为 agent 的第一条消息，不会当成 shell 命令执行。
- 需要 Herdr 窗口开着；那台机器上没装这个 agent 时，窗口里会弹报错，不会有卡片。桥所在的电脑没装 herdr-app 时（远程机器上的桥），agent 开在一个单独的 hc 终端里，不在任何 space 里。
- Herdr 窗口没及时应答时（比如远程机器刚重连），机器人先回复“窗口没有及时应答，它可能还在打开”。agent 在 10 分钟内开出来，就接到这个话题，并回复“已在 … 启动”；没开出来就不再回复。
- 需要飞书应用能收到消息（见上面的一次性配置第 2、3 条）。桥日志里的 `message … ignored` 表示收到了消息但没处理（不是你发的、不在这个群或私聊里、或是重复的）。

## 日志和状态

- 日志：`~/.local/state/herdr-feishu-bridge/bridge.log`，也可以 `hc read feishu-bridge`。超过 5 MB 时旧的改名为 `bridge.log.1`。
- 重启后会按 hc 的最新快照对账：收起过时的卡片，补发停机期间卡住或出错、还没提醒过的 agent。结束超过 7 天的话题会从状态文件里清掉。
- 状态：`~/.local/state/herdr-feishu-bridge/state.json`。删掉它会在下次启动时新建一个群。
- 环境变量：`FEISHU_BRIDGE_STATE_DIR` 换状态目录，`FEISHU_BRIDGE_OWNER` 指定只接受谁的操作（open_id），`FEISHU_BRIDGE_LARK_PROFILE` 指定用哪个 lark-cli profile（不设时，有名为 `herdr-bridge` 的 profile 就用它，否则用默认应用）。`FEISHU_BRIDGE_MACHINE` 是这台机器的名字，由 `start.sh --name` 设置。

## 测试

```sh
npm test
```

（等同于 `node --test "test/*.test.mjs"`。）

端到端：在桥运行时起一个模拟 agent，它会先报 blocked：

```sh
hc run --bg --name fake-agent -- sh dev/fake-agent.sh
```

测完：`hc kill fake-agent; hc rm fake-agent`。

## 工作原理

桥夹在 Herdr 和飞书之间，消息两个方向都走：agent 的状态变化从 Herdr 推到飞书，变成卡片；你在飞书里打的字、点的按钮，送回 Herdr，变成发进终端的按键或文字，或者开一个新的 agent。

桥是一个跑在本机的 Node 进程，内部分三层：

- **解析**：`lib/hc-events.mjs` 把 `hc events --json` 的每一行整理成统一的事件；两路 `lark-cli event consume` 输出的消息和卡片点击本来就是 JSON，直接解析。
- **规划**：`lib/policy.mjs`、`lib/actions.mjs`、`lib/commands.mjs` 是纯函数，输入事件，输出要做的动作；`lib/cards.mjs`、`lib/reply.mjs` 生成卡片和回复全文。全部不做 I/O，测试不用真连飞书或 Herdr。
- **执行**：`lib/executor.mjs` 通过 `lib/hc.mjs`、`lib/lark.mjs`、`lib/herdr.mjs` 调 `hc`、`lark-cli`、`herdr-app`，是唯一做 I/O 的地方。出错只在这一层处理，失败就记日志，不会把整个桥带崩。

![飞书桥总览：Herdr、飞书桥、飞书三部分和它们之间的消息](docs/images/overview.svg)

### 出方向：agent 状态变成卡片

只在 agent 刚进入 blocked、error 或 done 时提醒，并用 `notified_status_ms` 去重。提醒没发出去（飞书报错）时不算已发，30 秒、2 分钟、10 分钟后各重发一次。第一次提醒先在群里发话题首卡，之后的状态卡片都回复在这个话题里。agent 继续干活后，旧卡片会被收起变灰、去掉按钮和输入框，免得点到过期的按钮；卡片上的消息、回复全文和屏幕都留着，话题里能看到整个过程。完成和出错的卡片带“回复全文”：pi、codex、agy 从它们自己的会话记录里读（agy 要靠 Herdr 的 agy hook 给终端打上对话 id 标签），读不到或者是其他 agent 时，从终端历史里截取。

桥重启或断线重连后，`hc` 会给一份当前所有终端的快照，`policy` 拿它和 `state.json` 对账：补发停机期间卡住或出错、还没提醒过的 agent，收起已经过时的卡片，话题名有变化的顺手改首卡标题。

![出方向：agent 状态经 hc events、policy、executor 变成飞书话题里的卡片](docs/images/outbound.svg)

### 进方向：飞书里的消息和点击送回 Herdr

一条飞书消息依次交给三个判断函数，第一个认领它的说了算：话题里的 `/agy` 等（原 agent 已退出时重开）、话题里的回复（发给这个 agent 的终端）、`/<agent> 项目 任务`（开新空间和新话题）。都不认领的，是你发的文字就回用法，其他的只记一行日志。卡片上的按钮和输入框走另一条路，只认话题里最新的那张卡片。

送到终端以后不另发消息：话题里打的字，机器人给它加一个表情回应；卡片上按的键和填的字，记在那张卡片最后一行（“已发送 y ⏎ · 12-12 21:34”），卡片收起后也还在。提问卡片上有两行按键，`1 2 3 4 y n` 和 `↑ ↓ 回车 Esc`；按 ↑ ↓ 后卡片上的屏幕会更新，能看到选项移到了哪。

![进方向：飞书消息和卡片点击经判断函数交给 executor](docs/images/inbound.svg)

### 几个约定

- **一个 agent 一个话题**：`state.json` 记住每个终端地址对应哪个话题、最新一张卡片是哪条消息。agent 在话题里重开、换了地址，话题记录跟着挪到新地址。
- **只认本人**：只处理 owner（你的 open_id）在“Herdr Agents”群或和机器人私聊里发的消息，其他群和别人的消息一律忽略。
- **不轻易挂掉**：`lark-cli` 和 `hc events` 子进程挂了由 `lib/supervise.mjs` 重启，间隔逐次拉长；`run.sh` 在 Node 进程退出 5 秒后再拉起来；整个桥跑在一个不随父进程退出的 hc 终端（`feishu-bridge`）里。
