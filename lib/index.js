import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { statSync, readFileSync, writeFileSync, mkdirSync, renameSync, copyFileSync, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { appendRecord, readRecords, recordIndex, recordsPath, suspiciousCodepoints, collectStrings, snapshotRequest, DEFAULT_KEEP } from './records.js';
import { encodeForTransport, decodeTransport, ruleKind, applyEditorModel, readEditorModel } from './editor.js';
import { registerEditorRoutes, GUI_PREFIX } from './gui-host.js';
import yaml from 'js-yaml';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
export const name = 'agent-sensitive-replace';
export const inject = ['tools'];
/** 本构建的版本：随 package.json 同步，并通过 sensitive_replace_status 暴露，便于确认运行时加载的是哪一份 */
export const PLUGIN_VERSION = '0.8.0';
const DEFAULT_REPLACE = '[BLOCKED]';
/**
 * 加硬清洗额外使用的码位类：emoji / 旗帜 / 杂项符号 / 变体选择符 / ZWJ / 组合键帽。
 * 官方审核最常硬命中的就是这一类；用户还没来得及把具体字填进屏蔽表时靠它兜底。
 */
const AGGRESSIVE_RULE = 're:[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}' +
    '\u{FE0F}\u{200D}\u{20E3}]+';
/** 400 自动恢复的滑动窗口（ms） */
const RECOVERY_WINDOW_MS = 600_000;
export const Config = z.object({
    enabled: z.boolean().default(true),
    autoReplace: z.boolean().default(true),
    dispatchScrub: z.boolean().default(true),
    /**
     * v0.6.0：是否也清洗「从会话日志重建」的请求（rc2 起带 sessionId 的请求）。
     * 平台不变量（dsh-agent-loop）声明这类请求由日志纯函数派生、监听器只读不改写；
     * 关掉此开关即严格守约（只保留进上下文清洗 + 只读告警），默认开＝保留 v0.5.0 的应急网。
     */
    scrubDurableRequests: z.boolean().default(true),
    detectUnfiltered: z.boolean().default(true),
    recoverOn400: z.boolean().default(true),
    /**
     * v0.7.3 起：400 之后是否允许**加硬重试**（在规则之外额外剥离 emoji / 符号 / 变体选择符 / ZWJ），默认**关**。
     *
     * 2026-11-11 实测教训：这个剥离把 emoji 换成**可见**占位符 `[BLOCKED]`，而模型拿到的就是替换后的
     * 上下文 ⇒ 它之后写文档、写回复时会把占位符照抄进去（用户报「写文档的时候 emoji 也被屏蔽掉」）。
     *
     * v0.7.4 起语义收紧：**只作用于那一次 400 之后的重试**（按 `signal` 一次性打标、命中即销），
     * 没有全局时间窗口；而且只在 400 带 `error.message`（像内容风控）时才重试 ——
     * `INVALID_REQUEST` 那种请求体被拒的，剥 emoji 救不了，不重试。
     */
    stripEmojiOn400: z.boolean().default(false),
    /** v0.7.4 起废弃：加硬只作用于一次重试，没有"持续时长"这回事；保留字段仅为旧配置不报错 */
    aggressiveMs: z.number().default(600_000),
    /** v0.7.4 起废弃：常开剥离等于把 emoji 剥给所有请求，会污染模型上下文；保留字段仅为旧配置不报错 */
    aggressive: z.boolean().default(false),
    maxRecoveries: z.number().default(2),
    /**
     * v0.7.4：替换真的发生时，往请求末尾追加一行「这是占位符，别照抄」的说明（默认开）。
     * 只给模型看（清洗只作用于出网副本，工具拿到的是模型的真参数），所以措辞按「对模型说话」写。
     */
    notifyReplaced: z.boolean().default(true),
    /**
     * v0.7.5：出网前把字符串里的**孤立代理项**（半个 UTF-16 代理对）换成 U+FFFD（默认开）。
     *
     * 2026-11-11 实测：模型在 `remember` 参数里写了 `\ud83d`（本意是 6 个字符），JSON 解码成
     * U+D83D 孤立高位代理 ⇒ provider 判 `unexpected end of hex escape`，**整条请求** 400；
     * 这段历史在日志里，之后每一轮都重放，重启也没用。关掉它等于放弃这层兜底。
     */
    fixLoneSurrogates: z.boolean().default(true),
    blocklistPath: z.string().required(false),
    /**
     * v0.8.0（4.1）：上游拒收（400 / INVALID_REQUEST）时把当时的出网请求写进本机记录（默认开）。
     * 记录在本机、不出网；出网面只给索引。
     */
    record400: z.boolean().default(true),
    /** v0.8.0：400 记录保留最近多少条（默认 200） */
    record400Keep: z.number().default(DEFAULT_KEEP),
    /** v0.8.0：400 记录文件路径（缺省 $DSH_HOME/sensitive-replace/400-records.jsonl） */
    record400Path: z.string().required(false),
    /** v0.8.0（4.2）：是否注册屏蔽表编辑器的宿主接口（默认开；没有 webServer 的 profile 自动跳过） */
    editorGui: z.boolean().default(true),
    /**
     * v0.7.1：屏蔽表文件不存在时自动创建一张空表模板（默认开）。
     * 过去文件缺失只会静默空转，用户不知道该往哪填；现在首次启动就把文件放好。
     * 已存在则绝不覆盖；创建失败只告警，插件照常运行（规则为空）。
     */
    createBlocklistIfMissing: z.boolean().default(true),
    replaceWith: z.string().default(DEFAULT_REPLACE),
});
export function dshHome() {
    return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}
/** 把 YAML 值里的 \u{XXXX} 码位转义替换成真实字符（也兼容 \uXXXX 形式） */
export function decodeEscapes(s) {
    return s
        .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/\\u([0-9a-fA-F]{4})(?:\\u([0-9a-fA-F]{4}))?/g, (_, a, b) => String.fromCharCode(parseInt(a, 16)) + (b ? String.fromCharCode(parseInt(b, 16)) : ''));
}
/** 值的人话类型（警告文案里用） */
function valueKind(v) {
    if (v === null)
        return 'null';
    if (Array.isArray(v))
        return '数组';
    const t = typeof v;
    if (t === 'object')
        return '映射';
    if (t === 'string')
        return '字符串';
    if (t === 'number')
        return '数字';
    if (t === 'boolean')
        return '布尔';
    return t;
}
/**
 * 解析屏蔽表文档文本（YAML：{ global, providers }）→ Blocklist；provider 值可为数组或对象。
 *
 * v0.7.0 起把「写错了却不会报错」的形态记进 `warnings`（加载期打到运行日志，
 * replace_sensitive / sensitive_replace_status 也看得到）：静默失效意味着用户以为
 * 规则在防抖、实际一条都没生效。警告只报**位置与形态**，不复制规则内容。
 */
