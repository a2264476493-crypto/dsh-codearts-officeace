# dsh-codearts-officeace 项目约定（上游 dsh-codearts 的聚合 fork）

## 推送与发布：默认不动

- **只有用户明确说「推 github」「发版」「发布」时，才做完整推送链路**：
  `git push origin main` → 打 `vX.Y.Z` tag → 推 tag → 建 GitHub Release → 由 CI
  （`.github/workflows/release.yml`，npm Trusted Publisher / OIDC）发布到 npm。
- 平时改完代码的正常收尾只到这几步：`pnpm -s build` → `pnpm -s typecheck` →
  `pnpm -s test` → 部署到**测试 profile**（本 fork 用 `officetest`，显式传 profileDir，例如
  `node scripts/deploy.mjs ~/.dsh/profiles/officetest`）。**严禁部署/改 manifest 到
  `~/.dsh/profiles/desktop`**（那是线上环境）。
  **不要自行 `git push`、不要打 tag、不要建 Release、不要 `npm publish`。**
- 本地 `git commit` 可以做（把改动记成一版），但停在本机，等用户发话再推。
- 用户说「发吧」而不带「推 github」时，先问清楚是「只部署到本机」还是「全流程发布」。

## npm 发布的坑

- 本 fork 的包名是 `dsh-codearts-officeace`，需用**自己的 npm 账号**发布，不要发上游 `elegant01/dsh-codearts`
  的包名（本机 `~/.npmrc` 的令牌属于 `yxzpro`，无该权限时 `npm publish` 统一回 404）。
- 发布只能走 Release 触发的 CI：本地能做的只有推 tag 和建 Release 的前置动作。
- npm 收包后有 1 分钟左右的读端延迟，`registry.npmjs.org/.../latest` 才会翻新；
  CI 日志里出现的 “Your package is being processed” 是正常现象，不是失败。

## 构建链路备忘

- `scripts/dsh-css.mjs` 是 tsdown 插件，构建时把 `*.module.css` 编成虚拟模块**并回写
  `*.module.css.d.ts`** —— 新增 CSS 类名必须先 `pnpm -s build` 再跑 typecheck。
- 改动 `src` 里的宿主侧模块（`web-status.ts`、`usage.ts`、`shim.ts` 等）不会被 HMR
  热载，需要重启 DSH 才生效；部署后立刻查 `/api/codearts/status` 看到旧结构是正常的。

## 维护计划与已知待办（新会话先读）

处理非 L0 任务前，先读下面几份，了解现状与既定方案，别重造轮子或偏离已定方向：
- 长期维护总纲（薄 fork、上游同步对照表、跟进 SOP）：`docs/维护计划-长期.md`
- 问题同步与待办：`docs/维护待办-2026-12-30.md`
- 已出的设计稿（可直接照做）：
  - `docs/方案-模型行重叠修复-2026-12-30.md`（码道模型行列尾信息簇与规格文字重叠）
  - `docs/方案-账号页开关并到添加账号行-2026-12-30.md`（账号页「自动签到」开关补码道 + 并入添加账号行）

发布/推送规则仍以本文件开头「推送与发布：默认不动」为准。
