/* eslint-disable no-undef */
/**
 * Action Suggestions (极昼)
 * SillyTavern 第三方插件
 *
 * 在 AI 正文回复完成后,自动调用主连接生成 6 个行动选项,
 * 以「极昼」深色面板形式追加到该消息底部。点击选项可以直接
 * 作为用户消息发送,也可以选择填入输入框等待编辑。
 */

import {
    chat,
    eventSource,
    event_types,
    generateRaw,
    saveChatDebounced,
    sendMessageAsUser,
    Generate,
    saveSettingsDebounced,
    substituteParams,
    isGenerating,
    name1,
    name2,
} from '../../../../script.js';

import {
    extension_settings,
    getContext,
} from '../../../extensions.js';

// =============================================================================
// 常量与默认值
// =============================================================================

const EXT_NAME = 'SillyTavern-ActionSuggestions';
const EXT_FOLDER = `scripts/extensions/third-party/${EXT_NAME}`;
const STORAGE_KEY = 'action_suggestions';   // 写入到 message.extra 的字段名
const MODULE_NAME = 'st_action_suggestions';

const DEFAULT_TEMPLATE =
`你是「行动建议助手」。下方是用户与角色之间的最近剧情对话。请根据剧情上下文,从 {{perspective_name}} 的视角和行动出发,生成 {{count}} 个用户(玩家)接下来可以采取的行动选项。

## 格式硬性要求(违反即视为失败)
- 严格输出 {{count}} 行,每行格式必须是:"序号. 行为类别丨具体描述。"
- 序号用阿拉伯数字,从 1 开始
- 类别和描述之间必须使用全角竖线「丨」(U+4E28),不要用 ASCII 的 |
- 禁止输出其他任何文字、解释、前言、思考过程、XML 标签、HTML 标签或 markdown 加粗符号(**)
- {{count}} 条要覆盖不同方向,避免同质化(不要全是说话或全是动作)
- 描述用第一人称或祈使语气,贴合上文场景

## 行为类别参考(从中挑选合适的 {{count}} 类,不必全用)
切换体位、羞辱挑逗、调情色欲、主动接触、退场离开、静观其变、建立关系、施予善意、挑衅冒犯、示弱求助、表达感情、动用资源、运用才能、暗中布局、调查搜索、询问试探、推理分析、仔细观察、发动攻击、保护防守、逃离脱身、跟随监视、顺应妥协、坚持抵抗、背叛转向、放弃中止、交涉谈判、施压胁迫、欺骗隐瞒、坦白揭露。

## 输出示例
1. 询问试探丨问她刚才那句话到底是什么意思。
2. 主动接触丨走过去把手搭在她的肩膀上。
3. 静观其变丨什么都不做,看她下一步怎么动。
4. 表达感情丨直接告诉她你也很在意她。
5. 退场离开丨转身就走,不留下半句解释。
6. 调情色欲丨用指尖挑起她的下巴,凑近耳边低语。

现在,直接开始输出 {{count}} 行,不要前言,不要标签:`;

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    auto: true,
    count: 6,
    perspective_name: '',
    perspective_names: {},
    click_action: 'send',     // 'send' | 'input'
    template: DEFAULT_TEMPLATE,
    context_messages: 6,      // 从聊天历史里抓多少条作为上下文
    suppress_legacy_panels: true,  // 自动清理同消息内由旧正则/预设产生的极昼面板
});

// =============================================================================
// 设置读写
// =============================================================================

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    // 兼容旧版本: 补齐缺失字段
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (!Object.hasOwn(extension_settings[MODULE_NAME], k)) {
            extension_settings[MODULE_NAME][k] = structuredClone(DEFAULT_SETTINGS[k]);
        }
    }
    ensurePerspectiveNames(extension_settings[MODULE_NAME]);
    return extension_settings[MODULE_NAME];
}

function ensurePerspectiveNames(settings) {
    if (!settings || Object.prototype.toString.call(settings.perspective_names) !== '[object Object]') {
        settings.perspective_names = {};
    }
    return settings.perspective_names;
}