export function parseBlocklist(text, mtimeMs) {
    const bl = { global: [], byProvider: {}, mtimeMs, exists: true };
    let doc;
    try {
        doc = yaml.load(text);
    }
    catch (err) {
        bl.parseError = 'YAML 解析失败: ' + String(err);
        return bl;
    }
    const warn = (m) => { (bl.warnings ??= []).push(m); };
    if (doc !== null && doc !== undefined && (typeof doc !== 'object' || Array.isArray(doc)))
        warn('文档顶层必须是映射（global / providers），当前是 ' + valueKind(doc) + '——整个文档被忽略');
    const root = (doc !== null && typeof doc === 'object' && !Array.isArray(doc)) ? doc : {};
    for (const k of Object.keys(root)) {
        if (k === 'global' || k === 'providers')
            continue;
        warn(k === 'models'
            ? '顶层出现 models：它被当成一个顶层键忽略了——模型规则要写在 providers.<provider id>.models 下'
            : '顶层出现未识别的键 "' + k + '"（只认 global 与 providers），已忽略');
    }
    if (root.global !== undefined && !Array.isArray(root.global))
        warn('global 必须是数组，当前是 ' + valueKind(root.global) + '——已忽略');
    /** 同一个 scope 里的非字符串条目只报一次，避免刷屏 */
    const reported = new Set();
    const pushItems = (items, target, scope) => {
        if (!Array.isArray(items))
            return;
        for (const it of items) {
            if (typeof it !== 'string') {
                if (!reported.has(scope)) {
                    reported.add(scope);
                    warn(scope + ' 里有非字符串条目（' + valueKind(it) + '），已跳过——数字/布尔请加引号');
                }
                continue;
            }
            const d = decodeEscapes(it).trim();
            if (d.length > 0)
                target.push(d);
        }
    };
    pushItems(root.global, bl.global, 'global');
    if (root.providers !== undefined && (root.providers === null || typeof root.providers !== 'object' || Array.isArray(root.providers)))
        warn('providers 必须是映射（providers.<id>: 规则），当前是 ' + valueKind(root.providers) + '——已忽略');
    const provs = (root.providers !== null && typeof root.providers === 'object' && !Array.isArray(root.providers))
        ? root.providers
        : {};
    for (const [k, v] of Object.entries(provs)) {
        const entry = { base: [], models: {} };
        const scope = 'providers.' + k;
        if (k.toLowerCase() === 'models')
            warn('providers.models 被当成一个 provider id 了——通常是把 models: 写在了与 provider 键同级；正确写法是 providers.<provider id>.models.<model>');
        if (Array.isArray(v)) {
            // 旧形态：providers.<id>: [ ... ] → 基础规则
            pushItems(v, entry.base, scope);
        }
        else if (v !== null && typeof v === 'object') {
            // 新形态：providers.<id>: { _: [...], models: { <model>: [...] } }
            const o = v;
            for (const key of Object.keys(o)) {
                if (key === '_' || key === 'models')
                    continue;
                warn(scope + ' 下出现未识别的键 "' + key + '"（只认 _ 与 models）——模型规则必须写在 models: 下，直接写模型名不会生效');
            }
            pushItems(o._, entry.base, scope + '._');
            if (o.models !== undefined && (o.models === null || typeof o.models !== 'object' || Array.isArray(o.models)))
                warn(scope + '.models 必须是映射（模型名 → 规则数组），当前是 ' + valueKind(o.models) + '——已忽略');
            const models = (o.models !== null && typeof o.models === 'object' && !Array.isArray(o.models)) ? o.models : {};
            for (const [mk, mv] of Object.entries(models)) {
                const arr = [];
                if (Array.isArray(mv))
                    pushItems(mv, arr, scope + '.models.' + mk);
                else if (typeof mv === 'string') {
                    const d = decodeEscapes(mv).trim();
                    if (d.length > 0)
                        arr.push(d);
                }
                else
                    warn(scope + '.models.' + mk + ' 必须是数组或字符串，当前是 ' + valueKind(mv) + '——已忽略');
                entry.models[mk.toLowerCase()] = arr;
            }
        }
        else
            warn(scope + ' 必须是数组（基础规则）或映射（{ _ , models }），当前是 ' + valueKind(v) + '——已忽略');
        bl.byProvider[k.toLowerCase()] = entry;
    }
    // 兜底：解析完却一条规则都没有——上面各种写错法最常见的结局
    for (const [id, e] of Object.entries(bl.byProvider)) {
        const n = e.base.length + Object.values(e.models).reduce((a, x) => a + x.length, 0);
        if (n === 0)
            warn('providers.' + id + ' 没解析出任何规则——检查规则是否写在 _（基础）或 models: 下');
    }
    // 非致命校验：re: 正则无效 → 记警告（条目保留但永不命中；只报位置，不复制模式文本）
    const warnBadRegex = (rule, scope, pos) => {
        const pat = rule.slice(3);
        try {
            new RegExp(pat, 'u');
        }
        catch (err) {
            warn('正则无效（已跳过）: ' + scope + ' 第 ' + pos + ' 条 — ' + String(err));
        }
    };
    bl.global.forEach((r, i) => { if (r.startsWith('re:'))
        warnBadRegex(r, 'global', i + 1); });
    for (const [id, e] of Object.entries(bl.byProvider)) {
        e.base.forEach((r, i) => { if (r.startsWith('re:'))
            warnBadRegex(r, 'providers.' + id, i + 1); });
        for (const [mk, arr] of Object.entries(e.models))
            arr.forEach((r, i) => { if (r.startsWith('re:'))
                warnBadRegex(r, 'providers.' + id + '.models.' + mk, i + 1); });
    }
    return bl;
}
const EMPTY_BLOCKLIST = { global: [], byProvider: {}, mtimeMs: 0, exists: false };
/**
 * 自动创建用的空表模板（v0.7.1）：只有结构说明与空列表，**不含任何屏蔽词**。
 * `global: []` / `providers: {}` 解析结果就是 0 条规则、0 条警告，用户填进去即生效。
 */
export const BLOCKLIST_TEMPLATE = `# 敏感字符屏蔽表（dsh-sensitive-replace）
# 本文件在插件首次启动、发现它不存在时自动创建，内容为空 —— 填进去才会生效。
# 保存即生效（按文件 mtime 热重载），不用重启 DSH。
#
# 三种写法：
#   global:                        对所有 Provider ID 生效
#     - '\\u{1F600}'                码位写法（示例占位，换成你要屏蔽的字符）
#     - 're:机密[0-9]{2,}'          正则（re: 前缀）
#   providers:                     按 DSH 的 provider 路由 id 分（如 deepseek-official）
#     deepseek-official:
#       _: [ ... ]                 该 provider 所有模型的基础规则
#       models:
#         'deepseek-flash': [ ... ]  只对某个模型生效（键尾 * 为前缀模式）
#
# 两个容易写错的地方（写错会有警告，不会静默失效）：
#   1. 模型规则必须写在 models: 下；直接写在 provider 下不生效。
#   2. models: 别写成与 provider 键同级，否则它会被当成另一个 provider。
global: []
providers: {}
`;
/**
 * 屏蔽表不存在就建一张空表（v0.7.1）。
 *
 * 只用 `wx` 独占创建，因此**绝不会覆盖**已存在的文件（并发下也一样）；
 * 父目录不存在会一并创建；任何失败都只返回原因、不抛异常 —— 插件照常跑，
 * 只是规则为空，调用方把原因写进日志即可。
 */
export function ensureBlocklist(path, template = BLOCKLIST_TEMPLATE) {
    try {
        if (statSync(path).isFile())
            return { created: false, exists: true, reason: 'exists' };
    }
    catch { /* 不存在（ENOENT）或不可读：继续尝试创建，读不了也会在 wx 处失败并如实回报 */ }
    try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, template, { flag: 'wx' });
        return { created: true, exists: true, reason: 'missing' };
    }
    catch (err) {
        if (err.code === 'EEXIST')
            return { created: false, exists: true, reason: 'exists' };
        return { created: false, exists: false, reason: String(err) };
    }
}
/** 读屏蔽表文档（带 mtime 缓存，变化才重读） */
export function loadBlocklist(path, cached) {
    let mtimeMs = 0;
    try {
        mtimeMs = statSync(path).mtimeMs;
    }
    catch {
        return cached ?? { ...EMPTY_BLOCKLIST };
    }
    if (cached && cached.exists && cached.mtimeMs === mtimeMs)
        return cached;
    try {
        const text = readFileSync(path, 'utf8');
        return parseBlocklist(text, mtimeMs);
    }
    catch {
        return cached ?? { ...EMPTY_BLOCKLIST };
    }
}
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
/** 规则条目 → 正则（无效正则返回 undefined；调用方跳过而不中断其它规则） */
function ruleRegExp(rule) {
    const pat = rule.startsWith('re:') ? rule.slice(3) : escapeRegExp(rule);
    try {
        return new RegExp(pat, 'gu');
    }
    catch {
        return undefined;
    }
}
/**
 * 替换一段文本，返回新文本与命中次数（重复命中逐次计数）。
 * replaceWith 含 {n} 时按规则序号（1 起：global 在前、当前 provider 在后）编号，
 * 便于按屏蔽表还原原文；条目以 re: 开头按正则编译（无效正则跳过，不中断其它规则）。
 * hits 仅在启用编号且实际命中时返回（undefined 键不发——平台 lossless-JSON 契约）。
 *
 * v0.7.0：可选 `sink(rule, count)` 回调，把「哪条规则命中了几次」交回调用方累计
 * （自动面用它做规则级计数；文本本身不外泄，状态工具只给编号与次数）。
 */
