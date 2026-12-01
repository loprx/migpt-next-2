<!-- 依据：docs/release-rules.md §4 §11 -->
## 改了什么

<!-- 一句话说清这个 PR 改了什么。下方标题也要符合 <type>(<scope>): <subject> -->

## 变更类型

- [ ] `release:major` — 破坏性变更（env 改名/删除、HTTP 路径变更、默认行为改变）
- [ ] `release:minor` — 新增能力或新增环境变量（默认值保持向后兼容）
- [ ] `release:patch` — 缺陷修复、默认值微调、内部重构（对外行为不变）
- [ ] `skip-changelog` — 不改运行时行为（仅文档/CI/注释/测试）

> **必须在上方勾选恰好一项，并给 PR 打上对应的标签。**
> 同时打了多个 `release:*` 时，发布流程取最高档（major > minor > patch）。
> 标签是版本号与更新日志的唯一依据，勾选框不会被自动读取。

## 影响面

<!-- 影响哪个包 / 哪个对外接口 / 哪些环境变量；无影响写「无」 -->

## 回滚方式

<!-- 出问题怎么退。例：revert 本 PR，或部署上一个镜像 tag -->

## 验证方式

<!-- 怎么证明它是对的。例：本地 pnpm build && node --test tests/*.test.mjs；/health 返回 200 -->

---

<details>
<summary>提交前自检</summary>

- [ ] `pnpm build` 通过
- [ ] `node --test tests/*.test.mjs` 通过（需先 build，测试 import 的是 `packages/*/dist/`）
- [ ] 没有手工修改 `packages/server/package.json` 的 `version`
- [ ] 改动涉及部署时，`.sealos/template/index.yaml` 的镜像与 env 已与线上对齐

</details>