function getCurrentPerspectiveKey() {
    let ctx;
    try {
        ctx = getContext?.();
    } catch (_) {
        return null;
    }
    if (!ctx) return null;

    const { characterId, characters, groupId } = ctx;
    const character = Array.isArray(characters) && characterId !== undefined && characterId !== null
        ? characters[characterId]
        : null;

    if (groupId) return `group:${groupId}`;
    if (character?.avatar) return `char:${character.avatar}`;
    if (character?.name) return `char-name:${character.name}`;
    if (characterId !== undefined && characterId !== null) return `char-id:${characterId}`;
    return null;
}

function getCurrentPerspectiveName(settings) {
    const names = ensurePerspectiveNames(settings);
    const key = getCurrentPerspectiveKey();
    if (key && Object.hasOwn(names, key)) {
        return String(names[key] ?? '');
    }
    return String(settings?.perspective_name ?? '');
}

function setCurrentPerspectiveName(value, settings) {
    const names = ensurePerspectiveNames(settings);
    const key = getCurrentPerspectiveKey();
    if (key) {
        names[key] = String(value ?? '');
    } else {
        settings.perspective_name = String(value ?? '');
    }
}

function refreshPerspectiveNameInput() {
    const $input = $('#st_asg_perspective_name');
    if (!$input.length) return;
    $input.val(getCurrentPerspectiveName(getSettings()));
}

// =============================================================================
// LLM 调用与解析
// =============================================================================

/**
 * 解析 LLM 输出。匹配 "数字. 类别 丨 描述" 形式,兼容 markdown 加粗。
 * 与参考方案中「极昼面板」的正则一致。
 *
 * @param {string} raw     LLM 原文
 * @param {number} maxN    最多取多少条
 * @returns {Array<{idx:number, category:string, desc:string, full:string}>}
 */
function parseSuggestions(raw, maxN) {
    if (!raw || typeof raw !== 'string') return [];
    const re = /(?:^|\n)\s*(?:\*+)?\s*(\d+)[\.\:：]\s*(.*?)\s*丨\s*(.*?)(?:\*+)?\s*(?=\n|$)/g;
    const out = [];
    let m;
    while ((m = re.exec(raw)) !== null) {
        const idx = parseInt(m[1], 10);
        // 去掉 markdown 加粗符号、首尾空白
        const category = (m[2] || '').replace(/^\*+|\*+$/g, '').trim();
        const desc = (m[3] || '').replace(/^\*+|\*+$/g, '').trim();
        if (!category && !desc) continue;
        out.push({
            idx,
            category,
            desc,
            full: `${category}丨${desc}`,
        });
        if (out.length >= maxN) break;
    }
    return out;
}

/**
 * 抓取最近 N 条聊天消息,转换为 chat-completion 风格的消息数组。
 * 不包括正在生成中或被隐藏的消息。
 *
 * @param {number} n  要抓的消息数量(从最新一条往前)
 * @returns {Array<{role: string, content: string}>}
 */
function buildContextMessages(n) {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const out = [];
    let collected = 0;
    for (let i = chat.length - 1; i >= 0 && collected < n; i--) {
        const msg = chat[i];
        if (!msg) continue;
        if (msg.is_system) continue;             // 系统提示 / 通知不发
        if (msg.extra?.type === 'narrator') continue;
        const text = (msg.mes ?? '').trim();
        if (!text) continue;
        const role = msg.is_user ? 'user' : 'assistant';
        const name = msg.name || (msg.is_user ? name1 : name2);
        out.unshift({ role, content: text, name });
        collected++;
    }
    return out;
}

/**
 * 移除消息文本中可能干扰格式的块(html、xml-like、思维链标签),
 * 只保留可读的剧情叙述。LLM 看到太多结构化标签会以为我们要它输出同样的结构。
 *
 * @param {string} text
 * @returns {string}
 */
function sanitizeMessageContent(text) {
    if (!text) return '';
    return String(text)
        // 移除 thinking / status / suggestions / disclaimer / SuggestedActions 等块
        .replace(/<(thinking|reasoning|status_block|Status_block|suggestions|SuggestedActions|disclaimer|update|updatevariable)>[\s\S]*?<\/\1>/gi, '')
        // 解开 maintext / content 包裹但保留内容
        .replace(/<\/?(maintext|content|MainText|Content)>/g, '')
        // 移除百家饭风格的 ① ~ ⑥ 选项块
        .replace(/<[①②③④⑤⑥]>[\s\S]*?<\/[①②③④⑤⑥]>/g, '')
        // 移除 Deepseek 思考链分隔符
        .replace(/<｜begin▁of▁thinking｜>[\s\S]*?<｜end▁of▁thinking｜>/g, '')
        .trim();
}