export function replaceText(text, rules, replaceWith, sink) {
    if (!rules || rules.length === 0)
        return { text, count: 0 };
    const usesNumber = replaceWith.includes('{n}');
    const hits = new Map();
    let current = text;
    let total = 0;
    rules.forEach((rule, i) => {
        const re = ruleRegExp(rule);
        if (re === undefined)
            return; // 无效正则（parse 时已记警告），跳过
        const ph = usesNumber ? replaceWith.replaceAll('{n}', String(i + 1)) : replaceWith;
        let cnt = 0;
        current = current.replace(re, () => { cnt++; return ph; });
        if (cnt > 0) {
            total += cnt;
            hits.set(i + 1, cnt);
            if (sink !== undefined)
                sink(rule, cnt);
        }
    });
    const result = { text: current, count: total };
    if (usesNumber && hits.size > 0)
        result.hits = [...hits.entries()].map(([n, count]) => ({ n, count }));
    return result;
}
/** 只数不改：一段文本里命中规则的总次数 */
export function countText(text, rules) {
    if (!rules || rules.length === 0 || text.length === 0)
        return 0;
    let total = 0;
    for (const rule of rules) {
        const re = ruleRegExp(rule);
        if (re === undefined)
            continue;
        const matched = text.match(re);
        if (matched !== null)
            total += matched.length;
    }
    return total;
}
/** 递归冻结替换产生的新值（平台要求消息/内容块不可变） */
function freezeDeep(value) {
    if (value === null || typeof value !== 'object')
        return value;
    if (Array.isArray(value)) {
        for (const item of value)
            freezeDeep(item);
        return Object.freeze(value);
    }
    for (const item of Object.values(value))
        freezeDeep(item);
    return Object.freeze(value);
}
/**
 * v0.7.5：把字符串里的**孤立代理项**（半个 UTF-16 代理对）换成 U+FFFD（替换字符）。
 *
 * 为什么出网前必须做：模型偶尔会在 tool-call 参数里写 `\ud83d` —— 本意是 6 个字符，JSON 一解码
 * 就变成 U+D83D 这个孤立高位代理。DSH 把它原样序列化回请求体时，provider 的 JSON 解析器直接判
 * `unexpected end of hex escape`，**整条请求** 400，而且这段历史在日志里，之后每一轮都重放。
 * 2026-11-11 实测定位：`messages[13].content[5].input.aliases[2]` 里唯一一个 U+D83D。
 *
 * 与屏蔽词规则无关：规则拿正则匹配文本，文本上它就是合法的 6 个字符，永远拦不到。
 */
export function toWellFormedString(text) {
    if (typeof text !== 'string' || text.length === 0)
        return text;
    let out = null;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        let lone = false;
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = text.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff))
                lone = true;
        }
        else if (code >= 0xdc00 && code <= 0xdfff) {
            const prev = text.charCodeAt(i - 1);
            if (!(prev >= 0xd800 && prev <= 0xdbff))
                lone = true;
        }
        if (out !== null)
            out += lone ? '\uFFFD' : text[i];
        else if (lone)
            out = text.slice(0, i) + '\uFFFD';
    }
    return out === null ? text : out;
}
/**
 * tool-call 的 `arguments` 是**原始 JSON 文本**：孤立代理项要 `JSON.parse` 之后才现形
 * （文本上看它是 `\ud83d` 六个字符，完全合法），所以必须 parse → 修 → 再序列化。
 * 只有真的修过才重新序列化，否则原样返回（不改变模型写下的字节）。
 */
function fixToolCallArguments(text, counter) {
    if (typeof text !== 'string' || text.length === 0)
        return text;
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch (_argsNotJson) {
        return text;
    }
    const sub = { n: 0 };
    const fixed = mapWellFormed(parsed, sub);
    if (sub.n === 0)
        return text;
    counter.n += sub.n;
    return JSON.stringify(fixed);
}
/** 递归把值里所有字符串过一遍 toWellFormedString；无命中时返回原引用（零拷贝） */
function mapWellFormed(value, counter) {
    if (typeof value === 'string') {
        const fixed = toWellFormedString(value);
        if (fixed !== value)
            counter.n += 1;
        return fixed;
    }
    if (Array.isArray(value)) {
        let changed = false;
        const out = value.map((item) => {
            const next = mapWellFormed(item, counter);
            if (next !== item)
                changed = true;
            return next;
        });
        return changed ? out : value;
    }
    if (value !== null && typeof value === 'object') {
        let changed = false;
        const out = {};
        for (const key of Object.keys(value)) {
            const next = key === 'arguments' && typeof value[key] === 'string' && value.type === 'tool-call'
                ? fixToolCallArguments(value[key], counter)
                : mapWellFormed(value[key], counter);
            if (next !== value[key])
                changed = true;
            out[key] = next;
        }
        return changed ? out : value;
    }
    return value;
}
/**
 * 出网前的 well-formed 兜底：整份请求（messages 全部嵌套字段 + system）里的孤立代理项 → U+FFFD。
 *
 * 为什么放在这一层：这是**最后一个能改字节的位置**（再往后就是 provider 的解析器）。
 * 它不需要改日志、不需要 kill 实例，对任何来源的毒（模型自己写的、工具结果里的、历史里的）都有效。
 *
 * @param options - 待发出的请求
 * @returns 修好的冻结副本与替换处数；没有毒时返回**原引用**与 0（零开销）
 */
export function fixLoneSurrogates(options) {
    if (options === null || typeof options !== 'object')
        return { options, count: 0 };
    const counter = { n: 0 };
    const messages = mapWellFormed(options.messages, counter);
    let system = options.system;
    if (typeof system === 'string') {
        const fixed = toWellFormedString(system);
        if (fixed !== system) {
            counter.n += 1;
            system = fixed;
        }
    }
    if (counter.n === 0)
        return { options, count: 0 };
    const fixed = { ...options, messages };
    if (system !== options.system)
        fixed.system = system;
    return { options: freezeDeep(fixed), count: counter.n };
}
/**
 * 非原地替换一组内容块（text / reasoning / tool-result 嵌套块 / tool-call 参数）。
 * 无命中时返回**原引用**与 count=0，调用方据此跳过；有命中时返回全新的冻结块。
 *
 * `tool-call` 的 `arguments` 是**原始 JSON 字符串**，替换时必须做 JSON 转义
 * （占位符里含 `"` 或 `\` 时否则会把参数弄成非法 JSON）。
 */
export function replaceBlocksCopy(blocks, rules, replaceWith, opts = {}) {
    if (!Array.isArray(blocks) || blocks.length === 0 || rules.length === 0) {
        return { blocks: blocks, count: 0 };
    }
    let total = 0;
    let changed = false;
    const out = [];
    for (const block of blocks) {
        if (block.type === 'text' || block.type === 'reasoning') {
            const r = replaceText(block.text, rules, replaceWith, opts.sink);
            if (r.count > 0) {
                changed = true;
                total += r.count;
                out.push(freezeDeep({ ...block, text: r.text }));
            }
            else
                out.push(block);
            continue;
        }
        if (block.type === 'tool-result' && Array.isArray(block.content)) {
            const inner = replaceBlocksCopy(block.content, rules, replaceWith, opts);
            if (inner.count > 0) {
                changed = true;
                total += inner.count;
                out.push(freezeDeep({ ...block, content: inner.blocks }));
            }
            else
                out.push(block);
            continue;
        }
        if (block.type === 'tool-call' && opts.toolCallArguments === true) {
            const r = replaceText(block.arguments, rules, jsonSafeReplacement(replaceWith), opts.sink);
            if (r.count > 0) {
                changed = true;
                total += r.count;
                out.push(freezeDeep({ ...block, arguments: r.text }));
            }
            else
                out.push(block);
            continue;
        }
        out.push(block);
    }
    return changed ? { blocks: freezeDeep(out), count: total } : { blocks: blocks, count: 0 };
}
/** 把占位符转成可安全嵌进 JSON 字符串字面量的形式（`{n}` 模板原样保留） */
function jsonSafeReplacement(replaceWith) {
    const escaped = JSON.stringify(replaceWith);
    return escaped.slice(1, -1);
}
/**
 * 出网前清洗整份请求（v0.5.0）：messages（含 tool-call 参数）与 system 全部拷贝替换。
 * 不改动入参（请求是深冻结的），无命中时返回原对象与 count=0。
 * v0.7.0：可选 `sink(rule, count)` 用于规则级计数（同 replaceText）。
 */
export function scrubRequest(options, rules, replaceWith, sink) {
    if (!options || rules.length === 0)
        return { options, count: 0 };
    let total = 0;
    let messages = options.messages;
    if (Array.isArray(options.messages)) {
        let changed = false;
        const next = options.messages.map((m) => {
            const r = replaceMessageCopy(m, rules, replaceWith, { toolCallArguments: true, ...(sink === undefined ? {} : { sink }) });
            if (r.count > 0) {
                changed = true;
                total += r.count;
            }
            return r.message;
        });
        if (changed)
            messages = freezeDeep(next);
    }
    let system = options.system;
    if (typeof options.system === 'string') {
        const r = replaceText(options.system, rules, replaceWith, sink);
        if (r.count > 0) {
            total += r.count;
            system = r.text;
        }
    }
    if (total === 0)
        return { options, count: 0 };
    const cleaned = { ...options, messages };
    if (system !== options.system)
        cleaned.system = system;
    return { options: Object.freeze(cleaned), count: total };
}
/**
 * v0.7.4：替换发生后在批次末尾追加一行说明（**给模型看的**）。
 *
 * 为什么要有：出网清洗发生在请求发出去之前，模型看到的就是占位符而不是原文；它并不知道那是
 * 占位符，于是会把它当正文抄进文件/回复（2026-11-11 用户实测踩到）。一行说明比什么都不说好，
 * 但治本仍然是不用**可见**占位符。清洗只作用于出网副本，工具拿到的是模型的真参数，
 * 所以这条说明只对模型有意义，不需要（也无法）注入给工具。
 *
 * @param options - 已清洗的请求副本
 * @param count - 本次替换处数；0 时原样返回
 * @param replaceWith - 占位符模板
 * @returns 追加了说明消息的冻结请求（或原请求）
 */
