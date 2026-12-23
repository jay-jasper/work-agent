# work-agent

[English](README.en.md)

个人工作站，用来指挥写代码的 agent。你写一句话说要做什么，它去评估、写好验收测试、等你批准，然后在单独的目录里写代码、跑测试、
换一个会话审查，最后等你决定合不合并。

- 在你自己的电脑上跑，用你已经装好、登录好的 agent 程序：Claude Code、Codex、Grok、Antigravity。
- **只有你能批准和合并**，在工作站的页面上，或者在你自己的终端里。agent 没有这个权限。
- 只碰你加进名单的仓库。刚装好时名单是空的。
- 顺带管你的一天：待办、笔记、日报、聊天里提到你的消息、日历、知识库。

目录：[装起来](#装起来) · [第一个任务](#第一个任务) · [任务怎么走](#任务怎么走) · [终端用法](#终端用法) ·
[在 agent 里派活](#在-agent-里派活) · [仓库设置](#仓库设置) · [工作站设置](#工作站设置) · [自动化](#自动化) ·
[聊天软件](#聊天软件) · [手机](#手机) · [知识库](#知识库) · [数据和备份](#数据和备份) · [常见问题](#常见问题) · [开发](#开发)

## 装起来

先要有：

- [Bun](https://bun.sh) 1.5.0 或更新
- git 2.35 或更新，并且设过 `user.name` 和 `user.email`
- 至少一个装好、登录好的 agent 程序，例如 `claude`
- 可选：`gh`（登录好的 GitHub 命令行），用来看 issue、CI 和建合并请求

```sh
git clone https://github.com/jay-jasper/work-agent.git
cd work-agent
bun install
bun run build                      # 编译成一个程序：dist/work-agent
dist/work-agent flow init ~/code   # ~/code 换成你平时放仓库的文件夹
```

`flow init` 会写一份起步配置 `~/.work-agent/config.yaml`，启动工作站，并打开浏览器。以后要打开它：

```sh
dist/work-agent flow ui
```

想在哪都能直接敲 `work-agent`，就把它链接到 `PATH` 里的一个目录，例如：

```sh
ln -s "$PWD/dist/work-agent" ~/.local/bin/work-agent
```

下面的例子都这么写。

`bun compile` 还是试验功能，编译出来的程序只能在同一种系统上用。程序表现不对时，用 `bun run dev flow ui` 从源码跑同一份代码，
比一比。

## 第一个任务

打开 **设置 → 准备情况**，红色的几项弄好，agent 才能干活。照这个顺序最快：

1. **加仓库**。设置 → 仓库名单，文件夹填 `~/code/shop`（或者放着很多仓库的 `~/code`），点“找一找”，勾上，点“加进名单”。
2. **填测试命令**。点这个仓库的“设置”，填 agent 写完代码要通过的测试，一行一条：

   ```text
   go vet ./...
   go test ./...
   ```

   这里不经过 shell，所以不能有管道、引号、重定向。需要这些就写成仓库里的脚本，例如 `sh scripts/check.sh`。
3. **看一遍风险规则**。同一页点“按目录名起草”，删掉不对的，补上漏的，打开“这些规则我看过了”。没确认也能用，只是每个任务都按高风险走。
4. **检查引擎**。设置 → 引擎和分工 → 检查。它在一个玩具仓库里开几次真会话，看 agent 守不守规矩：只读时不写文件，写的时候不出目录。
   要几分钟，联网，也用你的额度。没通过检查的引擎不会被用上。

然后按 <kbd>N</kbd>，选“交给 agent”，选仓库，写：

> 导出接口加行数上限，超过 5 万行就拒绝，提示用户缩小时间范围。上限放到配置里。

可以直接粘贴截图和报错。写得越像跟同事交代越好，下面是一些写法：

| 想做的事 | 可以这么写 |
|---|---|
| 修问题 | 导出 CSV 时中文文件名乱码，Safari 上能重现，截图在下面。加一条能重现的测试。 |
| 加功能 | 登录接口加限流，同一个 IP 一分钟最多 10 次，超过返回 429。不要动注册接口。 |
| 重构 | `report.go` 里三处拼 SQL 的代码合成一个函数，行为不变。 |
| 只调研 | 只看不改：订单取消以后库存是在哪里加回去的？有没有可能加两次？ |

过一会儿它会通知你，页面上能看到它打算怎么做：完成标准、会改哪些文件、风险高低、写好的验收测试。没问题就点“批准开工”。

## 任务怎么走

```text
你写需求
  → 评估        一个 agent 读代码、定完成标准和要改的文件，另一个专门挑错
  → 写验收测试  在现有代码上必须失败，而且失败的原因要对
  → 等你批准    ← 你决定
  → 写代码      在 <仓库>/.worktrees/flow-<任务号> 里，分支是 agent/flow-<任务号>，不碰你正在改的文件
  → 跑测试      程序来跑，不听 agent 自己说
  → 审查        换一个会话看改动，不行就退回去改，最多自动返工 3 次
  → 等你决定    ← 你决定
  → 合并
```

等你批准时，可以：

| 按钮 | 会怎样 |
|---|---|
| 批准开工 | 按上面的内容开始写 |
| 批准，拆开做 | 任务很大时才有：拆成几份同时做，合起来再检查 |
| 不拆，按一个任务做 | 不采用拆分方案，直接开工 |
| 改一下 | 写下意见，重新评估后再来问你 |
| 不做了 | 取消，目录和分支留着 |

它有问题要问时，页面上已经填好默认答案。改了答案，会先重新评估再请你批准。

做完以后，可以：

| 按钮 | 会怎样 |
|---|---|
| 合到本地 main | 先在临时目录里试着合并、重跑测试，通过了才动本地的 `main`。不会推送 |
| 推送并建 MR | 把任务分支推到远端，建合并请求。同事会看到 |
| 退回 | 写下哪里不对，它接着改 |
| 更新基线 | 把 `main` 的最新提交合进任务分支，重新检查 |
| 不做了 | 取消，目录和分支留着 |

另外：

- agent 要改没说过的文件时，会停下来重新找你批准。
- 合并或推送之前，会查一遍有没有把密码和密钥写进去，查到就停。只认得常见的样子，自己也要看一眼。
- 合到本地以后后悔了，可以在任务里撤销：用一个新提交改回去，历史不变。
- 一个任务可以等另一个做完再开始，也可以标成“急”排到前面。
- 断网、额度用完、电脑重启，它会等一等，再从断掉的地方接着做。一直不行才来找你。

## 终端用法

`work-agent --help` 列出所有命令，`work-agent flow start --help` 看某一个。

派一个任务。在仓库目录里不用说是哪个仓库：

```sh
cd ~/code/shop
work-agent flow start "导出接口加行数上限，超过 5 万行就拒绝并提示"

work-agent flow start -r shop "修一下导出文件名乱码"     # 在别处就用 -r，可以是名字、别名或路径
work-agent flow start -r shop --file 需求.md             # 需求很长就写成文件
```

看进展：

```sh
work-agent flow list          # 所有任务
work-agent flow status 1      # 一个任务现在怎样、要你做什么
work-agent flow open 1        # 在浏览器里打开它
work-agent flow log 1         # 每一步是谁做的、花了多久、多少钱
work-agent flow log 1 --step 3   # 第 3 步的完整输出
```

`flow status 1` 大概是这样：

```text
任务 #1（shop）：等你批准开工
等你决定是否开工：work-agent flow open 1 打开页面
标题：导出接口加行数上限
类型 功能，大小 中，风险 中
派法：1 个写 + 1 个审，不并行
完成标准:
  - 超过上限时返回错误，并提示缩小时间范围
    测试：TestExportLimit
会改的文件:
  - internal/export/handler.go
  - internal/config/config.go
```

做决定。这几条会先把内容打印出来，再要你输入确认词，而且只能在真正的终端里运行，agent 跑不了：

```sh
work-agent flow approve 1
work-agent flow merge 1
work-agent flow reject 1 --reason "上限要能按用户单独设"
work-agent flow cancel 1
```

其他：

```sh
work-agent flow stop                # 停掉工作站；有任务在做时会拒绝，--force 马上停，下次接着做
work-agent flow doctor claude       # 检查一个引擎守不守规矩，用额度
work-agent flow rules draft shop    # 按目录名起草风险规则，只打印，不改文件
work-agent flow backup              # 备份成一个 zip
```

工作站不会随电脑启动。任何一条要用到它的命令都会把它带起来。

## 在 agent 里派活

平时就在 Claude Code、Codex 里说话，也可以从那里派任务。先登记一次：

```sh
work-agent setup                    # 找到装了的工具，一个一个问你要不要装
work-agent setup --entry claude     # 只装到 Claude Code；可选 claude、codex、agy、grok、cursor
```

重启那个工具，然后直接说：

> 用工作站给 shop 派个任务：把刚才讨论的限流做了，每个 IP 一分钟 10 次。

> 工作站里现在有哪些任务在等我？

> 给 3 号任务留个意见：错误提示要中英文都有。

它能用的只有：`flow_start` 派任务，`flow_status`、`flow_list` 看进展，`flow_feedback` 留一份意见草稿，`flow_cancel` 请求取消，
`flow_request_decision` 帮你打开决定页面。意见和取消都要你在页面上确认才算数，批准和合并它碰不到。

## 仓库设置

每个仓库都有自己的设置：设置 → 仓库名单 → 点仓库的“设置”。常用的几项：

| 设置 | 例子 | 说明 |
|---|---|---|
| 测试命令 | `go test ./...` | 一行一条，按顺序跑，有一条不过就算没过 |
| 最多跑 | 10 分钟 | 每条测试命令的时限，默认 3 分钟 |
| agent 自己能跑的命令 | `go build ./...` | 不填就是上面的测试命令 |
| 从哪个分支开工 | `develop` | 不填就是 `main` |
| 合并请求合到 | `develop` | 不填就是同一个分支 |
| 别名 | `商城，前台` | 派任务时可以这么叫它 |
| 允许用的引擎 | Claude Code、Codex | 默认只有 Claude Code。代码会发给所选引擎的服务商 |

**风险规则**：需求里提到这些词，或者要改这些路径，就按高风险走，审得更严。agent 不能把它调低。

| 名字 | 路径 | 关键词 | 算作 |
|---|---|---|---|
| 支付 | `internal/payment/**` | 支付、退款 | 高风险 |
| 数据库结构 | `migrations/**` | 迁移、表结构 | 高风险 |

每个仓库都一样的，填在设置 → 共用设置里，不用一个个填。

### 让同事用上同一份设置

在仓库根目录放一个 `.work-agent.yaml`，提交到基线分支。仓库设置最下面的“让同事也用上这份设置”能替你生成：

```yaml
base_branch: main
mr_target: main
test_commands:
  - go vet ./...
  - go test ./...
test_timeout_seconds: 600
agent_commands:
  - go build ./...
  - go test ./...
hard_rules:
  - name: 支付
    paths: ["internal/payment/**"]
    keywords: [支付, 退款]
    risk: high
```

里面的命令会在你的电脑上跑，所以第一次和每次改动以后，都要你在页面上看过、点了“看过了，用上”才生效。你自己在页面上填了的，以你的为准；
风险规则两边都算。agent 的任务不能改这个文件。

## 工作站设置

| 在“设置”的哪里 | 能做什么 |
|---|---|
| 准备情况 | 还差什么，一项一项点过去弄好 |
| 引擎和分工 | 每一步用谁，例如 Claude 写、Codex 审；谁的额度用完了换谁；同时写几个任务 |
| 用量上限 | 每天、每个任务最多花多少、开多少次会话。到了就停下来问你 |
| 聊天软件 | 见[聊天软件](#聊天软件) |
| Jira、日历、代码平台 | 分给你的单子进收件箱，今天的日程进“今天”；加自己的 GitLab |
| 手机 | 见[手机](#手机) |
| 早报和提醒 | 几点发、要不要 |
| 数据和备份 | 见[数据和备份](#数据和备份) |

**接自己的 GitLab**：设置 → Jira、日历、代码平台，在最下面的“代码平台”左边填 `gitlab.example.com`，右边填 token。只看合并请求和 CI 的话，
token 给 `read_api`；想在工作站里发评论，要给 `api`。不填就不会去连任何 GitLab。GitHub 不用填，用的是 `gh` 的登录。

密钥都存在系统的钥匙串里，存进去以后页面上也看不到。

### 配置文件

`flow init` 写的配置只有两项，其余的都在页面上改，页面上改的优先，也不会动你手写的文件：

```yaml
# ~/.work-agent/config.yaml
dispatcher:
  workspace_root: /Users/me/code      # 加仓库时先从这里找
storage:
  db_path: /Users/me/.work-agent/data/work_agent.db
```

喜欢写文件的话，也可以把设置写在里面。仓库还是要在页面上加进名单才算：

```yaml
flow:
  engines: {worker: claude, reviewer: codex}   # 还有 evaluator、challenger、test_writer
  max_rework: 3                # 自动返工几次以后来找你
  step_timeout_minutes: 30     # 每一步最多跑多久
  max_writers: 2               # 同时写代码的 agent
dispatcher:
  default_base_branch: main
  runners:
    claude: {bin: /opt/homebrew/bin/claude}    # 不在 PATH 里时才要写
  projects:
    shop:
      test_commands: ["go test ./..."]
      allowed_engines: [claude, codex]
```

不在默认位置的配置，用 `--config 路径` 或环境变量 `WORK_AGENT_CONFIG` 指定。`WORK_AGENT_FLOW_HOME` 换掉放数据的目录，适合先试一试。

## 自动化

页面左边的“自动化”。到点做一件事，结果进收件箱：

| 名字 | 做法 | 什么时候 | 要做的事 |
|---|---|---|---|
| 依赖检查 | 让 agent 读代码，写一份报告 | 每周一 09:00 | 看看有没有很久没更新、或者已经停止维护的依赖 |
| 夜里跑全套测试 | 在干净的副本里跑命令 | 每天 02:00 | `go test -race ./...` |
| 新 issue 先看一眼 | 让 agent 读代码，写一份报告 | 有新 issue 时 | 这个问题是真的吗？在哪个文件？多大的改动？ |
| 每月清理 | 交给 agent 一个任务，照常等你批准 | 每月 1 日 | 删掉已经全量的开关和没人用的代码 |

写报告的 agent 只能读，还可以约好过一会儿再看一次。“有新 issue 时”用 `gh` 每 10 分钟看一次 GitHub，没有新的不花额度，一天最多看 10 条。

常写的需求可以存成模板。agent 估错几次同样的事，会自己起草一条规则，等你决定要不要。

## 聊天软件

把各个聊天软件里提到你的消息收到一个收件箱里。自带 28 种，不用另外下载：微信、企业微信、飞书、钉钉、QQ、Telegram、WhatsApp、Slack、
Discord、Teams、iMessage、邮箱等等。

```sh
work-agent flow connector list
```

设置 → 聊天软件，选一个，照页面上的步骤填好、启用。有的不是官方接口，可能有封号的风险，页面上会先说清楚，你同意了才启用。

- 不会把消息标成已读。
- 只发你自己写的、或者你看过并点了发送的回复。
- 批准和合并不能在聊天里做。
- 收到的一条消息可以直接变成待办，或者交给 agent，原文会一起带上。

要接别的，可以自己写一个连接器，什么语言都行，写法在 [connectors/README.md](connectors/README.md)（英文）。写好以后：

```sh
work-agent flow connector add ./my-connector
work-agent flow connector remove my-connector
```

连接器是一个程序，启用后能做你自己能做的任何事，只加你信得过的。

## 手机

工作站只开在这台电脑上，**不要放到公网**。手机走你自己的私有网络，例如 Tailscale：

1. 电脑和手机都装 Tailscale，登录同一个账号，在它的后台打开 MagicDNS 和 HTTPS Certificates。
2. 设置 → 手机，页面上有一句现成的命令，端口已经填好，在终端运行：`tailscale serve --bg <端口>`。
3. 把它给的 `https://…ts.net` 地址填回页面，点“加一台手机”，用手机扫码。

手机上能看进展、批准任务、处理收件箱和回消息。设置、密钥和备份只能在电脑上动。

## 知识库

一堆普通的 Markdown 文件，在 `~/.work-agent/flow/knowledge/`，自带 git 历史，什么编辑器都能打开。

在“问资料”里直接问：

> 订单超时取消是谁触发的？

有现成的页面就用页面回答；没有的话，点一下让 Claude 去读代码，写成一页，下次就不用再查。和 agent 的一次会话也能整理成页面。

每句话都要在来源里找得到原文，找不到的会被删掉。agent 写的先标“未核对”，你看过点“对，留下”。相关代码变了，页面会提醒。

## 数据和备份

数据都在 `~/.work-agent`。工作站开着时每天自动备份一份，默认在 `~/.work-agent/backups/`。

**再放一份到别处**：设置 → 数据和备份，填移动硬盘或同步盘里的一个文件夹，再设一个密码。放过去的是加密的。密码另外记好，忘了谁也打不开。

**恢复**，换电脑也是这样。原来的数据会挪到旁边，不会删：

```sh
work-agent flow stop
work-agent flow restore ~/.work-agent/backups/work-agent-20261223-143158.zip
```

自己点的备份没有加密，里面有聊天原文，放到别处前想一想。钥匙串里的密钥不在备份里，换电脑后要重新填。

**换新版**：设置 → 数据和备份 → “从源码编译并换上”。或者在终端里：

```sh
git pull && bun install
bun compile src/cli.ts --aot-harden=proof-checks,bounds-checks --outfile /tmp/work-agent-new
work-agent flow upgrade /tmp/work-agent-new
```

换之前先备份，新的 30 秒内起不来就自动换回原来的。换错了，同一页能退回上一版。

## 常见问题

**任务派不出去，说仓库不在名单里。** 设置 → 仓库名单，把它加进来。

**引擎“还不能用”。** 没检查过，或者它更新过版本。设置 → 引擎和分工，点它的“检查”。

**任务写着“先放着”。** 在等网络、额度或另一个任务。状态里写着等什么、到什么时候。不想等就点“现在就做”。

**每个任务都是高风险。** 这个仓库的风险规则还没确认。看过以后打开“这些规则我看过了”。

**测试命令超时。** 在仓库设置里把“最多跑”调大。

**页面打不开，或者说登录过期。** 运行 `work-agent flow ui`，会给一个新的登录链接。

**想看它在干什么。** 日志在 `~/.work-agent/flow/daemon.log`。也可以先 `work-agent flow stop`，再用 `work-agent flow daemon` 在前台跑。

**想先试试，不碰正式数据。**

```sh
export WORK_AGENT_FLOW_HOME=/tmp/try/flow   # 只在这个终端窗口里算数
work-agent flow init ~/code
work-agent flow stop                        # 试完停掉，/tmp/try 可以删
```

## 开发

```sh
bun run dev flow ui    # 从源码跑
bun run typecheck
bun test
bun run test:native    # 用编译出来的程序再测一遍聊天连接器
```

测试用临时的 git 仓库和假的 agent 程序，不需要账号，也不联网。`test/ui` 会用 Chrome 或 Chromium 打开页面点一遍，没有就跳过，也可以用
`CHROME_PATH` 指定。`KILLS=300 bun test test/flow/kill.test.ts` 会在随机时刻强杀工作站 300 次，查有没有丢东西。

## 许可证

[MIT](LICENSE)
