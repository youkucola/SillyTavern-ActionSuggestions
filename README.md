# SillyTavern · Action Suggestions (极昼)

> SillyTavern 第三方扩展。AI 回复完成后自动生成 6 个「行动选项」并以**极昼**深色面板的形式追加到该消息底部,点击即可作为下一条用户消息发送,不再需要每次手动想"接下来做什么"。

UI 风格参考自 [百家饭] DeepseekV4P 预设中的「[梁元]-选项美化-极昼」正则美化方案。本扩展把它从"嵌入主回复 + 正则替换"重构成了"流式结束后单独发请求 + 持久化绑定到消息",更解耦也更稳定。

---

## ✨ 特性

- **自动触发**:AI 回复(包括流式)**完全结束**后自动调用主连接生成行动选项
- **零额外配置**:复用 SillyTavern 当前主连接(OpenAI / Claude / Gemini / Deepseek / 本地模型 / 任何 chat completion 后端均可),不需要额外 API key
- **持久化**:选项绑定在消息上,翻页 / 切换聊天 / 刷新浏览器 / 重启 ST 后**仍在**
- **一键发送**:点击选项 → 默认作为用户消息直接发送并触发新一轮 AI 回复
- **可选填输入框**:也可以选"填入输入框,等用户编辑后再发"
- **流式兼容**:用 `GENERATION_ENDED` 作为唯一触发信号,不会与流式生成抢占
- **独立 prompt 管线**:用 `generateRaw` 而非 `generateQuietPrompt`,**不被预设的 prompt 污染**
- **预设面板抑制**:可自动隐藏预设(如百家饭)自带的同类正则美化面板,避免重复显示
- **极昼 UI**:深蓝→暖棕渐变 + 橙色 accent + 太阳 / 地平线 SVG 图标,带可折叠 details 容器
- **可调参数**:选项数量(1-10)、上下文消息数(1-20)、自定义系统提示模板

---

## 📦 安装

### 方式一:克隆到第三方扩展目录(推荐)

在 SillyTavern 项目根目录执行:

```bash
cd public/scripts/extensions/third-party
git clone https://github.com/youkucola/SillyTavern-ActionSuggestions.git
```

或者把整个仓库以 zip 下载,解压到上述目录(需要保持文件夹名 `SillyTavern-ActionSuggestions`)。

### 方式二:仅当前用户安装

放到 `data/<user-handle>/extensions/SillyTavern-ActionSuggestions/` 即可。

### 方式三:扩展管理器

在 SillyTavern 顶栏「魔棒(扩展)→ 下载扩展和资产」中选择「Install from URL」,粘贴本仓库 git URL。

安装后**刷新浏览器**或在扩展面板点 reload。在扩展设置最下方应能看到「Action Suggestions · 极昼」面板。

---

## 🚀 使用

1. 顶栏「魔棒 → 扩展」展开「Action Suggestions · 极昼」
2. 确认 ☑ **启用插件** 和 ☑ **自动触发** 都已勾选
3. 与角色正常对话
4. AI 回复完毕 → 该条消息底部自动浮出极昼面板,显示 6 个行动选项
5. 点击选项 → 默认作为用户消息发送,触发新一轮 AI 回复

### 设置项

| 选项 | 默认 | 说明 |
| ---- | ---- | ---- |
| 启用插件 | 开 | 总开关 |
| 自动触发 | 开 | 关掉则只能通过面板「↻ 重新生成」按钮手动触发 |
| 抑制预设旧面板 | 开 | 自动隐藏预设(如百家饭)自带的同类正则美化面板,避免重复 |
| 选项数量 | 6 | 1-10,过多会让 LLM 输出失控 |
| 上下文消息数 | 6 | 从聊天历史抓最近 N 条作为输入,1-20 |
| 点击选项后 | 直接发送 | 可改为「填入输入框,等用户编辑后再发」 |
| 自定义系统提示模板 | 内置 | 模板里 `{{count}}` 会被替换为选项数量 |

---

## 🛠 工作原理

```
用户消息 → AI 回复(流式 / 非流式) → GENERATION_ENDED 事件
                                          ↓
                              本扩展抓取最近 N 条聊天上下文
                                          ↓
                              清洗掉 <thinking> / <Status_block> 等结构标签
                                          ↓
                              用 generateRaw 发送独立请求
                                          ↓
                              系统提示:"你是行动建议助手,只输出 N 行选项..."
                                          ↓
                              解析 LLM 返回:正则 /数字\.\s*(.*?)\s*丨\s*(.*)/g
                                          ↓
                              写入 chat[mesId].extra.action_suggestions + saveChatDebounced
                                          ↓
                              在该消息 .mes_text 之后插入极昼面板 DOM
                                          ↓
                              用户点击选项 → sendMessageAsUser + Generate('normal')
```

为什么不用 `generateQuietPrompt`?因为它复用了主连接的全部 prompt 管线 — 强格式预设(如百家饭)的 system prompt 会劫持 LLM 输出,让选项请求收到一段完整剧情而不是 6 行 JSON-like 选项。`generateRaw` 完全绕过预设,只发我们指定的 systemPrompt + 干净的 chat 上下文。