export function appendReplacementNotice(options, count, replaceWith) {
    if (!Array.isArray(options?.messages) || !(count > 0))
        return options;
    const text = '【敏感字符屏蔽】本次请求有 ' + count + ' 处内容被替换为占位符「' + String(replaceWith)
        + '」（原文不在）。上下文里出现的这个占位符都是屏蔽后的代替物：写文件或回复时不要把占位符当正文抄进去，'
        + '需要原文请向用户确认。';
    const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-sensitive-replace', form: 'notice' },
    });
    return Object.freeze({ ...options, messages: freezeDeep([...options.messages, message]) });
}

/** 非原地替换一条消息：无命中返回原消息（同一引用），有命中返回保留 id 的新冻结消息 */
export function replaceMessageCopy(msg, rules, replaceWith, opts = {}) {
    if (!msg || !Array.isArray(msg.content))
        return { message: msg, count: 0 };
    const r = replaceBlocksCopy(msg.content, rules, replaceWith, opts);
    if (r.count === 0)
        return { message: msg, count: 0 };
    return { message: freezeDeep({ ...msg, content: r.blocks }), count: r.count };
}
/** 只数不改：一组内容块里的命中数（含 tool-call 参数的原始 JSON 串） */
export function scanBlocks(blocks, rules) {
    if (!Array.isArray(blocks) || rules.length === 0)
        return 0;
    let total = 0;
    for (const block of blocks) {
        if (block.type === 'text' || block.type === 'reasoning')
            total += countText(block.text, rules);
        else if (block.type === 'tool-call')
            total += countText(block.arguments, rules);
        else if (block.type === 'tool-result' && Array.isArray(block.content))
            total += scanBlocks(block.content, rules);
    }
    return total;
}
/** 只数不改：整个请求（messages + system）里的命中数 */
export function scanOptions(options, rules) {
    if (!options || rules.length === 0)
        return 0;
    let total = 0;
    if (Array.isArray(options.messages))
        for (const m of options.messages)
            total += scanBlocks(m.content, rules);
    if (typeof options.system === 'string')
        total += countText(options.system, rules);
    return total;
}
/** 按模型取规则（模型键精确 → 前缀模式最长优先 → 空；显式空精确键阻止回落） */
function resolveModelRules(models, m) {
    const exact = models[m];
    if (exact)
        return exact;
    let best = null;
    let bestLen = -1;
    for (const [key, rules] of Object.entries(models)) {
        if (!key.endsWith('*'))
            continue;
        const prefix = key.slice(0, -1).toLowerCase();
        if (prefix && m.startsWith(prefix) && prefix.length > bestLen) {
            best = rules;
            bestLen = prefix.length;
        }
    }
    return best ?? [];
}
/** 一个 provider 条目的生效规则：基础 ∪ 命中的模型规则 */
function entryRules(entry, model) {
    const m = (model ?? '').toLowerCase();
    const base = entry.base ?? [];
    if (!m)
        return base;
    return [...base, ...resolveModelRules(entry.models ?? {}, m)];
}
/**
 * 按 Provider ID（+ 可选模型）取专属规则：
 *  1. providers.<id> 精确（值可为数组=旧形态，或 { _ 基础, models 按模型 }）
 *  2. providers.<前缀>* 前缀模式（多命中取最长前缀）
 *  3. 条目内再按模型：models.<model> 精确 → models.<前缀>* 最长前缀
 * 显式写了精确键（即使为空列表）即命中并停止，不回落到前缀模式。
 * 返回 [] 表示无专属规则（调用方仍会叠加 global）。
 */
export function providerRules(bl, provider, model) {
    const p = (provider ?? '').toLowerCase();
    if (!p)
        return [];
    const exact = bl.byProvider[p];
    if (exact)
        return entryRules(exact, model);
    let best = null;
    let bestLen = -1;
    for (const [key, entry] of Object.entries(bl.byProvider)) {
        if (!key.endsWith('*'))
            continue;
        const prefix = key.slice(0, -1).toLowerCase();
        if (prefix && p.startsWith(prefix) && prefix.length > bestLen) {
            best = entry;
            bestLen = prefix.length;
        }
    }
    return best ? entryRules(best, model) : [];
}
/** 取某 provider（+模型）的生效规则（全局 ∪ 该 Provider ID/模型专属规则） */
export function rulesFor(bl, provider, model) {
    return [...bl.global, ...providerRules(bl, provider, model)];
}
/**
 * 规则编号表（v0.7.0）：去重后按**出现顺序**编号——global 在前，随后 providers
 * 按文件顺序（每个 provider 先 `_` 基础规则、再 `models` 里的各模型）。
 * 同一段规则文本在文件里出现多次时只占一个编号，计数合并到首次出现的位置。
 * 编号只用于把「哪条规则在起作用」说清楚，条目文本本身不外发。
 */
export function ruleIndex(bl) {
    const order = [];
    const scopeOf = new Map();
    const add = (rule, scope) => {
        if (!scopeOf.has(rule)) {
            scopeOf.set(rule, scope);
            order.push(rule);
        }
    };
    for (const r of bl.global)
        add(r, 'global');
    for (const [id, e] of Object.entries(bl.byProvider)) {
        for (const r of e.base)
            add(r, 'providers.' + id);
        for (const [mk, arr] of Object.entries(e.models))
            for (const r of arr)
                add(r, 'providers.' + id + '/models.' + mk);
    }
    return { order, scopeOf };
}
/**
 * v0.8.0：出网字符串脱敏。把文本里命中屏蔽表规则的片段换成「[#编号]」，
 * 用于本插件自己写的日志、工具输出里的错误文本、GUI 传输里的警告文本。
 * 规则编号与 ruleIndex 一致。脱敏失败时原样返回（不能因为脱敏出错而丢掉日志）。
 */
export function redactRules(text, bl) {
    if (typeof text !== 'string' || text.length === 0 || !bl)
        return text;
    try {
        const { order } = ruleIndex(bl);
        let out = text;
        order.forEach((rule, i) => {
            const re = ruleRegExp(rule);
            if (re === undefined)
                return;
            out = out.replace(re, '[#' + (i + 1) + ']');
        });
        return out;
    }
    catch {
        return text;
    }
}
/**
 * v0.8.0：YAML 解析错误会引用出错的那一行原文（可能含屏蔽词字形）。
 * 出网前只保留「错误类型 + 行/列」，丢掉原文片段。
 */