/**
 * 调用主连接生成行动选项。
 *
 * 用 generateRaw 而不是 generateQuietPrompt:后者会复用预设的所有 system prompt,
 * 当用户使用百家饭等强格式预设时会被预设劫持输出格式,导致选项无法生成。
 * generateRaw 只发我们自定义的 systemPrompt + 干净的上下文消息,绕过预设管线。
 *
 * @param {object} settings  当前设置
 * @returns {Promise<Array>} 解析后的选项数组,失败返回空数组
 */
async function requestSuggestions(settings) {
    const perspectiveName = getCurrentPerspectiveName(settings).trim() || '可乐';
    const tmpl = (settings.template || DEFAULT_TEMPLATE)
        .replaceAll('{{count}}', String(settings.count))
        .replaceAll('{{perspective_name}}', perspectiveName);

    // 抓取最近的聊天上下文,清洗后塞进 prompt
    const ctxMessages = buildContextMessages(settings.context_messages || 6)
        .map((m) => ({
            role: m.role,
            content: sanitizeMessageContent(substituteParams(m.content)),
            name: m.name,
        }))
        .filter((m) => m.content.length > 0);

    // 最后追加一条 user 消息作为指令本体
    const promptMessages = [
        ...ctxMessages,
        { role: 'user', content: tmpl },
    ];

    let raw = '';
    try {
        // 不传 responseLength,让 SillyTavern 使用当前预设的最大回复长度
        // (chat completion 走 oai_settings.openai_max_tokens,text completion 走 amount_gen)
        raw = await generateRaw({
            prompt: promptMessages,
            systemPrompt: '你是一个专门生成"行动建议清单"的助手。你的唯一职责就是按用户给定格式输出 N 行选项,绝不输出任何其他内容。任何前言、思考过程、剧情续写都属于格式失败。',
            instructOverride: false,
            quietToLoud: false,
            trimNames: true,
        });
    } catch (err) {
        console.error('[ActionSuggestions] generateRaw failed:', err);
        return [];
    }

    // 调试:打印 LLM 原始返回
    console.debug('[ActionSuggestions] raw response:', raw);

    return parseSuggestions(raw, settings.count);
}

// =============================================================================
// DOM 渲染
// =============================================================================

const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

function buildPanelHtml(items, opts = {}) {
    const { loading = false, empty = false } = opts;

    let body = '';
    if (loading) {
        body = `<div class="st-asg-loading">极昼追问中</div>`;
    } else if (empty || items.length === 0) {
        body = `<div class="st-asg-empty">... 极昼长明,静待回响 ...</div>`;
    } else {
        body = `<div class="st-asg-list">${
            items.map((it, i) => {
                const n = i + 1;
                const roman = ROMAN[n] || String(n);
                // 安全:把文本放进 data-attr,渲染时再读
                const fullEsc = escapeHtml(it.full);
                return `
                    <div class="st-asg-btn" data-asg-text="${fullEsc}" tabindex="0" role="button">
                        <span class="st-asg-idx">${roman}.</span>
                        <span class="st-asg-text">${fullEsc}</span>
                    </div>
                `;
            }).join('')
        }</div>`;
    }

    return `
        <div class="st-asg-wrapper" data-asg-version="1">
            <details class="st-asg-collapsible" open>
                <summary class="st-asg-header">
                    <span class="st-asg-logo" aria-hidden="true">
                        <svg class="st-asg-svg" viewBox="0 0 40 40">
                            <circle class="st-asg-static-sun" cx="20" cy="22" r="9" />
                            <path class="st-asg-static-horizon" d="M 0 26 Q 20 28 40 26 L 40 40 L 0 40 Z" />
                        </svg>
                    </span>
                    <div class="st-asg-title">行动·极昼</div>
                    <span class="st-asg-toggle" aria-hidden="true">
                        <svg class="st-asg-svg" viewBox="0 0 40 40">
                            <circle class="st-asg-sun-anim" cx="20" cy="24" r="9" />
                            <path class="st-asg-horizon-anim" d="M -5 28 Q 20 31 45 28 L 45 45 L -5 45 Z" />
                        </svg>
                    </span>
                </summary>
                <div class="st-asg-content">
                    ${body}
                    <div class="st-asg-toolbar">
                        <span class="st-asg-toolbar-btn st-asg-regenerate" data-action="regenerate">↻ 重新生成</span>
                        <span class="st-asg-toolbar-btn st-asg-clear" data-action="clear">✕ 移除面板</span>
                    </div>
                </div>
            </details>
        </div>
    `;
}

