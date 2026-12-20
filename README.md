# dsh-sensitive-replace

敏感字符自动替换插件（v0.8.0）：

按用户自行维护的屏蔽表文档，在**内容进入会话上下文之前**、以及**请求出网之前**两个关口把命中字符替换为占位符，
从源头规避 DeepSeek 官方 API 的 `Content Exists Risk` 400（根因：特定政治敏感字符会命中官方审核）。
遇到 400 默认只记账、不擅自改内容（可显式打开 `stripEmojiOn400` 换成旧的「加硬清洗 + 重试」）。
替换是**单向且不可逆**的（详见[能力与边界](#必读能力与边界)）；屏蔽表格式不正确会在加载期明确告警。

本包是一个 **DSH Profile Bundle**（`package.json` 里声明 `dsh.bundle.patch`），装进 profile 即自动挂载。

**代码、版本与来源**

- **最新代码**在 GitHub 仓库 [`Short-Arm-Ape/dsh-sensitive-replace`](https://github.com/Short-Arm-Ape/dsh-sensitive-replace) 的 `main` 上，可能含尚未发布的改动；
- **正式版本**参见同仓库的 [Releases](https://github.com/Short-Arm-Ape/dsh-sensitive-replace/releases)（tag `vX.Y.Z`）或 npm [`dsh-sensitive-replace`](https://www.npmjs.com/package/dsh-sensitive-replace)——这两处同号，由 CI 从 tag 发布；引用版本号以它们为准；
- Gitee [`Short_Arm_Ape/dsh-sensitive-replace`](https://gitee.com/Short_Arm_Ape/dsh-sensitive-replace) 是 GitHub 的镜像，可能滞后。

**同类项目**：生态里已有 [dsh-text-guard](https://github.com/7771sd/dsh-text-guard) 等同类插件，差异见[与同类插件的关系](#与同类插件的关系)。

---

## 安装

前置条件：需确保 `dsh` 命令可用，本说明提供的命令所指的 profile 名默认 `web`，请根据实际情况修改。

### 方式一：从 npm 安装（推荐）

```bash
dsh plugin --profile web add dsh-sensitive-replace
```

`dsh plugin` 本质是在 profile 目录里跑 pnpm，并在装完后把「声明了 `dsh.bundle` 的依赖」自动并入 `dsh.profile.bundles` 层栈。
本包声明了 `dsh.bundle.patch`，所以它自带的 `cordis.patch.yml` 会在下次启动 profile 时被组合进去，无需手动编辑 `cordis.patch.yml` 。

装完重启该 profile（`dsh web` 的 profile 若开着 `patchReload: live`，改 patch 层可热生效；新增依赖仍建议重启一次）。

### 方式二：通过 git 从仓库安装

本包 `lib/` 是入库的，没有构建步骤：

```bash
# GitHub（可添加 #<tag> 或 #<commit> 参数指定版本，如下方所示的 #v0.8.0 ）
dsh plugin --profile web add github:Short-Arm-Ape/dsh-sensitive-replace#v0.8.0

# Gitee（国内镜像）
dsh plugin --profile web add git+https://gitee.com/Short_Arm_Ape/dsh-sensitive-replace.git
```

注：

- 生产环境建议下加 `#<tag>` 参数指定到最新正式版本。
- 安装 git 依赖要求**本机装有 git**，并且能连接到对应站点。
- 中国大陆地区用户若下载缓慢或不稳定可以从 Gitee 安装，但 Gitee 上的版本可能落后。
- pnpm 首次安装 git 依赖可能提示「允许构建」（`allowBuilds`）；本包没有 `prepare`/`postinstall` 脚本，按提示批准即可。

### 方式三：本地 tarball

```bash
dsh plugin --profile web add /abs/path/dsh-sensitive-replace-0.8.0.tgz
```

### 方式四：作为普通 npm 依赖安装 + 手动编辑 `cordis.patch.yml`

```bash
npm install /abs/path/dsh-sensitive-replace-0.8.0.tgz     # 或放进 profile 的依赖里
```

然后在 profile 的 `cordis.patch.yml`（用户 patch 层）里追加以下内容：

```yaml
- insert:
    - id: sensitive-replace
      name: 'dsh-sensitive-replace'
```

### [必读]准备屏蔽表

屏蔽表默认路径位于 `$DSH_HOME/sensitive-blocklist.yaml`（`$DSH_HOME` 默认 `~/.dsh`；Windows 上默认 `%USERPROFILE%\.dsh`；
可用 config `blocklistPath` 修改）。

本仓库不含具体的屏蔽词内容，**需要你自己维护屏蔽表**：把要屏蔽的字符按格式填进去，保存即生效（按 mtime 热重载，无需重启）。

屏蔽表的填写可参考 `samples/sensitive-blocklist.example.yaml` ——里面有全局 / 按 Provider ID / 按模型三种写法和 `re:` 正则。

注：如果启动时这个文件**不存在**，插件会写一张**空表模板**（只有格式说明，不含任何屏蔽词）并记一条日志。
这样"忘了建表"至少不会变成静默空转；但**空表 = 一条规则都没在生效**。已存在的文件永远不会被覆盖（`wx` 独占创建）；
无法建表（权限/路径问题）只在日志里告警，插件照常运行。若需取消该行为请设置 `createBlocklistIfMissing: false`。

### 配置覆盖

按行 id 覆盖（用户 patch 层在 bundle 层之后，后者生效）：

```yaml
- id: sensitive-replace
  config:
    enabled: true
    autoReplace: true
    detectUnfiltered: true
    blocklistPath: /abs/path/to/sensitive-blocklist.yaml
    replaceWith: '[BLOCKED]'
```

---

## 替换内容的时机（三道关口）

DSH 里发往模型的请求是**深冻结**的：`dsh-llm` 的消息工厂 `createMessage → freezeMessage → deepFreeze(structuredClone(...))`，
`dsh-agent-loop` 构请求时还会对每条消息 `deepFreeze()` 并 `Object.freeze(boundaryMessages)`。
所以在 `llm/stream` 瀑布里**原地改写** `options.messages` 会抛 `TypeError`（严格模式）——v0.4.0 正是踩在这里：
异常被 catch 掉后照常出网，自动面静默空转。**但改成"拷贝一份再发"就完全可行**，这正是 v0.5.0 的第一道关口。

| # | 关口 | 钩子 | 覆盖 |
|---|---|---|---|
| 1 | 进上下文（消息） | `agent/pre-step` | 用户输入、steering、插件形成的进入步骤的消息 → 返回 `{ kind:'enter', messages: 替换后的消息 }`（**保留消息 id**，不原地改写） |
| 2 | 进上下文（工具结果） | `tools/post-execute` | 网页抓取/搜索、读文件、命令输出等外部文本（含 `tool-result` 嵌套块）→ 返回 `{ kind:'accept', content: 替换后的块 }` |
| 3 | **出网前（整份请求）** | `llm/stream` | **历史消息 + 模型自己写过的内容 + tool-call 参数 + system**：深拷贝整份请求、替换命中内容后直接续到适配器边界 |

前两道关口发生在**写入会话日志之前**，所以替换结果持久生效。但"已经躺在日志里"的内容（本次会话早先读进来的、
模型自己写出来的、tool-call 参数）前两道关口碰不到——请求是从日志派生的，它们照样出网。第三道关口补上这个洞：

```text
llm/stream(options, next)
  ├─ 命中规则 → scrubRequest(options) 深拷贝清洗
  │            → llm.adapterStream(clean, undefined)   // 直接续链，不重进瀑布
  └─ 未命中   → next()                                  // 原样放行
```

不重进瀑布是有意的：其它 `llm/stream` 监听器（会话标题观察、检查点 flush）不会被同一次调用重复触发。
若 `adapterStream` 不存在则退回公开的 `llm.stream(clean)`，并用 WeakSet 防止递归。

### 400 自动恢复（`recoverOn400` / `stripEmojiOn400`）

400 有两种成因，插件对它们分得很清楚 —— **默认只记录，不猜着改内容**：

1. **内容风控**（`Content Exists Risk` 一类，响应里有 `error.message`）：某个词或符号没写进屏蔽表。
   治本是把词加进屏蔽表再重发。
2. **请求体被拒**（`INVALID_REQUEST`，响应里连 `error.message` 都没有）：是请求本身被打回，
   **剥 emoji 救不了它**，重发只是把同一份请求再打一遍。

**默认行为**：收到 400 只记一条 warn，并把读数写进 `sensitive_replace_status`（`last400`），
**不重试、不改写内容**。

**想保留兜底**：显式打开 `stripEmojiOn400: true`。此时 400 会给**这一次请求**打一个标记
（按 `agent/request-error` 载荷里的 `signal` 认人，和 `llm/stream` 的 `options.signal` 是同一个对象），
重试时在规则之外额外剥离 emoji / 旗帜 / 杂项符号（`[\u{1F000}-\u{1FAFF}]` 等），**命中即销**：

- 不跨会话、不跨步，也**没有时间窗口**（v0.7.3 及以前那个 10 分钟全局窗口，会把一次 400 剥给所有会话）；
- 只对带 `error.message` 的 400 重试；
- 重试次数仍由 `maxRecoveries` 封顶（默认 2 次 / 10 分钟），避免 400 循环。

> ⚠️ 打开前先知道代价：加硬剥离会把 emoji 换成**可见**占位符 `[BLOCKED]`，而模型拿到的上下文就是
> 替换后的样子 ⇒ 它可能把占位符当正文抄进文档。2026-11-11 用户就是这样踩到的。
> 所以另有 `notifyReplaced`（默认开）：替换发生时往请求末尾追加一条说明，告诉模型"占位符不是原文、别照抄"。
> `aggressive` / `aggressiveMs` 已废弃（常开剥离等于把 emoji 剥给所有请求），保留字段只为旧配置不报错。

### 出网前的 well-formed 兜底（`fixLoneSurrogates`）

有一种 400 跟屏蔽词**完全无关**：请求体本身不是合法 JSON。典型成因是模型在 `tool-call` 参数里写出
`\ud83d` —— 本意 6 个字符，JSON 一解码变成半个代理对（孤立高位代理），provider 的解析器直接判
`unexpected end of hex escape`，**整条请求被拒**；而这段参数躺在会话历史里，之后每一轮都被重放，重启也没用。
（2026-11-11 实测：247 KB 的请求体里只有一处 U+D83D，就足以让那个会话永久 400。）

插件会在出网前把请求里所有字符串的孤立代理项换成 U+FFFD；`tool-call` 的 `arguments` 是**原始 JSON 文本**，
要 parse → 修 → 再序列化才看得见毒。没有命中时零拷贝，一个字节都不动。

### 路由（provider/model）的判定

`agent/pre-step` / `tools/post-execute` 的载荷里没有 provider/model，而规则是分 Provider ID / 模型的。
插件监听 `agent/request` 瀑布，按 agent 记住最近一次解析出的 `provider`/`model`，供清洗时套用专属规则；
会话退场（`agent/disposed`）时清掉缓存。

**边界**：会话第一次请求之前路由还没解析出来，此时只套 `global` 规则；第一次请求之后，该会话的专属规则就都能用上。
出网前那一道直接用请求自带（且最准）的 `options.provider` / `options.model`，不受这个限制。

---

## [必读]能力与边界

**替换内容**（命中屏蔽表即换，三道关口合计覆盖）：

- 用户/插件发来的**新消息**（`agent/pre-step`，进日志前）；
- 所有**工具结果**文本（`tools/post-execute`，进日志前）；
- **出网前的整份请求**（`llm/stream` 深拷贝清洗）：历史消息、模型自己写过的 text/reasoning、`tool-call` 参数、system —— 包括**装插件之前就已经躺在日志里**的内容。

**不会替换的内容**：

- `tool-call` 参数里的替换是**文本级**的：它保持 JSON 合法，但如果某个规则正好匹配到 JSON 结构字符（比如规则里写了 `"command"`），替换后语义仍合法、只是工具可能收到不同参数 —— 规则尽量写"内容词"，别写结构词；
- 图片/文件附件（二进制，不参与文本替换）；
- 命中内容如果**不在**屏蔽表里，就不会被替换 —— 这是内容风控 400 的来源。默认插件只记录不救（不重试、不改写内容），治本是把词加进屏蔽表；只有显式开 `stripEmojiOn400` 时才走「加硬清洗 + 重试」兜底。

**替换是单向的，插件不提供还原**（挂之前先想清楚）：

- 关口 1/2 的替换发生在内容**写入会话日志之前**，所以日志里存下来的就是占位符；原文只存在于你的原始输入或外部数据源里，插件不会再写回去。
- 关口 3 只替换**发往 provider 的那一份副本**，会话日志保持原文（这是有意的，见[安全约定](#安全约定)）。因此同一个会话里，你看到的可能是原文、模型看到的是占位符 —— 两边**故意不一致**。
- 平台目前没有给插件「执行前改写 tool-call 参数」或「展示前改写助手文本」的合法挂点（`PreToolDecision` 只有 `allow` / `deny` / `cancel` / `ask`，不含改参；会话事件 append-only 且深冻结），所以占位符一旦落进日志或工具参数，就会**原样执行、原样展示**。
- 需要事后对回原文时，用 `replaceWith: '[BLOCKED:{n}]'` + 工具返回的 `hits` 明细，按屏蔽表当前文件**人工**对照；插件不会自动还原。

诊断：`sensitive_replace_status` 工具（只读）给出规则数、**屏蔽表是否存在**、各关口清洗次数、最近一次出网前替换处数、是否处于加硬清洗、400 自动恢复次数，
以及**每条规则的命中次数**（只给编号 / 位置 / 次数 / 距今秒数，不含规则文本：编号规则见[形态](#形态)）和**屏蔽表形态警告明细**。

---

## 与同类插件的关系

解决同类问题的插件不止一个，最接近的是 [dsh-text-guard](https://github.com/7771sd/dsh-text-guard)（作者 7771sd，MIT）。
两者思路一致（都在内容进日志前中和），差别在覆盖面与运维方式：

| 能力 | 本插件 | dsh-text-guard |
|---|---|---|
| 进日志前中和（`agent/pre-step` / `tools/post-execute`） | ✅ | ✅ |
| `run_code` 子分发日志副本（`tools/ptc-dispatch-log`） | 不需单独挂（子分发结果写该日志前已经过 `tools/post-execute`，见下） | ✅ 另挂一道 |
| **出网前整份请求清洗**（`llm/stream`）：历史消息、模型自己写过的内容、tool-call 参数、**system prompt** | ✅ | ❌（其 README 把"system prompt 里的文本"列为已知盲区） |
| **400 自动恢复**（加硬清洗 + 同会话 retry） | ✅ 需显式开 `stripEmojiOn400`（默认只记账） | ❌ |
| 目标形态 | 用户维护的 YAML 屏蔽表（字形 / `\u{XXXX}` / `re:` 正则），global → Provider ID → 模型三级链 | 配置里的码位序列（`regional-pairs` 或 `exact`） |
| 改配置后 | 保存即生效（按 mtime 热重载） | 需重新挂载 bundle |
| 诊断面 | `sensitive_replace_status`（计数 + 每条规则命中 + 形态警告）、`replace_sensitive`（手动清洗任意文本） | 无 |

**关于 `tools/ptc-dispatch-log`**：本插件没有单独挂它，因为 `run_code` 的子分发结果是**先过 `tools/post-execute`、再写日志**的 ——
`dsh-tools` 的 `commit()` 先 `scheduler.finalize()`（= 跑 post-execute）拿到结果，之后 `settle()` 才用这份结果写 `tool/ptc-dispatch` 事件，
所以子分发内容不会绕过第二道关口。要自行核对，看 `dsh-tools/lib/index.js` 里的 `finalizeScheduledExecution` 与 `shapeDispatchLog` 两条路径即可。

建议：只要**码位级、零配置**的方案（专治 emoji/旗帜一类码位）用 dsh-text-guard 更轻；
要**出网前兜底（含历史内容与 system prompt）+ 400 自动恢复 + 可热改的屏蔽表**就用本插件。
两者可同时挂载（规则各自独立），但没必要 —— 本插件覆盖了它除那道冗余挂点之外的全部能力。

生态里还有一批**目标不同**的插件：PII / 凭据脱敏（`dsh-privmask`、`dsh-privacy-protector`）、
屏蔽文件读取（[Yazzyk/dsh-file-shield](https://github.com/Yazzyk/dsh-file-shield)）、隐私掩码（[Huauauaa/dsh-privacy-mask](https://github.com/Huauauaa/dsh-privacy-mask)）等 ——
它们的目标"不想让模型看到什么"，本插件的目标"避免官方 API 400造成会话中断"。

---

## 形态

**本插件不内置具体屏蔽词**，而是**需要用户维护一份 YAML 屏蔽表**，按「全局 / Provider ID / 模型」分类，手动填入需要屏蔽的字符或短语（字形、`\u{XXXX}` 码位、正则均可）。

- 默认文档：`$DSH_HOME/sensitive-blocklist.yaml`（可用 config `blocklistPath` 覆盖）
- 结构：
  - `global:` —— 对所有 Provider ID 生效的字符列表（最通用）
  - `providers:` 下按 Provider ID 分键 —— 键 = **DSH 的 provider 路由 id**（即请求 `options.provider`，如 `deepseek-official`）
- **保存即生效**：按文件 mtime 热重载，增删屏蔽项无需重启
- **文件不存在时写空表模板（v0.7.1，兜底）**：启动时写一份带说明的空表模板，不覆盖已有文件；建不出来只告警不报错。**空表等于没有规则**，这不是开箱即用，是怕你忘了建表变成静默空转

```yaml
# 敏感字符屏蔽表（支持注释）
global:
  - '\u{1F600}'             # 对任何 Provider ID 生效（emoji 码位举例）
providers:
  deepseek-official: []     # 仅对 DeepSeek 官方生效（Provider ID 精确匹配）
```

### 匹配模式（按 Provider ID / 模型，三级链）

`providers.<键>` 的键对应当前请求的 `options.provider` —— 这是 **DSH 的 provider 路由 id**（设置页 / `settings.yaml` 里每个 provider 配置的 id），**不是显示名、也不是厂商名**。
按「来源名」猜键名（`deepseek` 对不上真实 id `deepseek-official`）会导致专属规则**静默空转**。

三级匹配链（从宽到窄，同时生效叠加）：

1. `global` —— 对任何 Provider ID 生效；
2. `providers.<id>` —— Provider ID 匹配：精确键优先，键尾带 `*` 为前缀模式（一族 id 共用，多命中取最长前缀）；值可为数组（简单）或对象 `{ '_': 基础, models: 按模型 }`；
3. `providers.<id>.models.<model>` —— 再按模型细分（`options.model`），模型键精确优先，键尾 `*` 为前缀模式。

```yaml
providers:
  deepseek-official:
    _:
      - '示例词A'                    # 该 Provider 所有模型的基础规则（对象形态的基础规则放 `_`）
    models:
      'deepseek-flash': [ ... ]      # 精确键：本机真实 model id，只对该模型生效
      'deepseek-*': [ ... ]          # 前缀模式：一族模型共用（多命中取最长前缀）
  'deepseek*': [ ... ]               # 前缀模式：一族 Provider 共用（此处为举例）
```

> ⚠ **这页最容易写错的三种写法**（都真实踩过，注意对照）：
>
> 1. **数组形态里再缩进写 `models:`** —— YAML 直接报错 `bad indentation`（序列里不能放映射键）。只有基础规则时用数组 `deepseek-official: [ '词A' ]`；要按模型细分就必须改成对象形态、基础规则放 `_` 下（如上例）。
> 2. **`models:` 与 `deepseek-official:` 同级** —— 会被解析成**另一个 provider**（id 就叫 `models`），里面的条目**永不命中**。v0.7.0 起这种形态会在加载期明确告警（旧版是静默失效）。
> 3. **模型键写成显示名/厂商名/猜的版本号** —— 必须写本机真实的 `options.model`（如 `deepseek-flash`）；用 `deepseek-v4-flash`、`deepseek-ai/*` 这类猜的键不会命中（v0.7.0 起，若该 provider 因此一条规则都没解析出来，也会告警）。
>
> 另外记住：**精确键命中后不再回落到前缀键**（设计行为）。所以同一个 model 上，`models` 里写了精确键时，同族的前缀键不会再生效——想验证前缀键，换一个没有精确键的 model 试。

#### 写错形态会告警（v0.7.0）

屏蔽表的**语法错误**（YAML 解析不了）一直是显式的：记 `parseError`、自动面空转、日志与工具面都提示。
但**语法合法、语义写错**的形态过去是**静默失效**的 —— 用户以为规则在防抖，实际一条都没生效。v0.7.0 起这类形态会变成警告：

- 在**加载/热重载时打进运行日志**（`屏蔽表警告: …`，每条一行，只在屏蔽表版本变化时打，不刷屏）；
- 同时出现在 `sensitive_replace_status` 的 `warningList` 与 `replace_sensitive` 的 `note` 里。

覆盖的形态：顶层出现 `global` / `providers` 之外的键（`models:` 写错位置会被点名）、`providers.models` 被当成 provider id、
provider 下直接写模型名、`global` / `providers` / `models` 类型不对、条目不是字符串（数字/布尔没加引号）、`re:` 正则无效、
以及兜底的"这个 provider 一条规则都没解析出来"。警告只报**位置与形态**，不复制规则内容。

#### 规则编号（`sensitive_replace_status` 里的 `ruleHits.n`）

去重后按**出现顺序**编号：先是 `global` 的条目，再按文件顺序遍历 `providers`（每个 provider 先 `_` 基础规则、再 `models` 下的各模型键）。
同一段规则文本在文件里出现多次时只占一个编号，计数合并到首次出现的位置。
有了它就能回答"我新加的那条规则到底有没有在真实流量里命中"，而不用发测试消息：

```text
ruleHits: [ { n: 3, scope: 'providers.deepseek-official/models.deepseek-flash', count: 12, lastAgoS: 40 } ]
```

`n` = 编号（0 表示该规则已从屏蔽表里删掉，或来自 400 加硬清洗的内置规则），`scope` = 它在文件里的位置，`count` = 累计命中次数，`lastAgoS` = 距今多少秒。
**不含规则文本**，可安全贴给别人看。

### 条目写法

- 普通字符串 = 字面量（精确匹配，`\u{XXXX}` 码位会自动解码）；
- `re:...` = 正则表达式（`u` 标志、大小写敏感；无效正则**跳过并记警告**，不中断其它规则）
  ```yaml
  global:
    - 're:机密[0-9]{2,}'
  ```
- 占位符支持 `{n}` 模板：`replaceWith: '[BLOCKED:{n}]'` ⇒ 每次命中替换为**带规则序号**的占位符（1 起：`global` 在前、当前 Provider/模型规则在后），
  配合工具返回的 `hits` 明细（`n` × `count`），按屏蔽表当前文件对应条目即可**还原原文**；不写 `{n}` 时保持单一 `[BLOCKED]`（默认，向后兼容）。

> 值写法：单引号 `'...'`（内容原样）或裸写；**不要用双引号包 `\u{XXXX}`**（YAML 会把它当转义解析而报错 —— 若文件写坏，插件自动面空转并在日志/工具结果提示「YAML 解析失败」，不影响其它功能）。

---

## 400 记录与屏蔽表编辑器（v0.8.0）

### 400 记录

`agent/request-error` 收到 400 时，把**当时出网的那份请求**写进本机一条 JSONL 记录
（`$DSH_HOME/sensitive-replace/400-records.jsonl`，`record400` 默认开；`record400Keep` 默认保留最近
200 条，`record400Path` 可改路径）。记录里有请求原文、时间、会话、轮/步、provider / model、状态、
请求字节数、消息数、可疑码位清单、命中规则编号与文件内偏移。

**原文只在本机**：`sensitive_replace_status`、设置页的「400 记录索引」与日志都只给索引
（时间、会话、轮/步、规模、可疑码位、规则编号、偏移）；看原文请直接打开这个本机文件。
还没有 400 时不会建这个目录。

### 屏蔽表编辑器（`editorGui`，默认开）

装好 0.8.0 并重启 `dsh web` 后，打开 **设置 → 屏蔽表**：

- 按三级结构列出 `global` / `providers.<id>` / `providers.<id>.models.<model>`；
  每条规则可选「字面量 / 码位 / re: 正则」，旁边显示这条规则的命中次数；
  下方是命中列表与 400 记录索引（与 `sensitive_replace_status` 同源）。
- 「校验」只校验不落盘；「保存」按行写回，**只动改过的行，其它行与注释保留**；
  存完按 mtime 热重载，下一次请求就生效，**不用再重启**。
- 保存前会用插件自己的 `parseBlocklist` 校验；形态写错（如 `models:` 放错位置）会显示错误/警告并拒绝写入。
  文件在你打开后被别处改过时返回冲突（不会覆盖新内容）。
- 支持 YAML 锚点/别名：一份规则用 `&name` 定义、另一处用 `*name` 引用时，编辑器仍可读写；
  一旦改到这份共享列表，就会把别名展开成各自独立的列表（之后两边不再共享）。
- 浏览器与宿主之间，规则文本一律是 `\u{XXXX}` 码位转义形态（只含 ASCII）；
  「在本页显示字形」只是本机页面的显示开关，不影响传输。
- 编辑器不会自动替你写入任何规则。`editorGui: false` 可关掉这套界面与接口；
  没有 web 服务的 profile 本来就不会注册。

---

## 在插件列表里显示成什么样

插件管理列表里的**名字 / 简介 / 图标**全来自包元数据，跟代码无关：

| 字段 | 本项目 | 说明 |
|---|---|---|
| `package.json` 顶层 `icon` | `icon.svg` | 相对本包路径、必须留在包内；支持 SVG / PNG / JPEG / WebP，≤ 256 KiB；不许引用外部资源 |
| `locale/en.json` + 同目录 `<lang>.json` | `locale/en.json`、`locale/zh.json` | 每个文件写 `{"meta": {"title": "...", "description": "..."}}`，按界面语言切换 |
| `exports["./locale/*.json"]` | 已加 | **不加这条，loader 解析不到 locale**；且 `en.json` 不存在时整套多语言都不生效 |

缺字段时的回退：`meta.title` → `package.json.name`，`meta.description` → `package.json.description`。
实测（2026-11-11）：加这些之前列表里显示的是技术名 `dsh-sensitive-replace` + 整段 npm description、没有图标；
加上之后 `readPluginMeta` 返回 `{ title: {en, zh}, description: {en, zh}, icon: data:image/svg+xml;base64,… }`。
`tests/manifest.test.mjs` 把图标规格与 locale 契约钉住了。

## 工具面

- `replace_sensitive` —— 手动清洗任意文本；`provider` / `model` 缺省只套全局规则，指定时叠加对应专属规则；返回清洗后文本、替换计数与命中明细（`hits`）。
- `sensitive_replace_status` —— 只读诊断：规则数、**屏蔽表是否存在**、各关口清洗次数、最近一次出网前替换处数、是否处于加硬清洗、400 自动恢复次数、
  **每条规则的命中次数**（`ruleHits`：编号 / 位置 / 次数 / 距今秒数）与**屏蔽表形态警告明细**（`warningList`）。
  **不返回任何屏蔽词内容**（规则只以编号出现），可安全用于确认"出网前清洗是否真的在工作"、以及"新加的规则有没有真的命中"。

---

## 配置（profile `cordis.patch.yml` 里按行 id 覆盖）

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| enabled | boolean | true | 总开关（工具面 + 自动面） |
| autoReplace | boolean | true | 进上下文前自动替换（`agent/pre-step` + `tools/post-execute`） |
| dispatchScrub | boolean | true | **出网前清洗整份请求**（深拷贝后替换，含历史 / 模型输出 / tool-call 参数 / system） |
| detectUnfiltered | boolean | true | 未开启 `dispatchScrub` 时的只读扫描：仍有命中就记警告 |
| recoverOn400 | boolean | true | 400 时记录读数（`last400`）；是否顺手重试由 `stripEmojiOn400` 决定 |
| stripEmojiOn400 | boolean | **false** | 允许加硬重试：只给**那一次** 400 的请求打标（按 `signal`），重试时额外剥离 emoji / 符号并**命中即销**。会污染模型上下文（占位符被照抄），默认关 |
| notifyReplaced | boolean | true | 真的替换过时，往请求末尾追加一条给模型看的说明："占位符不是原文，别照抄进文件" |
| fixLoneSurrogates | boolean | true | 出网前把字符串里的**孤立代理项**（半个 UTF-16 代理对）换成 U+FFFD。不修的话 provider 会把整条请求判成「非法 JSON」（`unexpected end of hex escape`）；`tool-call` 的 `arguments` 走 parse → 修 → 再序列化 |
| record400 | boolean | true | 收到 400 时把当时出网的请求写进本机 JSONL（`$DSH_HOME/sensitive-replace/400-records.jsonl`）；原文只在本机，工具 / GUI 只给索引 |
| record400Keep | number | 200 | 400 记录最多保留最近多少条（超出后从最旧的开始丢） |
| record400Path | string | `$DSH_HOME/sensitive-replace/400-records.jsonl` | 400 记录文件路径 |
| editorGui | boolean | true | 在设置页注册屏蔽表编辑器（宿主接口 `/sensitive-replace/*`）；没有 web 服务的 profile 自动跳过 |
| aggressiveMs | number | 600000 | **已废弃**（没有窗口了）；保留字段只为旧配置不报错 |
| aggressive | boolean | false | **已废弃**（常开剥离等于把 emoji 剥给所有请求）；保留字段只为旧配置不报错 |
| maxRecoveries | number | 2 | 10 分钟窗口内最多重试几次（防 400 循环） |
| blocklistPath | string | `$DSH_HOME/sensitive-blocklist.yaml` | 屏蔽表文档路径 |
| createBlocklistIfMissing | boolean | true | 文件不存在时兜底创建空表模板（已存在绝不覆盖；失败只告警；空表=无规则） |
| replaceWith | string | `[BLOCKED]` | 替换占位符——含 `{n}` 时按规则序号编号（便于还原），明示内容被屏蔽而非静默删除 |

`replaceWith` 用进 `tool-call` 参数时会自动做 JSON 转义，不会把参数弄成非法 JSON。

---

## 测试用例

安装/构建后所有断言都可直接跑，判断链路真通（不是只看退出码）。

### 自动单测（在包目录执行）

```bash
npm install          # 装运行依赖 js-yaml 与 peer（cordis / schemastery / dsh-tools / dsh-llm）
npm test             # 等价于裸 `node --test`
```

裸 `node --test`（自动发现 `tests/` 下的用例；**别用** `node --test tests/` 或 `node --test tests`——Node 会把目录当模块入口，直接报 `MODULE_NOT_FOUND`；也别用 `node --test test/*.test.mjs` 这类通配写法——不通配展开的 shell 会跑 0 个用例假绿）。十二个文件：

> 仓库内所有用例的 provider / model 键与规则条目都是**编造的占位符**，不含真实屏蔽词。

- `tests/match.test.mjs`（8 条）：三级匹配链——`global` 兜底、Provider ID 精确键、键尾 `*` 前缀模式（多命中取最长）、未命中时只套全局、显式空键阻止回落。
- `tests/features-v040.test.mjs`（8 条）：模型精确 / 模型前缀 / 未命中只基础、显式空模型键防回落、Provider 前缀族内按模型、正则命中 + 无效正则记警告、`{n}` 编号占位符 + `hits` 明细、默认无 `hits`、`global` 在前、旧数组形态等价。
- `tests/auto-v041.test.mjs`（14 条）：用假 ctx 捕获真实注册的监听器来驱动 —— `agent/pre-step` 替换且**保留消息 id / 不原地改写**、无命中与 `reject` 原样透传、空表不介入；`tools/post-execute` 替换 content 与 `tool-result` 嵌套块、value / block 形态不动；路由追踪（`agent/request` 之后套用专属规则、`agent/disposed` 后回到只 global）；开关组合、坏屏蔽表不抛；以及**根因回归**（对 `dsh-llm` 工厂产出的真实深冻结消息同样能清洗）。
- `tests/outbound-v050.test.mjs`（8 条）：`scrubRequest` 覆盖 text/reasoning/tool-result/tool-call 参数/system 且不动原请求、保留消息 id；tool-call 参数的 JSON 安全性（占位符含引号也不破 JSON）；`llm/stream` 命中时**不调用 next、直接续到 `adapterStream`**、无命中时放行、`dispatchScrub=false` 退回只读扫描；`agent/request-error` 的 400→retry、非 400 放行、超上限放弃；400 之后**规则外的 emoji 也被加硬清洗剥离**。
- `tests/v070.test.mjs`（8 条）：形态警告（`models:` 写错位置、顶层杂键、`global` 类型错、provider 下直接写模型名、非字符串条目只报一次、合法文档零警告）；规则编号顺序；`replaceText` 的 `sink` 回调与向后兼容；三道关口的命中落到对应规则编号且**状态输出里不含规则文本**；热重载后警告进运行日志。
- `tests/v071.test.mjs`（9 条）：屏蔽表缺失时建空表模板、已存在不覆盖；`ensureBlocklist` 与模板内容。
- `tests/v072.test.mjs`（4 条）：状态行里的屏蔽表存在标记；版本号对齐。
- `tests/v073.test.mjs`（4 条）：默认不剥 emoji（配置默认 / 出网清洗 / 400 钩子三处）；纯函数对无规则文本零改动。
- `tests/v074.test.mjs`（8 条）：400 按 `signal` 只打一次标、跨会话隔离、无 `error.message` 不重试、替换说明注入。
- `tests/v075.test.mjs`（6 条）：孤立代理项修复（三种代理形态、tool-call 参数仍是合法 JSON、干净请求零拷贝）。
- `tests/manifest.test.mjs`（3 条）：图标规格与 locale 契约。
- `tests/v080.test.mjs`（18 条）：400 记录落盘/保留/按 `signal` 认人；编辑器状态与保存（注释保留、409 冲突、跨站 403、三级增删）；传输只含 ASCII；YAML 锚点/别名展开（改别名 / 改锚点 / 删锚点）；命中列表与状态一致。

期望结果：**tests 99 / pass 99 / fail 0**（EXIT=0）。

### 30 秒手测（链路是否真通）

示例屏蔽表（`samples/sensitive-blocklist.example.yaml`）在 `global` 里放了一个**随机低碰撞占位符** `blocklist-check-9f3a8c21e7`（不含任何真实敏感词）。把它复制为 `$DSH_HOME/sensitive-blocklist.yaml` 后：

1. **工具面**：调工具 `replace_sensitive`，`text` 含 `blocklist-check-9f3a8c21e7`，`provider` 不填；
   期望返回 `removed=1`、`cleaned` 里出现 `[BLOCKED]`。
2. **进上下文关口**：让 agent 跑一条命令 `echo blocklist-check-9f3a8c21e7`；
   期望**你看到的工具结果里就是 `[BLOCKED]`**（说明结果在写入日志前已被替换），日志同时出现
   `工具结果进入上下文前替换 1 处命中字符`。
3. 再直接给 agent 发一句含该占位符的话；模型看到的内容里该串应已被换成 `[BLOCKED]`。
4. **出网前关口**：把该串放进 agent 的**命令行参数**里（tool-call 参数不会被关口 1/2 洗，会原样留在日志），
   然后调 `sensitive_replace_status`：`dispatchScrubs` / `dispatchLast` 应该 > 0 —— 证明请求在出网前被拷贝清洗过。
5. 验证完删掉该占位符，换成你自己的屏蔽词。

---

## 配套工具：找出"到底哪个字符触发 400"

仓库根目录带两个等价的探测脚本，用于**找出到底是哪些字符让官方 API 返回 400**（本插件最初的屏蔽表就是这么定位出来的）。
它们直接打 `chat/completions`（`max_tokens: 1`），三种模式：

| 模式 | 用途 |
|---|---|
| `single` | 输入一个词、回车即发 —— 快速验证"这个词是不是触发词" |
| `batch` | 一行按空格分词逐个发 —— 一次过筛一批候选 |
| `binary` | 多行输入、单独一行 `END` 提交 —— 命中后**自动二分 + 边界重定位**，把长文收敛到最小触发片段 |

| 平台 | 脚本 | 依赖 |
|---|---|---|
| Windows | `content-risk-interactive.ps1` | PowerShell（Windows 自带 `curl.exe`） |
| Linux / macOS | `content-risk-interactive.sh` | `bash` 4+ 与 `curl`（不需要 jq / python） |

Windows：

```powershell
$env:DSK_PROBE_KEY = '你的 API key'      # 也可不设，脚本会提示输入
pwsh -File .\content-risk-interactive.ps1
```

Linux / macOS（脚本没带执行位也可以直接 `bash` 跑）：

```bash
export DSK_PROBE_KEY=sk-...
bash content-risk-interactive.sh                                   # 交互模式
bash content-risk-interactive.sh -m deepseek-flash -t '待测文本'      # 单发
bash content-risk-interactive.sh -m deepseek-flash -b -t '长文本…'    # 二分（非交互，可直接进脚本/CI）
bash content-risk-interactive.sh -m deepseek-flash -f ./可疑摘录.txt
bash content-risk-interactive.sh -e https://your-gateway/v1/chat/completions -m deepseek-flash -t hi
```

交互模式两版通用：`mode single|batch|binary` 切模式、`model <名>` 切模型、`file <路径> [起始] [长度]` 发送文件切片、`h` 帮助、`q` 退出。
Linux 版另有非交互开关 `-t`（单发）/`-T`（批量）/`-f`（文件，配 `-s` 起始、`-n` 长度）/`-b`（二分），退出码：
`0` = 未触发（HTTP 200）、`2` = 触发 400、`3` = 网络或其它失败、`4` = 用法 / key 缺失。

两版的判定是一致的（v0.7.0 起 PS1 也补上了）：二分收尾都会用长度 n-1 的前缀/后缀确认"不存在更短的连续触发片段"，
再删掉中间一个字符看是否仍然触发，从而把 `最小连续片段（整段字符缺一不可）` 与 `上下文组合触发（两个分离片段共同作用）` 分开报。
平台差异只有两处：Linux 版带非交互开关与退出码（便于脚本化），并把切片对齐到 UTF-8 字符边界
（locale 不支持多字节时先尝试用 UTF-8 locale 重跑自己，否则用 `iconv` 校验边界），
避免切出半个汉字/emoji 导致请求本身非法、从而产生**假 400**。

> ⚠ 用 v0.7.0 之前的 PS1 探测过的话，结论值得复查一遍：旧版用 `Set-Content -Encoding utf8` 写请求体，
> 在 PowerShell 5.1 上会带上 **BOM**，而带 BOM 的 JSON 在严格的网关/后端看来是非法请求体 ——
> 它回的 400 与 `Content Exists Risk` 的 400 长得一样，会被当成"命中触发词"，把二分引向不存在的片段。
> 现在请求体写成无 BOM 的 UTF-8（与 Linux 版行为一致）。

两个脚本都**不内置任何屏蔽词、不内置 key、不写任何配置文件**：key 只从 `$DSK_PROBE_KEY` 或现场输入取（Linux 版还支持 `-k`，但会警告它留在 shell 历史里），
命中的片段只打印在你的终端里（别把含命中片段的输出贴到公开处）。
它们是独立工具，不参与插件运行；不需要就删掉（`package.json` 的 `files` 里没有它们，npm 包不会带上）。

---

## 故障排查

**`dsh: failed to read overlay …/dsh-sensitive-replace/cordis.patch.yml: ENOENT`（启动就挂）**

这条不是屏蔽表的问题，而是**装进 profile 的那份包不完整**（`cordis.patch.yml` 没了）：
DSH 读到 `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，去包目录里找却找不到，于是启动失败。
本包的 `files` 里含该文件，`npm pack` 出来的包里一定有它 —— 所以出现这个错，说明那份包本身缺文件
（常见于手工组装过包目录、或用旧产物解包后只拷了一部分）。

```bash
# ① 看那份包里到底有没有这个文件
ls "$DSH_HOME"/profiles/<profile>/node_modules/dsh-sensitive-replace/cordis.patch.yml
# ② 有就用当前版本覆盖重装；急用可以先卸掉让 DSH 起来
dsh plugin --profile <profile> remove dsh-sensitive-replace
dsh plugin --profile <profile> add /abs/path/dsh-sensitive-replace-0.7.2.tgz
```

自己打的包也可以先 `npm pack --dry-run` 看一眼：文件列表里应当有 `cordis.patch.yml`。

**插件装上了、屏蔽表却是空的**：先确认表在哪（`sensitive_replace_status` 里 `blocklistExists` 为真、且 `规则 全局0/来源0 组` 就是"表在但没写规则"）。
如果文件压根不存在，v0.7.1 起会**兜底**写一张空表模板，日志里有
`屏蔽表不存在 → 已创建空表模板: <路径>`；照那个路径填规则即可。若文件确实存在但一条规则都没加载，
看 `sensitive_replace_status` 的 `warningList`（形态写错会明确告警）与 `blocklistExists`。

---

## 安全约定

源码 / 日志 / 输出不携带屏蔽字符字形，只以码位、计数与规则序号出现；替换位为纯 ASCII 占位符（默认 `[BLOCKED]`），明示内容被屏蔽而非静默删除。**本仓库任何文件（含 `tests/`、`samples/`、README、两个 `content-risk-interactive.*` 探测脚本与类型注释里的示例）都不含真实屏蔽词** —— 示例一律用随机低碰撞占位符（`blocklist-check-…`）或编造的 provider / model 键；真实屏蔽表只存在于使用者本机 `$DSH_HOME/sensitive-blocklist.yaml`，发布包可放心分发。

> 400 记录的原文（可能含屏蔽词字形与你当时的对话内容）是**主动写在本机**的
> `$DSH_HOME/sensitive-replace/400-records.jsonl`，用于事后查「当时到底发了什么」；
> 不要把这个文件分享出去。工具结果、日志与设置页只给索引。

> 仓库内的规则条目、provider / model 键与码位示例都可以逐条读；`sensitive_replace_status` 的 `ruleHits` / `warningList` 也只给编号、位置与次数，不含条目文本。

> 也就是说：**出网前那道清洗不写日志、也不回填日志** —— 日志里保留原文，只有发往 provider 的那一份被替换。
> 这是有意的：不改写会话日志的"可重建"语义，人类看到的对话记录也保持完整。

---

## 版本变更

### 0.8.0

- **400 记录**：收到 400 时把当时的出网请求写进本机
  `$DSH_HOME/sensitive-replace/400-records.jsonl`（`record400` 默认开，`record400Keep` 默认 200 条）。
  记录含原文，但**原文只留在本机**；工具 / 日志 / 设置页只给索引（时间、会话、轮/步、规模、
  可疑码位、命中规则编号、偏移）。
- **屏蔽表编辑器**（设置 → 屏蔽表）：按三级结构增删改规则、保存前校验、显示每条规则的命中次数、
  命中列表与 400 记录索引；保存按行最小改动并保留注释，存完热重载、不用重启。
  编辑器支持 YAML 锚点/别名：改到共享列表时会把别名展开成独立列表。
- **类型声明补齐**：`Config` 加上 `record400` / `record400Keep` / `record400Path` / `editorGui`；
  新增 `redactRules` 与 `safeParseError` 两个导出声明。
- 新增 `tests/v080.test.mjs`（18 条），全量 **99 条**。（0.7.3–0.7.5 的变更见 `CHANGELOG.md`。）

### 0.7.2

- **状态行能看出屏蔽表在不在**：`sensitive_replace_status` 的那行中文里补了 `｜屏蔽表 存在` /
  `｜屏蔽表 缺失（未建表）`（紧跟规则数）。0.7.1 只把 `blocklistExists` 放进了结构化输出，
  看工具结果时仍然分不清"表是空的"和"表没读到"。
- 工具 description 同步写清这一项。
- 新增 `tests/v072.test.mjs`（4 条），全量 59 条。

### 0.7.1

- **屏蔽表缺失不再是一片空白**：启动时若 `blocklistPath` 指向的文件不存在，就写一张**空表模板**
  （只有结构说明与 `global: []` / `providers: {}`，不含任何屏蔽词），并在日志里写明路径 ——
  用户不用猜文件该放哪、该长什么样。约束：`wx` 独占创建，**绝不覆盖**已有文件；父目录不存在会一并创建；
  创建失败（权限/路径非法）**只告警、不抛异常**，插件照常运行（规则为空）。开关 `createBlocklistIfMissing`（默认 true）。
- `sensitive_replace_status` 增加 `blocklistExists`（0.7.2 起也显示在那行中文里），用来区分"表是空的"与"表没读到"。
- 新增 `ensureBlocklist()` / `BLOCKLIST_TEMPLATE` 两个导出，便于脚本侧复用同一份模板。
- 新增 `tests/v071.test.mjs`（8 条），全量 55 条。

### 0.7.0

- **屏蔽表写错的形态不再静默失效**：`parseBlocklist` 现在会记录「语法合法但语义写错」的形态（顶层杂键、`providers.models`
  被当成 provider id、provider 下直接写模型名、`global`/`providers`/`models` 类型不对、数字/布尔条目没加引号、
  以及"这个 provider 一条规则都没解析出来"），并在**加载/热重载时逐条打进运行日志**；`sensitive_replace_status`
  新增 `warningList`，`replace_sensitive` 的 `note` 也会带上。警告只报位置与形态，不复制规则内容。
- **规则级命中计数**：`sensitive_replace_status` 新增 `ruleHits` —— 每条规则（按文件出现顺序编号）的累计命中次数与
  距今秒数，`scope` 指明它在文件里的位置。可用来确认"新加的规则到底有没有在真实流量里命中"，而不必发测试消息。
  仍然**不返回任何屏蔽词内容**（只给编号）。
- `replaceText` / `replaceBlocksCopy` / `replaceMessageCopy` / `scrubRequest` 新增可选的 `sink(rule, count)` 回调
  （不传则行为与 v0.6.2 完全一致），自动面用它做上述计数。
- 无效 `re:` 正则的警告文案改为**只报位置**（`global 第 N 条` / `providers.<id>.models.<model> 第 N 条`），
  不再把正则模式文本复制进警告 —— 避免警告本身成为泄露面。
- 文档：补「替换不可逆」的明确说明、与同类插件（dsh-text-guard 等）的差异对比、探测脚本用法。
- **新增 Linux / macOS 版探测脚本 `content-risk-interactive.sh`**：与 PowerShell 版功能对齐（single / batch / binary），
  另有非交互开关与退出码（便于脚本化），二分收尾多两条判定以区分「整段缺一不可」与「两个分离片段共同作用」，
  并把切片对齐到 UTF-8 字符边界以免产生假 400。
- 新增 `tests/v070.test.mjs`（8 条），全量 46 条。

### 0.6.2

- **仅打包与文档，无行为变化**：仓库公开前的清理 —— 测试与文档示例里的真实屏蔽表内容
  与本机标识（provider / model 键、码位示例）一律换成编造的占位符；修好 `npm test`；
  去掉指向不存在的 `tsconfig.json` 的 `build` / `typecheck` 脚本与无用的 TS devDependencies；
  补齐 LICENSE / .gitignore / 包元数据（repository / keywords / engines 等）。

### 0.6.1

- **对齐 DSH 0.2.0-rc.x，去掉跨版本豁免**：`peerDependencies` 里 `dsh-tools` / `dsh-llm`
  放宽为 `^0.1.0-rc.6 || ^0.2.0-rc.1`（DSH 校验时带 `includePrerelease`，因此覆盖
  0.1.5-rc.x / 0.2.0-rc.x / 0.2.0 / 0.2.1-alpha.x / 0.2.1），不再需要
  `dsh plugin allow-version` 的精确版本豁免。
- **适配器边界改为显式 `continueToAdapter()`**：rc2 起 `llm.adapterStream` 被标为 private
  （运行时仍在），公开入口只剩会重进瀑布的 `llm.stream()`；现在优先直连边界，缺失时退回
  `llm.stream()` 并**只告警一次**。
- **新增 `scrubDurableRequests`（默认 true）**：rc2 的 log-reconstruction 不变量声明带
  `sessionId` 的请求"只读不改写"；设为 `false` 即严格守约（只留进上下文清洗 + 只读告警）。
- `sensitive_replace_status` 增加 `version` / `scrubDurableRequests`，重启后一次工具调用
  即可确认运行时加载的是哪一份构建。

### 0.5.0

- **新增出网前清洗 `dispatchScrub`（默认开）**：在 `llm/stream` 里深拷贝整份请求（历史消息、模型自己写过的
  text/reasoning、`tool-call` 参数、system）替换后直接续到适配器边界。这是唯一能清掉"已经进过日志"的内容的关口；
  v0.4.1 对此只能告警（请求深冻结、原地改写必然失败）。
- **新增 400 自动恢复 `recoverOn400`（默认开）**：捕获 400（`INVALID_REQUEST`）后开启加硬清洗
  （额外剥离 emoji/旗帜/杂项符号码位）并返回 `{kind:'retry'}`；循环重试会重新从日志派生请求，
  于是能发出去、**对话与上下文保持连续**，不需新建会话。窗口内重试次数由 `maxRecoveries` 封顶。
- 新增 `aggressive`（常开加硬清洗）、`aggressiveMs`、`maxRecoveries` 三个配置。
- 新增只读诊断工具 `sensitive_replace_status`。
- `replaceBlocksCopy` / `replaceMessageCopy` 支持 `tool-call` 参数（自动 JSON 转义，不破 JSON）；
  新增导出 `scrubRequest`。
- `detectUnfiltered` 语义收窄为"未开启 `dispatchScrub` 时的只读扫描"。

### 0.4.1

- **修正自动面落点**：由 `llm/stream` 原地改写（在深冻结消息上必然抛错、被 catch 后静默空转）改为
  `agent/pre-step` + `tools/post-execute`，在内容写入会话日志前替换，替换结果持久生效。
- 新增 `detectUnfiltered`（默认开）：出网前只读扫描，命中未替换内容时告警。
- 新增路由追踪（`agent/request`）：进上下文阶段也能套用 Provider ID / 模型专属规则。
- 新增辅助导出：`replaceBlocksCopy` / `replaceMessageCopy` / `countText` / `scanBlocks` / `scanOptions`；
  移除原地改写的 `replaceBlocks` / `replaceMessage` / `sanitizeOptions`（它们在本平台上永远失败）。
- 包改为 **DSH Profile Bundle**（`package.json` 的 `dsh.bundle.patch` + 自带 `cordis.patch.yml`），
  `dsh plugin --profile <p> add` 后自动入层栈，不再需要手动编辑 `cordis.patch.yml` 。
- README 去掉平台专属的安装方式与硬编码路径，改为通用写法（`$DSH_HOME` / `%DSH_HOME%`）。
- 修正 `samples/` 与 README 里**会静默失效的 YAML 示例**（数组形态里嵌 `models:`、以及猜的模型键），并补上「三种写法坑」警示 —— 原示例照抄会漏掉模型级规则。

### 0.4.0

- 三级匹配链（global → Provider ID → 模型）、`{n}` 编号占位符与 `hits` 明细、`re:` 正则条目。
