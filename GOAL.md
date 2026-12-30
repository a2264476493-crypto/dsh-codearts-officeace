# 项目目标

把「华为云 码道(CodeArts) + 果办(OfficeAce)」做成一个聚合 DSH 插件，主打**纯浏览器 OAuth（PKCE + DPoP）、免装果办桌面端**；以 **fork 上游 + 保留署名 + 换自有包名(`dsh-codearts-officeace`) + 声明非官方衍生** 的方式独立发布（为自己解决"用一个插件同时用码道和果办、且不装桌面部"的问题）。

> 依据：交接文档 `交接-聚合插件与通用小修-2026-12-28.md` §1（会话内从用户提供的交接文档重建；用户若有更正以用户为准）。
> 仓库：当前目录即仓库根目录 `dsh-codearts-fork-main`（外层项目文件夹另存一份本文件副本供会话查阅）。

## 约束

- **禁止修改 live profile `desktop`**（`C:\Users\baiaisi\.dsh\profiles\desktop`）；本地验证只用 `officetest`。
- 未经用户明确"推 github / 发版 / 发布"，**不 push / 不 tag / 不建 Release / 不 npm publish**。
- 向官方上游 `elegant01/dsh-codearts` 提交的通用小修必须**与果办无关、零夹带**。
- 不占用官方包名 `dsh-codearts`；本插件声明的 `codearts` provider 与官方同装会冲突，README 必须写明"勿与官方同装"。
- 上游 MIT：副本保留版权与许可声明；保留作者 commit 历史即署名；README 声明非官方第三方并致谢上游。