function escapeHtml(s) {
    return String(s ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll('\'', '&#39;');
}

/**
 * 清掉同消息内由"预设自带的极昼正则脚本"或"残留 <suggestions> 文本"产生的面板。
 *
 * 触发场景:
 *   - 百家饭等预设里带有 [梁元]-选项美化-极昼 系列正则,会把 <suggestions>...</suggestions>
 *     文字替换成一段 .polar-cot-wrapper 面板;即使用户在预设里禁用了"行动选项 prompt",
 *     这段正则脚本本身仍在,导致旧消息里残留的 <suggestions> 文字依然被替换成面板。
 *   - 这样就出现了"两个面板"。
 *   - 也可能 AI 仍按习惯输出了 <suggestions>...</suggestions>,经正则美化后形成多余面板。
 *
 * 这里只清同一条 .mes 内、不属于本插件的极昼面板,不影响其他扩展。
 */
function suppressLegacySuggestionPanels($mes) {
    if (!$mes || !$mes.length) return;
    // 1) 预设自带的极昼面板:.polar-cot-wrapper(参考预设里 [梁元]-选项美化-极昼 的输出)
    $mes.find('.polar-cot-wrapper').remove();
    // 2) 一些变体也用 details.polar-collapsible 作根
    $mes.find('details.polar-collapsible').not('.st-asg-collapsible').remove();
    // 3) 如果只是渲染前的 ```html ... ``` 代码块,Markdown 已经渲染成 <pre><code>,不影响,跳过
}

/**
 * 把面板挂到指定消息 DOM 后。
 *
 * @param {number} mesId
 * @param {string} html
 */
function attachPanelToMessage(mesId, html) {
    const $mes = $(`.mes[mesid="${mesId}"]`);
    if (!$mes.length) return null;

    // 先清掉本插件之前挂的面板
    $mes.find('.st-asg-wrapper').remove();

    // 再清掉预设/正则生成的极昼面板,避免叠加
    if (getSettings().suppress_legacy_panels) {
        suppressLegacySuggestionPanels($mes);
    }

    const $block = $mes.find('.mes_block').first();
    const $target = $block.length ? $block : $mes;
    const $tail = $target.find('.mes_text').last();

    let $panel;
    if ($tail.length) {
        $panel = $(html).insertAfter($tail);
    } else {
        $panel = $(html).appendTo($target);
    }

    bindPanelEvents($panel, mesId);
    return $panel;
}

function bindPanelEvents($panel, mesId) {
    $panel.on('click', '.st-asg-btn', async function (e) {
        e.preventDefault();
        const text = $(this).attr('data-asg-text') || '';
        if (!text) return;
        await onSuggestionClick(text, mesId, $(this));
    });

    $panel.on('click', '.st-asg-toolbar-btn', async function (e) {
        e.preventDefault();
        const action = $(this).attr('data-action');
        if (action === 'regenerate') {
            await regenerateForMessage(mesId, $(this));
        } else if (action === 'clear') {
            clearSuggestionsForMessage(mesId);
        }
    });
}

// =============================================================================
// 用户交互
// =============================================================================

async function onSuggestionClick(text, mesId, $btn) {
    const settings = getSettings();
    const cleanText = text.replace(/<[^>]*>/g, '');

    // 截掉 "类别丨" 前缀,只发送描述部分
    const sepIdx = cleanText.indexOf('丨');
    const finalText = sepIdx >= 0 ? cleanText.substring(sepIdx + 1).trim() : cleanText;

    if (settings.click_action === 'input') {
        const $ta = $('#send_textarea');
        if ($ta.length) {
            $ta.val(finalText).trigger('input').trigger('change');
            $ta.focus();
            try { $ta[0].setSelectionRange(finalText.length, finalText.length); } catch (_) {}
        } else {
            console.warn('[ActionSuggestions] #send_textarea not found, falling back to send.');
            await sendDirectly(finalText);
        }
        return;
    }

    // send 模式: 直接发送
    if ($btn) {
        $btn.closest('.st-asg-list').find('.st-asg-btn').addClass('st-asg-disabled');
    }
    await sendDirectly(finalText);
}

async function sendDirectly(text) {
    try {
        await sendMessageAsUser(text);
        await Generate('normal');
    } catch (err) {
        console.error('[ActionSuggestions] sendDirectly failed:', err);
        try { toastr?.error?.('发送失败:' + (err?.message || err)); } catch (_) {}
    }
}

// =============================================================================
// 数据存储 (绑定到 message.extra)
// =============================================================================

function getMessage(mesId) {
    return chat?.[mesId];
}

function readSuggestions(mesId) {
    const msg = getMessage(mesId);
    if (!msg || !msg.extra) return null;
    return msg.extra[STORAGE_KEY] || null;
}

function writeSuggestions(mesId, payload) {
    const msg = getMessage(mesId);
    if (!msg) return;
    msg.extra = msg.extra || {};
    msg.extra[STORAGE_KEY] = payload;
    saveChatDebounced();
}

function deleteSuggestions(mesId) {
    const msg = getMessage(mesId);
    if (!msg || !msg.extra) return;
    delete msg.extra[STORAGE_KEY];
    saveChatDebounced();
}

function clearSuggestionsForMessage(mesId) {
    deleteSuggestions(mesId);
    const $mes = $(`.mes[mesid="${mesId}"]`);
    $mes.find('.st-asg-wrapper').remove();
}

// =============================================================================
// 触发生成
// =============================================================================

let isFetching = false;          // 我们自己的 generateRaw 正在执行中
let pendingGenForMesId = null;   // 等待 GENERATION_ENDED 后触发的目标 mesId
let lastChatId = null;

function getCurrentChatId() {
    try {
        return getContext()?.chatId ?? null;
    } catch (_) { return null; }
}

async function generateForMessage(mesId, { force = false } = {}) {
    if (isFetching) return false;
    const settings = getSettings();
    if (!settings.enabled) return false;

    const msg = getMessage(mesId);
    if (!msg) return false;
    if (msg.is_user || msg.is_system) return false;

    // 已存在且非强制 → 跳过
    if (!force && readSuggestions(mesId)?.items?.length) {
        return false;
    }

    // 等到 ST 不再处于生成态(防御性检查,正常流程下走到这里时应已结束)
    if (isGenerating?.()) {
        // 排队等下一次 GENERATION_ENDED
        pendingGenForMesId = mesId;
        return false;
    }

    // 显示 loading
    attachPanelToMessage(mesId, buildPanelHtml([], { loading: true }));

    isFetching = true;
    const startChatId = getCurrentChatId();

    let items = [];
    try {
        items = await requestSuggestions(settings);
    } catch (err) {
        console.error('[ActionSuggestions] generate error:', err);
    } finally {
        isFetching = false;
    }

    // 期间用户切换了聊天 → 丢弃结果
    if (getCurrentChatId() !== startChatId) {
        return false;
    }

    // 期间用户删除了消息 → 丢弃
    if (!getMessage(mesId)) {
        return false;
    }

    if (items.length === 0) {
        attachPanelToMessage(mesId, buildPanelHtml([], { empty: true }));
        return false;
    }

    writeSuggestions(mesId, {
        items: items.map(({ category, desc, full }) => ({ category, desc, full })),
        version: 1,
        ts: Date.now(),
    });
    attachPanelToMessage(mesId, buildPanelHtml(items));
    return true;
}

async function regenerateForMessage(mesId, $btn) {
    if (isFetching) return;
    if ($btn) $btn.addClass('st-asg-busy');
    deleteSuggestions(mesId);
    await generateForMessage(mesId, { force: true });
    if ($btn) $btn.removeClass('st-asg-busy');
}

function findLastAiMessageIndex() {
    if (!Array.isArray(chat) || chat.length === 0) return null;
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        return i;
    }
    return null;
}