---

## ⚙️ 输出格式

LLM 必须按以下格式输出,否则面板会显示「极昼长明,静待回响」并允许重生:

```
1. 行为类别丨具体描述。
2. 行为类别丨具体描述。
...
6. 行为类别丨具体描述。
```

- 序号:阿拉伯数字 1 起
- 分隔符:**全角**「丨」(U+4E28),不接受 ASCII 的 `|`
- 类别参考:切换体位 / 羞辱挑逗 / 调情色欲 / 主动接触 / 退场离开 / 静观其变 / 表达感情 / 询问试探 / 推理分析 / 仔细观察 / 发动攻击 / 逃离脱身 / 顺应妥协 / 坚持抵抗 / 交涉谈判 / 施压胁迫 / 欺骗隐瞒 / 坦白揭露 / ……(共 30 余种)

类别只用于 LLM 自我组织和面板上的小标签,**点击发送时只发送「丨」之后的描述**。

---

## 🔗 与百家饭等预设的兼容

百家饭 DeepseekV4P 等预设带有以下正则脚本(在 ST 顶栏「魔棒 → 正则」中可见):

- `[梁元]-选项美化-极昼`
- `[梁元]-选项美化-极昼-TT酒馆`
- `[梁元]-移除无用部分`

这些脚本会把 AI 输出的 `<suggestions>...</suggestions>` 文字替换成另一个极昼面板。本扩展默认会**自动抑制**(隐藏)这些重复面板。如果你想完全关掉它们:

1. ST 顶栏「魔棒 → 正则」
2. 找到上述脚本,各点禁用按钮(变划线)

如此本扩展和预设两边只剩一个面板生效,互不干扰。

---

## 🐛 排错

| 现象 | 原因 / 解决 |
| ---- | ---- |
| 面板显示「极昼长明,静待回响」 | LLM 没按格式输出。点「↻ 重新生成」,或调小选项数量,或检查模板是否被改坏 |
| 一直显示 loading 不消失 | 主连接卡住或返回错误。打开浏览器 DevTools 控制台,看 `[ActionSuggestions]` 开头的 `console.error` |
| 面板出现两次 | 预设里附带的「[梁元]-选项美化-极昼」正则也在工作。确认设置里 ☑ 抑制预设旧面板,或在 ST 正则面板手动禁用 |
| 关闭聊天后再进入面板消失 | 升级到 v1.0.2 及以上。旧版仅在 `CHARACTER_MESSAGE_RENDERED` 恢复,不能覆盖 `redisplayChat` 批量渲染场景 |
| 选项请求被预设劫持(返回 `<maintext>` 等) | 升级到 v1.0.1 及以上。已切换到 `generateRaw`,绕过预设 prompt 管线 |
| 点击选项无反应 | 看输入框能否正常发送,可能主连接断了 |
| max_tokens 被强制设成 1024 | 升级到 v1.0.1 及以上。已不再覆盖 `responseLength`,继承当前预设的最大回复长度 |

---

## 📁 项目结构

```
SillyTavern-ActionSuggestions/
├── manifest.json     # ST 扩展元数据
├── index.js          # 主逻辑(事件监听、请求、解析、面板渲染、点击发送)
├── style.css         # 极昼面板样式(.st-asg-* 命名空间)
├── settings.html     # 设置面板模板
└── README.md
```

代码量约 600 行,无外部依赖,纯 ES module + jQuery(ST 内置)。

---

## 🔧 调试

打开浏览器 DevTools Console,过滤 `[ActionSuggestions]`。关键日志:

```
[ActionSuggestions] loaded, version 1.0.3              ← 扩展加载成功
[ActionSuggestions] raw response: 1. 询问试探丨...     ← LLM 原始返回
[ActionSuggestions] restored N panel(s), suppressed M  ← 切换聊天时恢复 / 抑制
[ActionSuggestions] generateRaw failed: ...            ← 主连接错误
```

修改源码后:刷新浏览器即可生效,**无需**重启 ST 后端。

---

## 🤝 兼容性

- ✅ SillyTavern release 分支(测试于 2026-04 后版本)
- ✅ Chat Completion 后端(OpenAI / Claude / Gemini / Deepseek / Mistral / OpenRouter / 自托管 OpenAI 兼容)
- ✅ Text Completion 后端(KoboldAI / textgenwebui / NovelAI)
- ✅ 流式与非流式生成
- ✅ 单聊 / 群聊
- ✅ swipe / regenerate / continue
- ❌ Impersonate 模式不会触发(刻意设计)
- ❌ 不依赖 SillyTavern-Extras

---

## 📜 许可

AGPL-3.0,与 SillyTavern 一致。

---

## 🙏 致谢

- 极昼面板 UI 原作者:**梁元**(收录于百家饭 DeepseekV4P 预设)
- SillyTavern 团队提供的扩展 API 与 `generateRaw` 接口

如果这个扩展对你有用,欢迎 ⭐ Star。问题与 PR 请通过 Issues 交流。
