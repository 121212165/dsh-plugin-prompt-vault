# dsh-plugin-prompt-vault

> 🧩 **dsh 插件家族**（22 件）：总目录 **[dsh-plugin-family](https://github.com/121212165/dsh-plugin-family)** ｜ 明星插件：**[ide-hub](https://github.com/121212165/dsh-plugin-ide-hub)** 跨 IDE 统一管理 · **[task-forge](https://github.com/121212165/dsh-plugin-task-forge)** 跨窗口无损交接 · **[quota](https://github.com/121212165/dsh-plugin-quota)** 实时用量仪表


**EN** · Personal prompt library inside the harness: `/pv` imports tagged templates (`## title` + body), lists and shows them, and sends one into the current session as a user message. · 33 `node --test` green, `npm run check` passing · **mount, activation and live `/pv send` verified** in `@deepseek-ai/dsh@0.2.2-rc.1` (isolated profile) · the send path writes a producer-owned source kind, after v0.1.0's `{kind:"plugin"}` wrapper turned out to abort the session.

DeepSeek Harness (dsh) 插件：把个人提示词资产库带进 harness。用 `## 标题 + 正文` 的 markdown 文件批量导入，`/pv` 列表/检索/打标，`/pv send` 把一条提示词直接作为用户消息注入当前会话（官方 cookbook 验证过的 `ctx.agents.followup()` 面）。

适合把 [prompt-vault](https://github.com/121212165/prompt-vault) 这类沉淀库变成随手可用的弹药。

## 用法

```text
/pv                     # 全部列表
/pv 反审                # 按标题/id/标签过滤
/pv show anti-ai        # 看正文
/pv send anti-ai        # 注入当前会话
/pv import ~/prompts.md # 批量导入
/pv tag anti-ai 质量    # 打标
```

存储：`~/.dsh/prompt-vault/library.jsonl`（JSONL，容错解析）。id 自动 slug 化并去重；`show`/`send` 支持唯一前缀匹配，歧义时报错不猜。

## 安装

三步，实测于 `@deepseek-ai/dsh@0.2.2-rc.1`（需 `pnpm` 在 PATH 上）：

```sh
# ① 装进 profile：dsh plugin 把参数原样转发给 pnpm，git 包会自动跑 prepare 构建 lib/
dsh plugin --profile web add github:121212165/dsh-plugin-prompt-vault
```

② 把本仓库根目录 `cordis.patch.yml` 的内容**并进** `$DSH_HOME/profiles/web/cordis.patch.yml`。
该文件默认是 `[]`，所以要么整份替换，要么把 insert 条目并进同一个数组；**不要直接追加**——
追加会形成两个 YAML 文档，启动即报
`failed to parse overlay ... end of the stream or a document separator is expected`（本机实测踩过）。

③ 重启 dsh。配置层与 client 半都要重启才生效（客户端按 boot 时算出的内容 rev 下发，硬刷新浏览器没用）。

自检挂载：`dsh --profile web --dump-config | grep dsh-plugin-prompt-vault`，应看到该条目。
## 验证状态

- 33 条 `node --test` 全绿（9 条库纯函数 + 18 条装配层 + 6 条回归），`npm run check`（typecheck + test + build）通过。
- **装配层（plugin.ts）测试**：`test/harness.ts` 用脚本化 mock ctx（commands/agents 捕获 + 假会话 followup 录制）驱动真实 `apply()`，handler 路径落在临时目录，不触碰真实 `~/.dsh`。
- **挂载、激活与 `/pv send` 实跑已验证**（`@deepseek-ai/dsh@0.2.2-rc.1` 隔离 profile，2026-12-22）：`/pv list` 命令路径正常；双会话 smoke 中 `/pv send 代码审查` 返回成功，消息**只**注入发起命令的会话（目标用户消息 `source.kind = plugin:prompt-vault`，`form = notice`，`summary = 代码审查`），未污染另一会话；`usedCount` 从 0 写入 1，模型回合 `completed`。
- **健壮性修复**：`expandHome` 只展开 `~`、`~/...`、`~\...`，不再把 `~foo` 拼进家目录；`slugify` 截断不会留下孤立 UTF-16 高代理；坏 `tags` 行跳过并计数（原样保留，保存不抹掉）；`libraryPath` 为目录/被文件占用时激活不再崩，命令与工具返回明确中文错误，`/pv import` 非 ENOENT 读取错误也有提示；`/pv send` 在注入成功后若使用次数写入失败只附注记，不把已发送的命令报成失败；同标题不同正文的变体（`-2`）再次保存时与已有变体去重并合并标签，不再继续生成 `-3`、`-4`。
- **历史记录**：v0.1.0 的 `send` 用 `source: {kind:'plugin', plugin:<name>}` 造消息，被 session format v4 拒绝并在落盘时打断会话；现已改用生产者自有 kind `plugin:prompt-vault`。v4 校验（`assertV4MessageSources`）针对所有持久化消息槽，与注入入口无关。