export function safeParseError(parseError) {
    if (typeof parseError !== 'string')
        return parseError;
    const reason = parseError.replace(/^YAML 解析失败: \w*Error: /, '').split('\n')[0].trim();
    const at = /\((\d+):(\d+)\)/.exec(parseError);
    return 'YAML 解析失败: ' + reason + (at ? '（第 ' + at[1] + ' 行，第 ' + at[2] + ' 列）' : '') + '；出错行原文只在本机文件里看';
}
/** 请求里命中的规则编号（只数不改） */
function matchedRuleNumbers(options, bl) {
    const { order } = ruleIndex(bl);
    const hits = [];
    order.forEach((rule, i) => {
        if (scanOptions(options, [rule]) > 0)
            hits.push(i + 1);
    });
    return hits;
}
export function apply(ctx, config) {
    const rawLogger = ctx.logger('dsh-sensitive-replace');
    /** 日志出口统一脱敏：本插件日志里不出现屏蔽词字形 */
    const logger = {};
    for (const level of ['info', 'warn', 'error', 'debug']) {
        const fn = typeof rawLogger?.[level] === 'function' ? rawLogger[level].bind(rawLogger) : null;
        logger[level] = (msg, ...rest) => {
            if (!fn)
                return;
            let safe = msg;
            try {
                if (typeof msg === 'string') {
                    safe = redactRules(msg, cachedBlForRedact());
                    if (safe.startsWith('屏蔽表解析失败'))
                        safe = safeParseError(safe.replace('屏蔽表解析失败（自动面空转，请修文档）: ', 'YAML 解析失败: ')).replace('YAML 解析失败', '屏蔽表解析失败');
                }
            }
            catch { safe = msg; }
            fn(safe, ...rest);
        };
    }
    let cachedBlForRedact = () => null;
    const blocklistPath = config.blocklistPath || join(dshHome(), 'sensitive-blocklist.yaml');
    let cachedBl = null;
    /** 上次已经打过日志的屏蔽表版本（mtime|警告数|解析错误），避免每次调用都刷屏 */
    let loggedStamp = null;
    /** 取当前屏蔽表（热重载）；内容一变就把解析错误与形态警告打进运行日志（v0.7.0） */
    function currentBlocklist() {
        cachedBl = loadBlocklist(blocklistPath, cachedBl);
        const stamp = String(cachedBl.mtimeMs ?? 0) + '|' + (cachedBl.warnings?.length ?? 0) + '|' + (cachedBl.parseError ?? '');
        if (stamp !== loggedStamp) {
            loggedStamp = stamp;
            if (cachedBl.parseError)
                logger.error('屏蔽表解析失败（自动面空转，请修文档）: ' + cachedBl.parseError);
            for (const w of cachedBl.warnings ?? [])
                logger.warn('屏蔽表警告: ' + w);
        }
        return cachedBl;
    }
    cachedBlForRedact = () => cachedBl ?? loadBlocklist(blocklistPath, null);
    /** 每个 agent 最近一次解析出的路由，用于在进上下文阶段套用 provider/model 专属规则 */
    const routes = new Map();
    const agentKey = (agent) => agent === undefined || agent === null ? undefined : String(agent.id);
    const routeOf = (agent) => {
        const key = agentKey(agent);
        return key === undefined ? undefined : routes.get(key);
    };
    /** 进上下文阶段能套用的规则：路由已知则 global ∪ 专属，未知则只 global */
    const ingestRules = (agent) => {
        const route = routeOf(agent);
        const bl = currentBlocklist();
        return {
            rules: rulesFor(bl, route?.provider, route?.model),
            ...(route === undefined ? {} : { provider: route.provider, ...(route.model === undefined ? {} : { model: route.model }) }),
            routed: route !== undefined,
        };
    };
    // ---------- 工具面 ----------
    ctx.tools.register(defineTool({
        name: 'replace_sensitive',
        description: '按屏蔽表（敏感字符替换文档：全局 + 按 Provider ID（+模型）分类）清洗文本中的敏感字符，命中替换为占位符。用于官方源防崩：网页抓取/外部文本进入上下文前先清洗，规避 DeepSeek 官方 Content Exists Risk 400。provider 缺省只套「全局」规则；指定 Provider ID（如 deepseek-official / arkcli-agent-plan）与 model 时叠加对应专属规则（支持键尾 * 前缀模式、re: 正则条目）。replaceWith 含 {n} 时输出带规则序号的占位符便于还原。返回清洗后文本、替换计数与命中明细。',
        parameters: {
            text: { type: 'string', description: '待清洗文本', required: true },
            provider: { type: 'string', description: 'Provider ID（可选）：DSH 的 provider 路由 id（如 deepseek-official / arkcli-agent-plan）；套用该来源专属规则（叠加全局）' },
            model: { type: 'string', description: '模型（可选）：套用该 provider 下 models.<model> 的专属规则（叠加基础与全局）' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    removed: { type: 'number' },
                    lengthBefore: { type: 'number' },
                    lengthAfter: { type: 'number' },
                    cleaned: { type: 'string' },
                    rulesGlobal: { type: 'number' },
                    rulesProvider: { type: 'number' },
                    hits: {
                        type: 'array',
                        items: {
                            type: 'object', additionalProperties: false,
                            properties: {
                                n: { type: 'number' },
                                count: { type: 'number' },
                            },
                        },
                    },
                    note: { type: 'string' },
                },
            },
            render: (_a, v) => [{
                    type: 'text',
                    text: v.ok
                        ? '已替换敏感字符 ' + v.removed + ' 处（' + v.lengthBefore + '→' + v.lengthAfter + ' 字符；规则 全局' + v.rulesGlobal + '+来源' + v.rulesProvider + (v.hits ? '；命中 ' + v.hits.map((h) => '#' + h.n + 'x' + h.count).join(', ') : '') + '）'
                        : 'replace_sensitive 失败: ' + v.note,
                }],
        },
        async execute(args) {
            if (!config.enabled)
                return { ok: false, note: '插件已禁用' };
            try {
                const bl = currentBlocklist();
                const rules = rulesFor(bl, args.provider, args.model);
                const r = replaceText(args.text ?? '', rules, config.replaceWith);
                const result = {
                    ok: true,
                    removed: r.count,
                    lengthBefore: (args.text ?? '').length,
                    lengthAfter: r.text.length,
                    cleaned: r.text,
                    rulesGlobal: bl.global.length,
                    rulesProvider: providerRules(bl, args.provider, args.model).length,
                };
                // note/hits 只在有内容时出现：undefined 键违反平台 lossless-JSON 契约，
                // 整键删除而非塞 undefined/空串
                if (bl.parseError)
                    result.note = safeParseError(bl.parseError);
                else if (bl.warnings && bl.warnings.length > 0)
                    result.note = '警告: ' + bl.warnings.map((w) => redactRules(w, bl)).join('; ');
                if (r.hits && r.hits.length > 0)
                    result.hits = r.hits;
                return result;
            }
            catch (err) {
                return { ok: false, note: String(err) };
            }
        },
    }));
    // ---------- 运行统计（只读诊断，供 sensitive_replace_status 查看）----------
    /** 规则级命中计数（键=规则文本；只在本进程内做诊断，文本绝不外发） */
    const ruleHits = new Map();
    /** 交给 replaceText 的计数回调：只累计次数与最近命中时间 */
    const countHit = (rule, n) => {
        const e = ruleHits.get(rule) ?? { count: 0, lastAt: 0 };
        e.count += n;
        e.lastAt = Date.now();
        ruleHits.set(rule, e);
    };
    /** 把内部计数投影成可外发形态：编号 + 位置 + 次数 + 距今秒数，不含任何规则文本 */
    function ruleHitReport() {
        const { order, scopeOf } = ruleIndex(currentBlocklist());
        const index = new Map(order.map((r, i) => [r, i + 1]));
        const now = Date.now();
        const rows = ruleHits.size === 0 ? [] : [...ruleHits.entries()].map(([rule, e]) => {
            const n = index.get(rule);
            const scope = rule === AGGRESSIVE_RULE
                ? 'aggressive（400 加硬规则）'
                : n === undefined ? '已从屏蔽表移除' : (scopeOf.get(rule) ?? '未知位置');
            return { n: n ?? 0, scope, count: e.count, lastAgoS: Math.max(0, Math.round((now - (e.lastAt || now)) / 1000)) };
        });
        rows.sort((a, b) => (a.n === 0 ? Number.MAX_SAFE_INTEGER : a.n) - (b.n === 0 ? Number.MAX_SAFE_INTEGER : b.n));
        return rows;
    }
    const stats = {
        ingestMessages: 0,
        ingestToolResults: 0,
        dispatchScrubs: 0,
        dispatchLast: 0,
        dispatchCharges: 0,
        recoveries: 0,
        last400: '',
        wellFormedFixes: 0,
    };
    /**
     * v0.7.4：被 400 打过标的请求，按 `signal` 身份存放 —— `llm/stream` 的 `options.signal`
     * 与 `agent/request-error` 的 `payload.signal` 是**同一个对象**（dsh-agent-loop 的
     * buildRequest 把它写进了请求）。**一次性**：命中即销，所以只有那一次重试会加硬。
     * 不跨会话、不跨步，也不再有时间窗口 —— v0.7.3 及以前那个 10 分钟全局窗口会把 emoji
     * 剥给所有会话（2026-11-11 实测：一次会话的 400 让全库累计替换 8071 处）。
     */
    const armedAggressive = new WeakSet();
    /** 待重试的加硬标记数（WeakSet 数不出长度，用计数镜像，仅供状态行显示） */
    let armedCount = 0;
    /** 400 自动恢复的滑动窗口记录 */
    let recoveryTimes = [];
    ctx.tools.register(defineTool({
        name: 'sensitive_replace_status',
        description: '查看 dsh-sensitive-replace 的运行状态与计数（只读诊断）：规则数、屏蔽表是否存在、进上下文清洗次数、出网前清洗次数与最近一次替换处数、是否处于加硬清洗、400 自动恢复次数等。只返回计数与开关状态，不返回任何屏蔽词内容。用于确认"出网前清洗"是否真的在工作。',
        parameters: {},
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    version: { type: 'string' },
                    enabled: { type: 'boolean' },
                    blocklistPath: { type: 'string' },
                    blocklistExists: { type: 'boolean' },
                    rulesGlobal: { type: 'number' },
                    rulesProviders: { type: 'number' },
                    parseError: { type: 'string' },
                    warnings: { type: 'number' },
                    autoReplace: { type: 'boolean' },
                    dispatchScrub: { type: 'boolean' },
                    scrubDurableRequests: { type: 'boolean' },
                    recoverOn400: { type: 'boolean' },
                    aggressive: { type: 'boolean' },
                    stripEmojiOn400: { type: 'boolean' },
                    notifyReplaced: { type: 'boolean' },
                    fixLoneSurrogates: { type: 'boolean' },
                    wellFormedFixes: { type: 'number' },
                    armedRetries: { type: 'number' },
                    ingestMessages: { type: 'number' },
                    ingestToolResults: { type: 'number' },
                    dispatchScrubs: { type: 'number' },
                    dispatchLast: { type: 'number' },
                    dispatchCharges: { type: 'number' },
                    recoveries: { type: 'number' },
                    last400: { type: 'string' },
                    ruleHits: {
                        type: 'array',
                        items: {
                            type: 'object', additionalProperties: false,
                            properties: {
                                n: { type: 'number' },
                                scope: { type: 'string' },
                                count: { type: 'number' },
                                lastAgoS: { type: 'number' },
                            },
                        },
                    },
                    warningList: { type: 'array', items: { type: 'string' } },
                    record400: { type: 'boolean' },
                    records400Path: { type: 'string' },
                    records400Count: { type: 'number' },
                    records400: {
                        type: 'array',
                        items: {
                            type: 'object', additionalProperties: false,
                            properties: {
                                ts: { type: 'string' },
                                sessionId: { type: 'string' },
                                turn: { type: 'number' },
                                step: { type: 'number' },
                                provider: { type: 'string' },
                                model: { type: 'string' },
                                status: { type: 'number' },
                                code: { type: 'string' },
                                requestBytes: { type: 'number' },
                                messageCount: { type: 'number' },
                                suspiciousCodepoints: { type: 'array', items: { type: 'string' } },
                                matchedRules: { type: 'array', items: { type: 'number' } },
                                offset: { type: 'number' },
                                requestCached: { type: 'boolean' },
                            },
                        },
                    },
                },
            },
            render: (_a, v) => [{
                    type: 'text',
                    text: 'dsh-sensitive-replace v' + v.version + '：' + (v.enabled ? '启用' : '禁用')
                        + '｜规则 全局' + v.rulesGlobal + '/来源' + v.rulesProviders + ' 组'
                        + '｜屏蔽表 ' + (v.blocklistExists ? '存在' : '缺失（未建表）')
                        + '｜进上下文清洗 ' + (v.ingestMessages + v.ingestToolResults) + ' 次'
                        + '｜出网前清洗 ' + v.dispatchScrubs + ' 次（累计替换 ' + v.dispatchCharges + ' 处，最近 ' + v.dispatchLast + ' 处'
                        + (v.dispatchScrub ? (v.scrubDurableRequests ? '；含日志重建请求' : '；仅手搓请求') : '；关') + '）'
                        + '｜规则命中 ' + (v.ruleHits.length === 0 ? '暂无' : v.ruleHits.slice(0, 6).map((h) => '#' + (h.n || '-') + 'x' + h.count).join(' ') + (v.ruleHits.length > 6 ? ' …共' + v.ruleHits.length + '条' : ''))
                        + (v.warningList.length > 0 ? '｜⚠ 屏蔽表警告 ' + v.warningList.length + ' 条' : '')
                        + (v.armedRetries > 0 ? '｜待重试的加硬标记 ' + v.armedRetries + ' 个' : '')
                        + (v.wellFormedFixes > 0 ? '｜孤立代理已修 ' + v.wellFormedFixes + ' 处' : '')
                        + (v.notifyReplaced === false ? '｜替换说明 关' : '')
                        + (v.recoveries > 0 ? '｜400 自动恢复 ' + v.recoveries + ' 次（最近 ' + v.last400 + '）' : '')
                        + ((v.records400Count ?? 0) > 0 ? '｜400 记录 ' + v.records400Count + ' 条（最近偏移 ' + v.records400[v.records400.length - 1].offset + '）' : '')
                        + (v.parseError ? '｜⚠ ' + v.parseError : ''),
                }],
        },
        async execute() {
            const bl = currentBlocklist();
            return {
                ok: true,
                version: PLUGIN_VERSION,
                enabled: config.enabled,
                blocklistPath,
                blocklistExists: bl.exists === true,
                rulesGlobal: bl.global.length,
                rulesProviders: Object.keys(bl.byProvider).length,
                warnings: bl.warnings?.length ?? 0,
                warningList: [...(bl.warnings ?? [])].map((w) => redactRules(w, bl)),
                ruleHits: ruleHitReport(),
                ...records400Status(),
                autoReplace: config.autoReplace,
                dispatchScrub: config.dispatchScrub,
                scrubDurableRequests: config.scrubDurableRequests,
                recoverOn400: config.recoverOn400,
                stripEmojiOn400: config.stripEmojiOn400 === true,
                notifyReplaced: config.notifyReplaced !== false,
                fixLoneSurrogates: config.fixLoneSurrogates !== false,
                wellFormedFixes: stats.wellFormedFixes,
                aggressive: armedCount > 0,
                armedRetries: armedCount,
                ingestMessages: stats.ingestMessages,
                ingestToolResults: stats.ingestToolResults,
                dispatchScrubs: stats.dispatchScrubs,
                dispatchLast: stats.dispatchLast,
                dispatchCharges: stats.dispatchCharges,
                recoveries: stats.recoveries,
                last400: stats.last400,
                ...(bl.parseError === undefined ? {} : { parseError: safeParseError(bl.parseError) }),
            };
        },
    }));
    // ---------- 自动面 · 进上下文（v0.4.1）----------
    if (config.enabled && config.autoReplace) {
        // 路由追踪：agent/request 瀑布返回最终调用配置（只读观察，原样返回）
        ctx.on('agent/request', async (payload, next) => {
            const call = await next();
            try {
                const key = agentKey(payload?.agent);
                if (key !== undefined) {
                    routes.set(key, {
                        provider: call.provider,
                        ...(typeof call.model === 'string' ? { model: call.model } : {}),
                    });
                }
            }
            catch { /* 追踪失败绝不影响请求 */ }
            return call;
        });
        // 会话退场时清掉路由缓存，避免长进程里累积
        ctx.on('agent/disposed', (payload) => {
            const key = agentKey(payload?.agent);
            if (key !== undefined)
                routes.delete(key);
        });
        // 1) 用户/插件消息进入步骤前清洗（命中内容不会进入会话日志）
        ctx.on('agent/pre-step', async (payload, next) => {
            const decision = await next();
            try {
                if (decision.kind !== 'enter')
                    return decision;
                const { rules, provider, model, routed } = ingestRules(payload.agent);
                if (rules.length === 0)
                    return decision;
                let total = 0;
                let changed = false;
                const messages = decision.messages.map((m) => {
                    const r = replaceMessageCopy(m, rules, config.replaceWith, { sink: countHit });
                    if (r.count > 0) {
                        total += r.count;
                        changed = true;
                    }
                    return r.message;
                });
                if (!changed)
                    return decision;
                stats.ingestMessages += total;
                logger.warn('消息进入上下文前替换 ' + total + ' 处命中字符（provider=' + (provider ?? '未知，只套 global') + (model === undefined ? '' : ' model=' + model) + (routed ? '' : '；路由未定，仅 global 规则') + '）');
                return { ...decision, messages };
            }
            catch (err) {
                logger.error('sensitive-replace pre-step 清洗失败（本次跳过，原文进入上下文）: ' + String(err));
                return decision;
            }
        });
        // 2) 工具结果落入日志前清洗（网页抓取/搜索/读文件/命令输出等外部文本）
        ctx.on('tools/post-execute', async (exec, result, next) => {
            const decision = await next();
            try {
                if (decision.kind !== 'accept')
                    return decision;
                // 替换 value 的形态会由注册表自行重渲染 content，此处不能再改 content
                if (Object.hasOwn(decision, 'value'))
                    return decision;
                const accepted = decision;
                const source = Array.isArray(accepted.content) ? accepted.content : result?.content;
                if (!Array.isArray(source))
                    return decision;
                const { rules, provider, model, routed } = ingestRules(exec.agent);
                if (rules.length === 0)
                    return decision;
                const r = replaceBlocksCopy(source, rules, config.replaceWith, { sink: countHit });
                if (r.count === 0)
                    return decision;
                stats.ingestToolResults += r.count;
                logger.warn('工具结果进入上下文前替换 ' + r.count + ' 处命中字符（tool=' + exec.name + ' provider=' + (provider ?? '未知，只套 global') + (model === undefined ? '' : ' model=' + model) + (routed ? '' : '；路由未定，仅 global 规则') + '）');
                return { ...accepted, content: r.blocks };
            }
            catch (err) {
                logger.error('sensitive-replace post-execute 清洗失败（本次跳过，原文进入上下文）: ' + String(err));
                return decision;
            }
        });
    }
    // ---------- 自动面 · 出网前（v0.5.0 / v0.6.0 对齐 rc2）----------
    if (config.enabled && (config.dispatchScrub || config.detectUnfiltered)) {
        /** 我们自己重发的副本，避免再次进入清洗分支（防递归） */
        const redispatched = new WeakSet();
        /** 适配器边界降级的提示只记一次，避免每次命中都刷屏 */
        let boundaryFallbackWarned = false;
        /**
         * 把清洗后的请求续到适配器边界。
         *
         * rc2 起 dsh-llm 把 `adapterStream` / `streamWithRegistration` 标为 private
         * （运行时仍在），公开入口只剩 `stream()`，而 `stream()` 会重新进入
         * `llm/stream` 瀑布，让其它监听器（标题观察、检查点 flush…）对同一次调用
         * 重复观察。所以优先直连适配器边界；不可用时退回 `stream()`，由上面的
         * WeakSet 防递归。两条路径都不会改写原请求（它对 loop 请求是深冻结的）。
         */
        const continueToAdapter = (llm, cleaned) => {
            if (typeof llm.adapterStream === 'function')
                return llm.adapterStream(cleaned, undefined);
            if (!boundaryFallbackWarned) {
                boundaryFallbackWarned = true;
                logger.warn('llm.adapterStream 不可用 → 退回 llm.stream()：会重新进入 llm/stream 瀑布，其它监听器可能重复观察本次调用');
            }
            return llm.stream(cleaned);
        };
        ctx.on('llm/stream', (options, next) => {
            rememberOutbound(options, options);
            try {
                const bl = currentBlocklist();
                // v0.7.5：well-formed 兜底 —— 先修字节，再谈规则。
                // 孤立代理项不会命中任何屏蔽词规则（文本上它就是 `\ud83d` 六个字符，合法），
                // 只有 JSON 解码之后才显现；provider 会因此把**整条请求**判成非法 JSON 并 400。
                let incoming = options;
                if (config.fixLoneSurrogates !== false) {
                    const fixed = fixLoneSurrogates(options);
                    if (fixed.count > 0) {
                        incoming = fixed.options;
                        redispatched.add(incoming);
                        stats.wellFormedFixes += fixed.count;
                        logger.warn('出网前发现 ' + fixed.count + ' 处孤立代理项（半个 UTF-16 代理对）→ 已替换为 U+FFFD；'
                            + '不修的话 provider 会把整条请求判成非法 JSON（2026-11-11 实测：unexpected end of hex escape）'
                            + ' provider=' + options.provider + ' model=' + options.model);
                    }
                }
                const signal = incoming.signal;
                const aggressive = config.stripEmojiOn400 === true && signal !== undefined && armedAggressive.has(signal);
                if (aggressive) {
                    armedAggressive.delete(signal);
                    armedCount = Math.max(0, armedCount - 1);
                }
                const rules = rulesFor(bl, incoming.provider, incoming.model);
                const effective = aggressive ? [...rules, AGGRESSIVE_RULE] : rules;
                // rc2 起，带 sessionId 的请求是「由会话日志纯函数重建」的请求：
                // dsh-agent-loop 的 log-reconstruction 不变量声明这类请求的监听器
                // 只读不改写。dispatchScrub 是刻意的应急网——把清洗后的副本直送适配器
                // 边界，让本次出网内容与日志暂时不一致（这正是屏蔽的本意）。要严格守约
                // 就设 config.scrubDurableRequests=false，只保留只读扫描告警。
                const durable = incoming.sessionId !== undefined;
                if (effective.length > 0 && config.dispatchScrub && (config.scrubDurableRequests || !durable) && !redispatched.has(incoming)) {
                    const scrub = scrubRequest(incoming, effective, config.replaceWith, countHit);
                    if (scrub.count > 0) {
                        redispatched.add(scrub.options);
                        stats.dispatchScrubs += 1;
                        stats.dispatchLast = scrub.count;
                        stats.dispatchCharges += scrub.count;
                        logger.warn('请求出网前替换 ' + scrub.count + ' 处（含历史消息 / tool-call 参数）'
                            + (aggressive ? '，本次为 400 之后的那一次加硬重试（额外剥离 emoji/符号）' : '')
                            + (durable ? '，日志重建请求：本次为绕过重建校验的应急改写' : '')
                            + ' provider=' + incoming.provider + ' model=' + incoming.model);
                        const llm = ctx.get('llm');
                        if (llm === undefined)
                            return next();
                        const outbound = config.notifyReplaced === false
                            ? scrub.options
                            : appendReplacementNotice(scrub.options, scrub.count, config.replaceWith);
                        rememberOutbound(options, outbound);
                        return continueToAdapter(llm, outbound);
                    }
                }
                if (incoming !== options) {
                    // 只修了字节、没命中任何屏蔽词：把修好的副本送出去
                    const llm = ctx.get('llm');
                    if (llm === undefined)
                        return next();
                    rememberOutbound(options, incoming);
                    return continueToAdapter(llm, incoming);
                }
                if (effective.length === 0)
                    return next();
                if (config.detectUnfiltered) {
                    const n = scanOptions(incoming, effective);
                    if (n > 0) {
                        logger.warn('出网前仍有 ' + n + ' 处命中屏蔽词未被替换（provider=' + incoming.provider + ' model=' + incoming.model + '）：这些内容进入上下文时未被清洗，或来自历史日志 / 模型自身输出');
                    }
                }
            }
            catch (err) {
                logger.error('sensitive-replace 出网前清洗失败（按原请求发送）: ' + String(err));
            }
            return next();
        });
    }
    // ---------- 4.1 400 记录（v0.8.0）----------
    const record400On = config.enabled !== false && config.record400 !== false;
    // 缺省路径跟屏蔽表走：屏蔽表在 $DSH_HOME 下时就是 $DSH_HOME/sensitive-replace/；
    // 屏蔽表被 blocklistPath 指到别处时，记录放在它旁边的 sensitive-replace/ 目录，免得写进别的 DSH_HOME。
    const rec400Path = config.record400Path || join(dirname(blocklistPath), 'sensitive-replace', '400-records.jsonl');
    const rec400Keep = Number.isFinite(config.record400Keep) && config.record400Keep >= 1 ? Math.floor(config.record400Keep) : DEFAULT_KEEP;
    /** 最近一次出网请求，按 signal 认人（llm/stream 的 options.signal 与 request-error 的 payload.signal 是同一个对象） */
    const outboundBySignal = new WeakMap();
    /** 没有 signal 时的兜底：按 sessionId 记最近一次 */
    const outboundBySession = new Map();
    let outboundLast = null;
    const OUTBOUND_SESSION_CAP = 64;
    function rememberOutbound(original, sent) {
        if (!record400On)
            return;
        try {
            const entry = { original, sent: sent ?? original, at: Date.now() };
            const sig = original?.signal ?? sent?.signal;
            if (sig !== undefined && sig !== null && (typeof sig === 'object' || typeof sig === 'function'))
                outboundBySignal.set(sig, entry);
            const sid = original?.sessionId ?? sent?.sessionId;
            if (sid !== undefined && sid !== null) {
                outboundBySession.delete(String(sid));
                outboundBySession.set(String(sid), entry);
                while (outboundBySession.size > OUTBOUND_SESSION_CAP)
                    outboundBySession.delete(outboundBySession.keys().next().value);
            }
            outboundLast = entry;
        }
        catch { /* 记录失败绝不影响请求 */ }
    }
    // 出网请求的缓存放在已有的 llm/stream 清洗监听器开头（不另注册监听器，免得改变监听器顺序）；
    // 清洗监听器没注册时（dispatchScrub 与 detectUnfiltered 都关），下面补一个只记录的监听器。
    const streamHookRegistered = !!(config.enabled && (config.dispatchScrub || config.detectUnfiltered));
    if (record400On && !streamHookRegistered) {
        ctx.on('llm/stream', (options, next) => {
            rememberOutbound(options, options);
            return next();
        });
    }
    function isRejection(failure) {
        return failure?.status === 400 || failure?.code === 'INVALID_REQUEST';
    }
    function writeRejectionRecord(payload) {
        const failure = payload?.failure ?? {};
        const agent = payload?.agent;
        const sessionId = agent?.session?.id ?? agent?.id ?? null;
        let entry;
        if (payload?.signal !== undefined && payload?.signal !== null)
            entry = outboundBySignal.get(payload.signal);
        if (entry === undefined && sessionId !== null)
            entry = outboundBySession.get(String(sessionId));
        const sent = entry?.sent;
        const original = entry?.original;
        const bl = currentBlocklist();
        const strings = sent ? collectStrings({ messages: sent.messages, system: sent.system, tools: sent.tools }) : [];
        const suspicious = suspiciousCodepoints(strings.join('\n'));
        // 命中的规则编号：看清洗前的原请求（清洗后规则已被替换掉，看不出原来命中了什么）
        const matched = original ? matchedRuleNumbers(original, bl) : [];
        const snap = sent ? snapshotRequest({ provider: sent.provider, model: sent.model, system: sent.system, messages: sent.messages, tools: sent.tools }) : null;
        const record = {
            ts: new Date().toISOString(),
            sessionId: sessionId !== null ? String(sessionId) : (sent?.sessionId !== undefined ? String(sent.sessionId) : null),
            turn: typeof payload?.turn === 'number' ? payload.turn : null,
            step: typeof payload?.step === 'number' ? payload.step : null,
            provider: payload?.provider ?? sent?.provider ?? null,
            model: sent?.model ?? null,
            status: typeof failure.status === 'number' ? failure.status : null,
            code: failure.code !== undefined ? String(failure.code) : null,
            errorMessage: typeof failure.message === 'string' ? failure.message : null,
            requestBytes: snap === null ? null : Buffer.byteLength(snap),
            messageCount: Array.isArray(sent?.messages) ? sent.messages.length : null,
            suspiciousCodepoints: suspicious,
            matchedRules: matched,
            requestCached: entry !== undefined,
            request: snap === null ? null : JSON.parse(snap),
        };
        if (original && sent && original !== sent) {
            const before = snapshotRequest({ messages: original.messages, system: original.system });
            if (before !== null)
                record.requestBeforeScrub = JSON.parse(before);
        }
        const r = appendRecord(rec400Path, record, rec400Keep);
        if (!r.ok) {
            logger.warn('400 记录写入失败（不影响请求）: ' + r.error);
            return null;
        }
        return r.offset;
    }
    function records400Status() {
        if (!record400On)
            return { record400: false, records400Path: rec400Path, records400Count: 0, records400: [] };
        const recs = readRecords(rec400Path);
        const idx = recs.slice(-20).map((rec) => {
            const i = recordIndex(rec);
            const out = {};
            for (const [k, v] of Object.entries(i)) {
                if (v === null || v === undefined)
                    continue;
                // 索引里的字符串也过一遍规则脱敏，防止 sessionId / provider 之类意外带上字形
                out[k] = typeof v === 'string' ? redactRules(v, currentBlocklist()) : v;
            }
            return out;
        });
        return { record400: true, records400Path: rec400Path, records400Count: recs.length, records400: idx };
    }

    // ---------- 400 自动恢复（v0.5.0）----------
    if (config.enabled && config.recoverOn400) {
        ctx.on('agent/request-error', async (payload, next) => {
            try {
                const failure = payload?.failure;
                const is400 = failure?.status === 400 || failure?.code === 'INVALID_REQUEST';
                if (!is400)
                    return next();
                if (record400On) {
                    try {
                        const offset = writeRejectionRecord(payload);
                        if (offset !== null)
                            logger.warn('上游拒收（' + (failure?.code ?? failure?.status ?? '?') + '）：已写入本机 400 记录，偏移 ' + offset + '；原文只在本机文件 ' + rec400Path + ' 里看');
                    }
                    catch (recErr) {
                        logger.error('sensitive-replace 400 记录失败（不影响请求）: ' + String(recErr));
                    }
                }
                stats.last400 = String(failure?.code ?? '400');
                // 值不值得重试看三件事：开没开加硬、这次 400 像不像内容风控、窗口内还有没有配额。
                // 没有 error.message 的 400（`INVALID_REQUEST` 请求体被拒那种）剥 emoji 救不了，
                // 重发只是把同一份请求再打一遍（2026-11-11 实测：那个会话连吃三次同样的 400）。
                const providerMessage = typeof failure?.message === 'string' ? failure.message : '';
                if (config.stripEmojiOn400 !== true) {
                    logger.warn('模型返回 400（' + (failure?.code ?? '?') + (failure?.message ? '：' + failure.message : '')
                        + '）：stripEmojiOn400 已关，不重试；若属内容风控，把触发内容加进屏蔽表后重发');
                    return next();
                }
                if (providerMessage.length === 0) {
                    logger.warn('模型返回 400（' + (failure?.code ?? '?') + '）：响应里没有 error.message，'
                        + '多半是请求体被拒而不是内容风控 ⇒ 加硬重试救不了，不重试');
                    return next();
                }
                const now = Date.now();
                recoveryTimes = recoveryTimes.filter((t) => now - t < RECOVERY_WINDOW_MS);
                if (recoveryTimes.length >= config.maxRecoveries) {
                    logger.warn('400 自动恢复已达上限（' + config.maxRecoveries + ' 次 / 10 分钟），本次不重试；把触发内容加进屏蔽表后重发即可');
                    return next();
                }
                const signal = payload?.signal;
                if (signal === undefined) {
                    logger.warn('400 之后想加硬重试，但载荷里没有 signal（没法给这一次请求打标）⇒ 不重试');
                    return next();
                }
                recoveryTimes.push(now);
                armedAggressive.add(signal);
                armedCount += 1;
                stats.recoveries += 1;
                logger.warn('模型返回 400（' + (failure?.code ?? '?') + (failure?.message ? '：' + failure.message : '')
                    + '）→ 只给这一次请求打上加硬标记（额外剥离 emoji/符号）并重试，其它会话不受影响');
                return { kind: 'retry' };
            }
            catch (err) {
                logger.error('sensitive-replace 400 恢复失败: ' + String(err));
                return next();
            }
        });
    }
    // 记录监听器注册在 400 恢复监听器之后：已有测试按注册顺序取第一个 request-error 监听器
    if (record400On && !(config.enabled && config.recoverOn400)) {
        ctx.on('agent/request-error', async (payload, next) => {
            try {
                if (isRejection(payload?.failure)) {
                    const offset = writeRejectionRecord(payload);
                    if (offset !== null)
                        logger.warn('上游拒收（' + (payload.failure?.code ?? payload.failure?.status ?? '?') + '）：已写入本机 400 记录，偏移 ' + offset + '；原文只在本机文件 ' + rec400Path + ' 里看');
                }
            }
            catch (err) {
                logger.error('sensitive-replace 400 记录失败（不影响请求）: ' + String(err));
            }
            return next();
        });
    }
    // ---------- 4.2 / 4.3 屏蔽表编辑器宿主接口（v0.8.0）----------
    // webServer 只在声明了 inject 的插件里可见；这里不把 webServer 加进本插件的 inject（否则没有
    // webServer 的 headless profile 会一直等它），改用 ctx.inject 子上下文：有 webServer 才注册，没有就跳过。
    const registerEditorOn = (wctx) => {
        try {
            const webServer = wctx.webServer;
            const dispose = registerEditorRoutes(webServer, {
                blocklistPath,
                parseBlocklist,
                decodeEscapes,
                ruleIndex,
                ruleHitReport,
                redact: redactRules,
                safeParseError,
                records: () => records400Status().records400,
                afterSave: () => { currentBlocklist(); },
            });
            if (typeof dispose === 'function')
                wctx.effect(() => dispose);
            logger.info('屏蔽表编辑器接口就绪: ' + GUI_PREFIX);
        }
        catch (err) {
            logger.warn('屏蔽表编辑器接口注册失败（插件其余功能不受影响）: ' + String(err?.code ?? err));
        }
    };
    let directWeb;
    try { directWeb = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined; } catch { directWeb = undefined; }
    if (config.editorGui !== false && directWeb?.register) {
        registerEditorOn({ webServer: directWeb, effect: (fn) => ctx.effect(fn) });
    }
    else if (config.editorGui !== false && typeof ctx.inject === 'function') {
        try {
            ctx.inject(['webServer'], (wctx) => registerEditorOn(wctx));
        }
        catch (err) {
            logger.warn('屏蔽表编辑器接口注册失败（插件其余功能不受影响）: ' + String(err?.code ?? err));
        }
    }
    ctx.effect(() => {
        // v0.7.1：首次启动发现屏蔽表不存在 → 建一张空表模板（不覆盖、失败不抛）
        let createdNote = '';
        if (config.createBlocklistIfMissing !== false) {
            const r = ensureBlocklist(blocklistPath);
            if (r.created) {
                createdNote = '；已自动创建空表模板，把要屏蔽的字符填进去即生效';
                logger.info('屏蔽表不存在 → 已创建空表模板: ' + blocklistPath);
            }
            else if (r.reason !== 'exists') {
                logger.warn('屏蔽表不存在且自动创建失败（' + r.reason + '）: ' + blocklistPath + '；自动面空转，请手动创建该文件');
            }
        }
        const bl = currentBlocklist();
        const note = !bl.exists ? '（屏蔽表不存在，自动面空转：' + blocklistPath + '）' + createdNote : bl.parseError ? '⚠ ' + bl.parseError + '（自动面空转，请修文档）' : '规则 全局' + bl.global.length + ' / 来源 ' + Object.keys(bl.byProvider).length + ' 组' + (bl.warnings && bl.warnings.length ? '；⚠ ' + bl.warnings.length + ' 条屏蔽表警告（逐条见上）' : '');
        logger.info('ready autoReplace=' + (config.enabled && config.autoReplace)
            + ' dispatchScrub=' + (config.enabled && config.dispatchScrub)
            + ' detectUnfiltered=' + (config.enabled && config.detectUnfiltered)
            + ' recoverOn400=' + (config.enabled && config.recoverOn400) + ' ' + note);
        return () => { };
    });
}