async function generateForLastAiMessage($btn) {
    if (isFetching) {
        try { toastr?.info?.('行动面板正在生成中'); } catch (_) {}
        return;
    }

    const lastAiIndex = findLastAiMessageIndex();
    if (lastAiIndex === null) {
        try { toastr?.warning?.('当前聊天中没有可生成行动面板的 AI 消息'); } catch (_) {}
        return;
    }

    if ($btn) {
        $btn.prop('disabled', true).addClass('st-asg-busy');
    }

    try {
        deleteSuggestions(lastAiIndex);
        const generated = await generateForMessage(lastAiIndex, { force: true });
        if (!generated) {
            try { toastr?.warning?.('未生成可用的行动面板，请稍后重试'); } catch (_) {}
        }
    } catch (err) {
        console.error('[ActionSuggestions] generateForLastAiMessage failed:', err);
        try { toastr?.error?.('行动面板生成失败:' + (err?.message || err)); } catch (_) {}
    } finally {
        if ($btn) {
            $btn.prop('disabled', false).removeClass('st-asg-busy');
        }
    }
}

// =============================================================================
// 事件钩子
// =============================================================================

function isLastMessage(mesId) {
    return Number(mesId) === chat.length - 1;
}

/**
 * CHARACTER_MESSAGE_RENDERED:
 *   - 流式生成结束时由 finalizeStreamedMessage 发出(已读完最后一个 token)
 *   - 非流式时由 saveReply 在落盘后发出
 *   - 切换 chat / 翻页时也会被批量发出
 * 我们仅用它来「恢复已持久化的面板」,不在这里发起新请求。
 * 新请求统一由 GENERATION_ENDED 触发,以确保 ST 内部状态完全释放。
 */
