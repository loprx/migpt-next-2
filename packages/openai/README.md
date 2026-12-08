# @mi-gpt/openai

MiGPT 底层 OpenAI 接口

```typescript
import { OpenAI } from "@mi-gpt/openai";

async function main() {
  const requestId = "1234";

  // 取消请求 
  // OpenAI.cancel(requestId);

  const answer = await OpenAI.chat({
    requestId,
    createParams: {
      stream: false,
      messages: [{ role: "user", content: "你好" }],
    },
  });

  console.log(answer);
}

main();
```

## 工具注册表

内置工具的**成员**和**规则优先级**都写在同一份清单里：
`src/tools/registry.yaml`。

```yaml
tools:
  - web_search
```

**列表位置就是优先级。** 多个工具的规则同时命中一句话时，用排在前面的那个。
所以越具体的工具越要往上放——将来加路线规划（「怎么走」「多远」），
它的关键词要排在 `web_search` 前面，否则会被通用搜索吃掉。

### 加一个工具

1. 在 `src/tools/` 下写实现（一个 `AgentTool`，带 `name`、`describe`、`run`），
   需要开关的话实现 `enabled: (ctx) => boolean`。
2. 在 `src/tools/registry.ts` 的 `kToolImplementations` 里登记这个实现。
3. 在 `registry.yaml` 的 `tools` 里按想要的优先级写它的 `name`。

### 移除、排序、整体关闭

- **移除**：从 `registry.yaml` 删掉那一行，重新构建。实现留着不影响任何行为——
  规则匹配、模型看到的工具列表、按名执行都不再包含它。
- **排序**：改 `registry.yaml` 里的位置，重新构建。
- **禁用**（不改清单、只按配置关）：实现里读配置（比如 `web_search` 读
  `webSearch.enabled`），关掉后规则、模型工具列表、按名执行三处同时失效。
- **整体关闭**：`tools: []`。普通问答照常工作。

`name` 也是**实现绑定键**：它必须和实现的 `describe()` 返回的
`function.name` 完全一致，否则模型看到的是 A、我们按 B 查找，永远对不上。

### 会拒绝的清单

清单在**构建产物加载时**校验，也会在发布前检查里跑一遍
（`tests/tool-registry-yaml.test.mjs`）。以下情况直接报错，并指出
`registry.yaml` 里第几项：

- YAML 语法错误（带行列位置）
- 结构不对（顶层不是对象、`tools` 不是数组）
- 空名称、非字符串条目
- 重名
- 登记了没有实现的工具名（会列出已实现的）
- 两个实现同名
- 登记名与实现的公开函数名不一致

校验失败时报错信息形如：

```
tools 第 2 项 登记了未实现的工具「search_places」：
packages/openai/src/tools/registry.yaml。已实现的有：web_search
```

### 为什么是 YAML 而不是代码

清单由 tsup 的 `loader: { '.yaml': 'text' }` 内联进产物，运行时不再读磁盘，
所以它跟着镜像一起走（和 `intent.yaml` 一样）。**改了清单要重新构建镜像。**

意图规则（什么时候该搜）仍然在 `intent.yaml` 里；运行时改词表不走文件，走设置库
（控制台「设置 → 联网与外部服务」）。注册表管的是「有哪些工具、谁先命中」，两者分工不同。
