# 上架 DSH 插件市场

DSH 市场（dshmarket）的插件列表来自精选仓库 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)，**市场本身不接受投稿**。
上架 = 该仓库里多一个 YAML 文件 `data/plugins/<owner>__<repo>.yml`，合并后站点与市场一天内自动收录。

## 1. 前置条件

| 条件 | 本插件现状 |
| --- | --- |
| 公开的 GitHub 仓库（`https://github.com/owner/repo`） | ⬜ 待建（见第 3 步） |
| `package.json` 声明 `dsh.bundle`（可被 `dsh plugin add` 安装） | ✅ `{"bundle":{"patch":"./cordis.patch.yml"}}` |
| 描述准确、分类贴切 | ✅ 建议 `category: tools` |
| 图标为 GitHub 图床上的位图（png/jpg/webp） | ✅ `icon.png`（512×512） |

**不需要发 npm**：市场会从 GitHub 仓库源码安装（仓库里已有 `dsh.bundle` 即可）。

## 2. 生成收录条目

```bash
node scripts/make-market-entry.mjs <你的GitHub用户名> dsh-proc-invoice tools
```

产物：

- `market/<owner>__dsh-proc-invoice.yml` —— 投稿文件本体
- `package.json` 补上 `repository` / `homepage` / `bugs`，并去掉 `private`

> 文件名必须与 url 推出的 slug 一致，CI 会校验；url 必须是 `https://github.com/owner/repo` 形状；`description.en` 必填单行。
> 描述里若出现 `": "`（冒号+空格）必须给 YAML 值加引号。

## 3. 推到 GitHub

本目录**已经初始化成 git 仓库并提交过一次**（21 个文件，分支 `main`，作者是占位身份）。你要做的只有三步：

1. 在 GitHub 新建一个**公开**空仓库，名字建议 `dsh-proc-invoice`，**不要**勾选 README / .gitignore / license（否则 push 会冲突）。
2. 把仓库地址填进 remote，并把提交作者改回你自己：

```bash
cd "D:/DSH 工作区文档/DSH工作区1/plugins/dsh-proc-invoice"
git commit --amend --reset-author --no-edit      # 用你本机的 git 身份重写作者
git remote add origin https://github.com/<owner>/dsh-proc-invoice.git
git push -u origin main
```

3. push 时弹出的登录窗用你的 GitHub 账号（浏览器授权或 PAT 均可）。

> 换台机器从零开始的等价命令：`git init -b main && git add -A && git commit -m "feat: dsh-proc-invoice 0.1.0"`。

仓库根目录就是这个包本身（`package.json` 在根），不要套一层目录。

## 4. 提 PR

1. Fork [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
2. 把 `market/<owner>__dsh-proc-invoice.yml` 放到 `data/plugins/`
3. 提交 PR，标题如 `Add dsh-proc-invoice`
4. 本地自查（可选，跑的就是 CI 那套校验）：

```bash
npm ci && node scripts/generate-readme.mjs
```

合并后 `https://awesome-dsh-plugin.com/plugins.json` 与市场列表会在一天内出现本插件。

## 5. 收录之后

- 市场卡片图标取自条目的 `icon`（GitHub raw 地址），没有则回退作者头像。
- 版本更新走 GitHub Releases / 提交；市场按仓库最新提交与 tag 提示更新。
- 也可让用户手动安装：`dsh plugin --profile <profile> add github:<owner>/dsh-proc-invoice`。