function onCharacterMessageRendered(mesId) {
    const id = Number(mesId);
    const settings = getSettings();
    if (!settings.enabled) return;

    const msg = getMessage(id);
    if (!msg || msg.is_user || msg.is_system) return;

    const $mes = $(`.mes[mesid="${id}"]`);

    // 清掉预设/正则产生的旧极昼面板
    if ($mes.length && settings.suppress_legacy_panels) {
        suppressLegacySuggestionPanels($mes);
    }

    // 已有数据 → 直接渲染面板
    const stored = readSuggestions(id);
    if (stored?.items?.length) {
        attachPanelToMessage(id, buildPanelHtml(stored.items));
    }
}

/**
 * GENERATION_ENDED:
 *   - 任何生成(流式 / 非流式 / impersonate / continue / regenerate / swipe)
 *     完成或被停止后,由 hideStopButton() 发出
 *   - 我们自己的 generateRaw 也会触发,但 isFetching 标志位会阻止递归
 *   - 群聊场景同样适用
 *
 * 在这里检查最后一条 AI 消息,触发选项生成。
 */
async function onGenerationEnded() {
    const settings = getSettings();
    if (!settings.enabled || !settings.auto) return;

    // 我们自己的 generateRaw 触发的 GENERATION_ENDED → 跳过
    if (isFetching) return;

    // 等一拍,让 ST 完成 message persist / DOM finalize / saveChat
    await new Promise((resolve) => setTimeout(resolve, 100));

    if (!Array.isArray(chat) || chat.length === 0) return;
    const lastIdx = chat.length - 1;
    const lastMsg = chat[lastIdx];
    if (!lastMsg) return;

    // 仅对 AI 消息触发
    if (lastMsg.is_user || lastMsg.is_system) return;

    // 如果还在生成(罕见竞态),挂起等下一次 GENERATION_ENDED
    if (isGenerating?.()) {
        pendingGenForMesId = lastIdx;
        return;
    }

    // 已经有选项数据 → 不重生(swipe/regenerate 时由专门事件清理)
    if (readSuggestions(lastIdx)?.items?.length) {
        return;
    }

    pendingGenForMesId = null;
    generateForMessage(lastIdx);
}

function onUserMessageRendered(mesId) {
    // 用户消息渲染:不做事。新一轮生成会触发 GENERATION_ENDED。
}

function onChatChanged() {
    lastChatId = getCurrentChatId();
    pendingGenForMesId = null;
    refreshPerspectiveNameInput();
    // 切换 chat 后,ST 会通过 redisplayChat 批量渲染消息,但**不会**为每条消息
    // 发 CHARACTER_MESSAGE_RENDERED。改用 CHAT_LOADED / MORE_MESSAGES_LOADED 来恢复面板。
}

/**
 * 扫描当前 chat 中所有带 extra.action_suggestions 的消息,把面板补回 DOM。
 * 顺便对所有 AI 消息清理一次"预设产生的旧极昼面板"(suppress_legacy_panels 开启时)。
 *
 * 用于:
 *   - CHAT_LOADED:打开旧聊天 / 切换聊天后
 *   - MORE_MESSAGES_LOADED:滚动加载更多旧消息时
 *   - APP_READY:刷新页面后第一次加载
 */
function restoreAllPanels() {
    if (!Array.isArray(chat) || chat.length === 0) return;
    const settings = getSettings();
    if (!settings.enabled) return;

    let restored = 0;
    let suppressed = 0;
    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;

        const $mes = $(`.mes[mesid="${i}"]`);
        if (!$mes.length) continue;            // DOM 还没渲染

        // 清掉预设/正则产生的旧极昼面板(无论本消息是否有我们的数据)
        if (settings.suppress_legacy_panels) {
            const before = $mes.find('.polar-cot-wrapper, details.polar-collapsible:not(.st-asg-collapsible)').length;
            if (before > 0) {
                suppressLegacySuggestionPanels($mes);
                suppressed += before;
            }
        }

        const stored = msg.extra?.[STORAGE_KEY];
        if (!stored?.items?.length) continue;
        if ($mes.find('.st-asg-wrapper').length) continue;  // 已恢复过

        attachPanelToMessage(i, buildPanelHtml(stored.items));
        restored++;
    }
    if (restored > 0 || suppressed > 0) {
        console.debug(`[ActionSuggestions] restored ${restored} panel(s), suppressed ${suppressed} legacy panel(s)`);
    }
}

function onChatLoaded() {
    // ST 内部 await getChatResult() 后 emit,DOM 此时基本已就绪。
    // 仍延迟一拍,确保 redisplayChat 的 newMessageElements 已 append 到 chatElement。
    setTimeout(() => {
        restoreAllPanels();
        refreshPerspectiveNameInput();
    }, 80);
}

function onMoreMessagesLoaded() {
    setTimeout(restoreAllPanels, 80);
}

function onMessageSwiped(mesId) {
    // swipe 切换:旧选项绑定的是上一个 swipe,清掉
    const id = Number(mesId);
    deleteSuggestions(id);
    const $mes = $(`.mes[mesid="${id}"]`);
    $mes.find('.st-asg-wrapper').remove();
    // 不在此处触发新生成 — 等 GENERATION_ENDED(swipe 完成后会发)
}

function onMessageEdited(mesId) {
    // 编辑后内容变了,清掉旧选项
    const id = Number(mesId);
    deleteSuggestions(id);
    const $mes = $(`.mes[mesid="${id}"]`);
    $mes.find('.st-asg-wrapper').remove();
}

function onMessageDeleted() {
    // 数据自然消失,无需额外处理
    pendingGenForMesId = null;
}

// =============================================================================
// 设置面板 UI 绑定
// =============================================================================

async function injectSettingsPanel() {
    let html = '';
    try {
        html = await $.get(`/${EXT_FOLDER}/settings.html`);
    } catch (err) {
        // 兼容 "Install for current user" 模式 (data/<user>/extensions/...)
        try {
            html = await $.get(`/scripts/extensions/third-party/${EXT_NAME}/settings.html`);
        } catch (err2) {
            console.error('[ActionSuggestions] failed to load settings.html', err, err2);
            return;
        }
    }

    $('#extensions_settings2').append(html);

    const settings = getSettings();

    const $enabled = $('#st_asg_enabled');
    const $auto = $('#st_asg_auto');
    const $suppress = $('#st_asg_suppress');
    const $count = $('#st_asg_count');
    const $context = $('#st_asg_context');
    const $perspectiveName = $('#st_asg_perspective_name');
    const $click = $('#st_asg_click_action');
    const $template = $('#st_asg_template');
    const $reset = $('#st_asg_template_reset');
    const $clearCurrent = $('#st_asg_clear_current');

    $enabled.prop('checked', !!settings.enabled);
    $auto.prop('checked', !!settings.auto);
    $suppress.prop('checked', !!settings.suppress_legacy_panels);
    $count.val(settings.count);
    $context.val(settings.context_messages);
    $perspectiveName.val(getCurrentPerspectiveName(settings));
    $click.val(settings.click_action);
    $template.val(settings.template);

    $enabled.on('change', () => {
        settings.enabled = $enabled.prop('checked');
        saveSettingsDebounced();
    });
    $auto.on('change', () => {
        settings.auto = $auto.prop('checked');
        saveSettingsDebounced();
    });
    $suppress.on('change', () => {
        settings.suppress_legacy_panels = $suppress.prop('checked');
        saveSettingsDebounced();
        // 立即应用一次
        if (settings.suppress_legacy_panels) {
            $('.mes').each(function () {
                suppressLegacySuggestionPanels($(this));
            });
        }
    });
    $count.on('input change', () => {
        let v = parseInt($count.val(), 10);
        if (isNaN(v) || v < 1) v = 1;
        if (v > 10) v = 10;
        settings.count = v;
        saveSettingsDebounced();
    });
    $context.on('input change', () => {
        let v = parseInt($context.val(), 10);
        if (isNaN(v) || v < 1) v = 1;
        if (v > 20) v = 20;
        settings.context_messages = v;
        saveSettingsDebounced();
    });
    $perspectiveName.on('input change', () => {
        setCurrentPerspectiveName($perspectiveName.val(), settings);
        saveSettingsDebounced();
    });
    $click.on('change', () => {
        settings.click_action = $click.val();
        saveSettingsDebounced();
    });
    $template.on('input change', () => {
        settings.template = $template.val();
        saveSettingsDebounced();
    });
    $reset.on('click', () => {
        settings.template = DEFAULT_TEMPLATE;
        $template.val(DEFAULT_TEMPLATE);
        saveSettingsDebounced();
        try { toastr?.success?.('已恢复默认模板'); } catch (_) {}
    });
    $clearCurrent.on('click', () => {
        if (!Array.isArray(chat)) return;
        let n = 0;
        for (let i = 0; i < chat.length; i++) {
            if (chat[i]?.extra?.[STORAGE_KEY]) {
                delete chat[i].extra[STORAGE_KEY];
                n++;
            }
        }
        $('.st-asg-wrapper').remove();
        saveChatDebounced();
        try { toastr?.info?.(`已清除 ${n} 条选项数据`); } catch (_) {}
    });
}

function injectChatGenerateButton() {
    if ($('#st_asg_chat_generate_last').length) return;

    const $sendForm = $('#send_form');
    if (!$sendForm.length) return;

    const $bar = $('<div class="st-asg-chat-generate-bar"></div>');
    const $btn = $('<button type="button" id="st_asg_chat_generate_last" class="menu_button st-asg-chat-generate-btn"></button>')
        .text('为最后一楼生成行动面板')
        .on('click', async function () {
            await generateForLastAiMessage($(this));
        });

    $bar.append($btn);
    $sendForm.prepend($bar);
}

// =============================================================================
// 启动
// =============================================================================

jQuery(async () => {
    // 初始化设置
    getSettings();

    // 注入设置 UI
    try {
        await injectSettingsPanel();
        injectChatGenerateButton();
    } catch (err) {
        console.error('[ActionSuggestions] inject settings failed:', err);
    }

    // 注册事件
    // - CHARACTER_MESSAGE_RENDERED: 单条新 AI 消息渲染时(流式 finalize / 非流式 saveReply),恢复或显示面板
    // - CHAT_LOADED:           打开聊天后,批量恢复历史面板(redisplayChat 不会逐条触发 CHARACTER_MESSAGE_RENDERED)
    // - MORE_MESSAGES_LOADED:  滚动加载更多旧消息时,批量恢复
    // - GENERATION_ENDED:      任何生成完全结束后,触发选项请求
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
    eventSource.on(event_types.CHAT_LOADED, onChatLoaded);
    eventSource.on(event_types.MORE_MESSAGES_LOADED, onMoreMessagesLoaded);
    eventSource.on(event_types.GENERATION_ENDED, onGenerationEnded);
    eventSource.on(event_types.USER_MESSAGE_RENDERED, onUserMessageRendered);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.MESSAGE_SWIPED, onMessageSwiped);
    eventSource.on(event_types.MESSAGE_EDITED, onMessageEdited);
    eventSource.on(event_types.MESSAGE_DELETED, onMessageDeleted);

    // 初次加载页面时,聊天可能已经渲染好了,补一次恢复
    eventSource.on(event_types.APP_READY, () => setTimeout(() => {
        injectChatGenerateButton();
        restoreAllPanels();
    }, 200));

    console.log('[ActionSuggestions] loaded, version 1.0.3');
});
