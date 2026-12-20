// dsh-sensitive-replace 0.8.0 —— 屏蔽表编辑器的数据层（纯函数，宿主与测试共用）
//
// 1. GUI 传输不出现屏蔽词字形：宿主 ↔ 浏览器之间，所有来自屏蔽表的文本（规则、provider id、模型名）
//    一律用「码位转义形态」：反斜杠写成 \\\\，非 ASCII 与控制字符写成 \\u{XXXX}。只传 ASCII。
// 2. 保存不整体 dump YAML（会丢注释），而是按行做最小改动：只改动过的条目行和增删的行，
//    其余行（注释、空行）原样保留。YAML 锚点/别名（&name / *name）共享同一份列表时，
//    改动到这份共享列表就把别名展开成各自独立的列表，避免改一处连带改另一处。
// 3. 校验用插件自己的 parseBlocklist（与运行时同一份逻辑）。
import yaml from 'js-yaml';

/** 文本 → 传输形态（只含 ASCII，可逆） */
export function encodeForTransport(s) {
    let out = '';
    for (const ch of String(s)) {
        const cp = ch.codePointAt(0);
        if (ch === '\\')
            out += '\\\\';
        else if (cp < 0x20 || cp > 0x7e)
            out += '\\u{' + cp.toString(16).toUpperCase() + '}';
        else
            out += ch;
    }
    return out;
}
/** 传输形态 → 文本（encodeForTransport 的逆） */
export function decodeTransport(s) {
    const str = String(s);
    let out = '';
    for (let i = 0; i < str.length; i++) {
        if (str[i] !== '\\') {
            out += str[i];
            continue;
        }
        const next = str[i + 1];
        if (next === '\\') {
            out += '\\';
            i++;
            continue;
        }
        const m = /^\\u\{([0-9a-fA-F]{1,6})\}/.exec(str.slice(i)) ?? /^\\u([0-9a-fA-F]{4})/.exec(str.slice(i));
        if (m) {
            const cp = parseInt(m[1], 16);
            if (cp <= 0x10ffff) {
                out += String.fromCodePoint(cp);
                i += m[0].length - 1;
                continue;
            }
        }
        out += '\\';
    }
    return out;
}
/** 条目类型：re: 开头＝正则；含 \\u 转义＝码位写法；其余＝字面量 */
export function ruleKind(text) {
    const s = String(text);
    if (s.startsWith('re:'))
        return 'regex';
    if (/\\u\{?[0-9a-fA-F]/.test(s))
        return 'codepoint';
    return 'literal';
}
export function cpLabel(cp) {
    return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
}

const indentOf = (line) => /^[ ]*/.exec(line)[0].length;
const isBlankOrComment = (line) => /^\s*(#.*)?$/.test(line);
const isSeqItem = (line) => {
    const t = line.slice(indentOf(line));
    return t === '-' || t.startsWith('- ');
};
function stripComment(s) {
    let q = null;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q) {
            if (c === q) {
                if (q === "'" && s[i + 1] === "'") { i++; continue; }
                q = null;
            }
            continue;
        }
        if ((c === '"' || c === "'") )
            q = c;
        else if (c === '#' && (i === 0 || /\s/.test(s[i - 1])))
            return s.slice(0, i);
    }
    return s;
}
function unquoteKey(k) {
    const s = k.trim();
    if (s.length >= 2 && s[0] === "'" && s.at(-1) === "'")
        return s.slice(1, -1).replaceAll("''", "'");
    if (s.length >= 2 && s[0] === '"' && s.at(-1) === '"') {
        try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    return s;
}
/** 解析 `key: rest`；不是键行返回 null */
function keyLine(line) {
    const body = stripComment(line.slice(indentOf(line))).trimEnd();
    let q = null;
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (q) {
            if (c === q) {
                if (q === "'" && body[i + 1] === "'") { i++; continue; }
                q = null;
            }
            continue;
        }
        if ((c === '"' || c === "'") && i === 0) { q = c; continue; }
        if (c === ':' && (i + 1 === body.length || /\s/.test(body[i + 1])))
            return { key: unquoteKey(body.slice(0, i)), rest: body.slice(i + 1).trim() };
    }
    return null;
}
export const yamlQuote = (s) => "'" + String(s).replaceAll("'", "''") + "'";
const yamlKey = (s) => (/^[A-Za-z0-9_.\-]+$/.test(s) && !/^(null|true|false|yes|no|on|off|~)$/i.test(s) ? s : yamlQuote(s));
/** 拆出值位置上的 YAML 锚点（&name）、别名（*name）与其余写法 */
function valueShape(rest) {
    let r = String(rest).trim();
    let anchor = null;
    const am = /^&([^\s\[\]{},]+)(?:\s+([\s\S]*))?$/.exec(r);
    if (am) { anchor = am[1]; r = (am[2] ?? '').trim(); }
    const al = /^\*([^\s\[\]{},]+)\s*$/.exec(r);
    if (al) return { anchor, alias: al[1], rest: '' };
    return { anchor, alias: null, rest: r };
}
/** 行尾注释（含前面的空白）；没有则返回空串 */
function tailComment(line) {
    return line.slice(stripComment(line).length);
}

/**
 * 扫描屏蔽表，定位每个列表位置。scope 名与 ruleIndex 的 scope 一致：
 *   global / providers.<id> / providers.<id>/models.<model>
 * 每个 scope：{ kind: 'seq'|'flow'|'alias'|'empty'|'missing'|'unsupported', items:[{line, raw}], keyLine, keyIndent, itemIndent }
 * 另记录结构锚点，供新增 provider / model 时插入。
 */
export function scanBlocklistLines(text) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const L = text.split(eol);
    const res = { editable: true, reasons: [], scopes: new Map(), anchors: new Map(), lines: L, eol, providers: new Map(), top: [] };
    const fail = (why) => { res.editable = false; res.reasons.push(why); };
    const nextContent = (from, to) => {
        for (let j = from; j < to; j++)
            if (!isBlankOrComment(L[j]))
                return j;
        return -1;
    };
    const blockEnd = (start, parentIndent) => {
        for (let j = start + 1; j < L.length; j++) {
            if (isBlankOrComment(L[j]))
                continue;
            if (indentOf(L[j]) <= parentIndent)
                return j;
        }
        return L.length;
    };
    /** 块内最后一个非空非注释行 */
    const lastContent = (start, end) => {
        let last = start;
        for (let j = start + 1; j < end; j++)
            if (!isBlankOrComment(L[j]))
                last = j;
        return last;
    };
    for (let i = 0; i < L.length; i++) {
        if (isBlankOrComment(L[i]) || indentOf(L[i]) !== 0)
            continue;
        if (/^(---|\.\.\.)/.test(L[i])) { fail('文档含 --- / ... 分隔符'); continue; }
        const k = keyLine(L[i]);
        if (!k) { fail('顶层不是块状映射'); continue; }
        res.top.push({ ...k, line: i });
    }
    /** 读取 keyLn 下面的块序列 */
    const readSeq = (keyLn, end) => {
        const items = [];
        let itemIndent = null;
        for (let j = keyLn + 1; j < end; j++) {
            const line = L[j];
            if (isBlankOrComment(line))
                continue;
            if (!isSeqItem(line))
                return null;
            const ind = indentOf(line);
            if (itemIndent === null)
                itemIndent = ind;
            if (ind !== itemIndent)
                return null;
            const t = line.slice(ind);
            const raw = stripComment(t === '-' ? '' : t.slice(2)).trim();
            if (/^[|>&*]/.test(raw) || raw === '')
                return null;
            items.push({ line: j, raw });
        }
        return { items, itemIndent };
    };
    const addListScope = (scope, keyInfo, end, extra = {}) => {
        const base = { scope, items: [], keyLine: keyInfo.line, keyIndent: indentOf(L[keyInfo.line]), end, ...extra };
        const shape = valueShape(keyInfo.rest);
        if (shape.alias) {
            res.scopes.set(scope, { ...base, kind: 'alias', alias: shape.alias });
            return;
        }
        const rest = shape.rest;
        const put = (sc) => {
            if (shape.anchor) {
                sc.anchor = shape.anchor;
                res.anchors.set(shape.anchor, scope);
            }
            res.scopes.set(scope, sc);
        };
        if (rest === '') {
            if (nextContent(keyInfo.line + 1, end) === -1) {
                put({ ...base, kind: 'empty' });
                return;
            }
            const seq = readSeq(keyInfo.line, end);
            if (seq === null) {
                fail(scope + ' 不是块状列表');
                res.scopes.set(scope, { ...base, kind: 'unsupported' });
                return;
            }
            put({ ...base, kind: 'seq', items: seq.items, itemIndent: seq.itemIndent });
            return;
        }
        if (rest === '[]' || rest === 'null' || rest === '~') {
            put({ ...base, kind: 'empty', inline: rest });
            return;
        }
        if (rest.startsWith('[')) {
            // 流式列表 `[ 'a', 'b' ]`：条目都在键行上。改动时整行换成块状列表。
            try {
                const v = yaml.load(stripComment(rest));
                if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
                    put({ ...base, kind: 'flow', flowItems: v, inline: rest });
                    return;
                }
            }
            catch { /* 落到下面的不支持 */ }
        }
        fail(scope + ' 使用了流式写法或锚点');
        res.scopes.set(scope, { ...base, kind: 'unsupported' });
    };

    const g = res.top.find((t) => t.key === 'global');
    if (g)
        addListScope('global', g, blockEnd(g.line, 0));
    else
        res.scopes.set('global', { scope: 'global', kind: 'missing', items: [] });
    res.lastTopLine = res.top.length ? lastContent(res.top[res.top.length - 1].line, blockEnd(res.top[res.top.length - 1].line, 0)) : lastContent(-1, L.length);

    const p = res.top.find((t) => t.key === 'providers');
    if (!p) {
        res.providersMissing = true;
        return res;
    }
    res.providersLine = p.line;
    if (p.rest !== '') {
        if (p.rest === '{}' || p.rest === 'null' || p.rest === '~') {
            res.providersInlineEmpty = true;
            return res;
        }
        fail('providers 使用了流式写法');
        return res;
    }
    const pEnd = blockEnd(p.line, 0);
    res.providersEnd = pEnd;
    const firstProv = nextContent(p.line + 1, pEnd);
    if (firstProv === -1) {
        res.providersBlockEmpty = true;
        return res;
    }
    const provIndent = indentOf(L[firstProv]);
    res.provIndent = provIndent;
    const provKeys = [];
    for (let j = p.line + 1; j < pEnd; j++) {
        if (isBlankOrComment(L[j]) || indentOf(L[j]) !== provIndent)
            continue;
        if (isSeqItem(L[j])) { fail('providers 是列表'); return res; }
        const k = keyLine(L[j]);
        if (!k) { fail('providers 下有无法识别的行'); return res; }
        provKeys.push({ ...k, line: j });
    }
    for (const pk of provKeys) {
        const id = pk.key.toLowerCase();
        const end = blockEnd(pk.line, provIndent);
        const pinfo = { id, key: pk.key, line: pk.line, end, last: lastContent(pk.line, end), indent: provIndent };
        res.providers.set(id, pinfo);
        const scope = 'providers.' + id;
        if (pk.rest !== '') {
            pinfo.legacy = true;
            addListScope(scope, pk, end, { legacy: true });
            continue;
        }
        const firstChild = nextContent(pk.line + 1, end);
        if (firstChild === -1) {
            pinfo.emptyBlock = true;
            res.scopes.set(scope, { scope, kind: 'empty', items: [], keyLine: pk.line, keyIndent: provIndent, end });
            continue;
        }
        if (isSeqItem(L[firstChild])) {
            pinfo.legacy = true;
            addListScope(scope, pk, end, { legacy: true });
            continue;
        }
        const childIndent = indentOf(L[firstChild]);
        pinfo.childIndent = childIndent;
        const subs = [];
        for (let j = pk.line + 1; j < end; j++) {
            if (isBlankOrComment(L[j]) || indentOf(L[j]) !== childIndent)
                continue;
            const k = keyLine(L[j]);
            if (k)
                subs.push({ ...k, line: j });
        }
        const under = subs.find((s) => s.key === '_');
        if (under)
            addListScope(scope, under, blockEnd(under.line, childIndent));
        else
            res.scopes.set(scope, { scope, kind: 'missing', items: [] });
        const models = subs.find((s) => s.key === 'models');
        pinfo.models = new Map();
        if (!models) {
            pinfo.modelsMissing = true;
            continue;
        }
        pinfo.modelsLine = models.line;
        pinfo.modelsIndent = childIndent;
        if (models.rest !== '') {
            if (models.rest === '{}' || models.rest === 'null' || models.rest === '~') { pinfo.modelsInlineEmpty = true; continue; }
            fail(scope + '.models 使用了流式写法');
            continue;
        }
        const mEnd = blockEnd(models.line, childIndent);
        pinfo.modelsEnd = mEnd;
        const firstM = nextContent(models.line + 1, mEnd);
        if (firstM === -1) { pinfo.modelsBlockEmpty = true; continue; }
        const mIndent = indentOf(L[firstM]);
        pinfo.mIndent = mIndent;
        for (let j = models.line + 1; j < mEnd; j++) {
            if (isBlankOrComment(L[j]) || indentOf(L[j]) !== mIndent)
                continue;
            const k = keyLine(L[j]);
            if (!k)
                continue;
            const me = blockEnd(j, mIndent);
            const ms = scope + '/models.' + k.key.toLowerCase();
            pinfo.models.set(k.key.toLowerCase(), { key: k.key, line: j, end: me, last: lastContent(j, me) });
            const mshape = valueShape(k.rest);
            if (!mshape.alias && mshape.rest !== '' && mshape.rest !== '[]' && mshape.rest !== 'null' && mshape.rest !== '~' && !mshape.rest.startsWith('[')) {
                fail(ms + ' 不是块状列表');
                res.scopes.set(ms, { scope: ms, kind: 'unsupported', items: [] });
                continue;
            }
            addListScope(ms, { ...k, line: j }, me);
        }
    }
    return res;
}

// ───────────────────────── 按行最小改动 ─────────────────────────

function decodedScalar(raw) {
    try {
        const v = yaml.load(raw);
        return typeof v === 'string' ? v : null;
    }
    catch {
        return null;
    }
}

/**
 * 把编辑后的结构写回原文。model（文本均为解码后的真实文本）：
 *   { global: [text...], providers: [{ id, base: [...], models: [{ id, rules: [...] }] }] }
 * 返回 { ok: true, text } 或 { ok: false, error }。
 * 只改动有变化的行；删除 provider / model 时删掉它的整块（含块内注释）。
 */
export function applyEditorModel(originalText, model) {
    const scan = scanBlocklistLines(originalText);
    if (!scan.editable)
        return { ok: false, error: '这份屏蔽表的写法没法在编辑器里安全地按行修改（' + scan.reasons.join('；') + '），请直接编辑文件' };
    const L = scan.lines;
    const ops = []; // { at, order, del?: [from,to], ins?: [lines], rep?: text }
    const push = (op) => ops.push(op);
    // 目标 scope → 文本
    const target = new Map();
    target.set('global', (model.global ?? []).map(String));
    const targetProviders = new Map();
    for (const p of model.providers ?? []) {
        const id = String(p.id);
        const lid = id.toLowerCase();
        if (targetProviders.has(lid))
            return { ok: false, error: 'provider id 重复（大小写不敏感）' };
        targetProviders.set(lid, p);
        target.set('providers.' + lid, (p.base ?? []).map(String));
        const seen = new Set();
        for (const m of p.models ?? []) {
            const mid = String(m.id).toLowerCase();
            if (seen.has(mid))
                return { ok: false, error: '同一 provider 下模型键重复（大小写不敏感）' };
            seen.add(mid);
            target.set('providers.' + lid + '/models.' + mid, (m.rules ?? []).map(String));
        }
    }
    const deletedProviders = new Set();
    for (const [lid] of scan.providers)
        if (!targetProviders.has(lid))
            deletedProviders.add(lid);
    // 被整体删除的 provider 的行区间
    const deletedRanges = [];
    for (const lid of deletedProviders) {
        const pi = scan.providers.get(lid);
        deletedRanges.push([pi.line, pi.end]);
    }
    const inDeleted = (line) => deletedRanges.some(([a, b]) => line >= a && line < b);

    const itemIndentFor = (sc) => sc.itemIndent ?? (sc.keyIndent + 2);
    const renderItems = (texts, ind) => texts.map((t) => ' '.repeat(ind) + '- ' + yamlQuote(t));

    // —— YAML 锚点/别名 ——
    // 一个列表被锚点定义、又可能被多个别名共享。只要改动碰到其中任何一处，就把它展开成
    // 各自独立的普通列表（其余各处保持交给它们自己的目标值），否则改锚点会连带改别名。
    const anchorScopeOf = (aliasName) => {
        for (const [s, sc] of scan.scopes)
            if (sc.anchor === aliasName) return s;
        return null;
    };
    const resolvedOf = (scope, seen = new Set()) => {
        const sc = scan.scopes.get(scope);
        if (!sc || seen.has(scope)) return undefined;
        seen.add(scope);
        if (sc.kind === 'alias') {
            const a = anchorScopeOf(sc.alias);
            return a ? resolvedOf(a, seen) : undefined;
        }
        if (sc.kind === 'seq') {
            const vals = sc.items.map((it) => decodedScalar(it.raw));
            return vals.some((v) => v === null) ? undefined : vals;
        }
        if (sc.kind === 'flow') return sc.flowItems.map(String);
        if (sc.kind === 'empty') return [];
        return undefined;
    };
    const scopeGone = (scope) => !target.has(scope);
    let materializeLinks = false;
    for (const [scope, sc] of scan.scopes) {
        if (!(sc.kind === 'alias' || sc.anchor)) continue;
        if (scopeGone(scope)) continue;
        const cur = resolvedOf(scope);
        const want = target.get(scope);
        if (want === undefined) continue;
        if (!cur || cur.length !== want.length || cur.some((x, i) => x !== want[i])) {
            materializeLinks = true;
            break;
        }
    }
    // 锚点所在的那一块被删掉、别名还在：别名必须展开成自己的列表，否则会变成悬空引用
    if (!materializeLinks) {
        for (const [scope, sc] of scan.scopes) {
            if (sc.kind !== 'alias' || scopeGone(scope)) continue;
            const a = anchorScopeOf(sc.alias);
            if (a && scopeGone(a)) { materializeLinks = true; break; }
        }
    }

    /** 同一列表内的增删改（LCS 对齐，相同文本视为未改） */
    const diffSeq = (sc, olds, texts) => {
        const a = olds, b = texts;
        const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
        for (let i = a.length - 1; i >= 0; i--)
            for (let j = b.length - 1; j >= 0; j--)
                dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        const ind = itemIndentFor(sc);
        let i = 0, j = 0;
        let anchor = null; // 插入点：上一保留行之后；null 表示列表开头
        let pend = [];
        const flush = () => {
            if (!pend.length)
                return;
            if (anchor === null) {
                if (sc.kind === 'seq')
                    push({ at: sc.items[0].line, order: 0, ins: pend });
                else
                    push({ at: sc.keyLine, order: 2, ins: pend });
            }
            else
                push({ at: anchor, order: 2, ins: pend });
            pend = [];
        };
        while (i < a.length || j < b.length) {
            if (i < a.length && j < b.length && a[i] === b[j]) {
                flush();
                anchor = sc.items[i].line;
                i++; j++;
            }
            else if (i < a.length && j < b.length && dp[i + 1][j] === dp[i][j + 1] && !(i + 1 < a.length && a[i + 1] === b[j]) && !(j + 1 < b.length && a[i] === b[j + 1])) {
                // 一换一：当作修改，保留行尾注释
                flush();
                const line = L[sc.items[i].line];
                const raw = sc.items[i].raw;
                const idx = line.indexOf(raw, indentOf(line) + 2);
                const tail = idx >= 0 ? line.slice(idx + raw.length) : '';
                push({ at: sc.items[i].line, order: 1, rep: ' '.repeat(indentOf(line)) + '- ' + yamlQuote(b[j]) + tail });
                anchor = sc.items[i].line;
                i++; j++;
            }
            else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) {
                pend.push(' '.repeat(ind) + '- ' + yamlQuote(b[j]));
                j++;
            }
            else {
                flush();
                push({ at: sc.items[i].line, order: 1, del: [sc.items[i].line, sc.items[i].line + 1] });
                i++;
            }
        }
        flush();
    };

    const newScopes = []; // { scope, texts }
    for (const [scope, texts] of target) {
        const lid = scope.startsWith('providers.') ? scope.slice('providers.'.length).split('/')[0] : null;
        if (lid !== null && deletedProviders.has(lid))
            continue;
        const sc = scan.scopes.get(scope);
        if (sc && sc.keyLine !== undefined && sc.keyLine !== null && inDeleted(sc.keyLine))
            continue;
        if (!sc || sc.kind === 'missing') {
            newScopes.push({ scope, texts });
            continue;
        }
        if (sc.kind === 'unsupported') {
            return { ok: false, error: scope + ' 的写法没法按行修改，请直接编辑文件' };
        }
        if (sc.kind === 'alias') {
            // 没碰到共享列表：保留原样（别名写法一个字都不动）
            if (!materializeLinks)
                continue;
            const line = L[sc.keyLine];
            const k = keyLine(line);
            const tail = tailComment(line);
            const head = ' '.repeat(indentOf(line)) + yamlKey(k.key) + ':';
            if (texts.length === 0)
                push({ at: sc.keyLine, order: 1, rep: head + ' []' + tail });
            else
                push({ at: sc.keyLine, order: 1, rep: head + tail, ins: renderItems(texts, indentOf(line) + 2), insAfterRep: true });
            continue;
        }
        if (sc.kind === 'flow') {
            const olds = sc.flowItems;
            if (olds.length === texts.length && olds.every((x, n) => x === texts[n]))
                continue;
            const line = L[sc.keyLine];
            const k = keyLine(line);
            const head = ' '.repeat(indentOf(line)) + yamlKey(k.key) + ':';
            if (texts.length === 0)
                push({ at: sc.keyLine, order: 1, rep: head + ' []' });
            else
                push({ at: sc.keyLine, order: 1, rep: head, ins: renderItems(texts, indentOf(line) + 2), insAfterRep: true });
            continue;
        }
        if (sc.kind === 'empty') {
            if (texts.length === 0)
                continue;
            if (sc.inline) {
                const line = L[sc.keyLine];
                const k = keyLine(line);
                push({ at: sc.keyLine, order: 1, rep: ' '.repeat(indentOf(line)) + yamlKey(k.key) + ':', ins: renderItems(texts, indentOf(line) + 2), insAfterRep: true });
            }
            else
                push({ at: sc.keyLine, order: 2, ins: renderItems(texts, sc.keyIndent + 2) });
            continue;
        }
        const olds = sc.items.map((it) => decodedScalar(it.raw));
        if (olds.some((o) => o === null))
            return { ok: false, error: scope + ' 里有非字符串条目，请直接编辑文件' };
        if (texts.length === 0 && olds.length > 0) {
            // 清空：删掉条目行，键行补 ` []`，避免留下 null 触发「必须是数组」警告
            for (const it of sc.items)
                push({ at: it.line, order: 1, del: [it.line, it.line + 1] });
            const line = L[sc.keyLine];
            const k = keyLine(line);
            push({ at: sc.keyLine, order: 1, rep: ' '.repeat(indentOf(line)) + yamlKey(k.key) + ': []' });
            continue;
        }
        diffSeq(sc, olds, texts);
    }
    // 删除的 model（provider 仍在）
    const deletedModels = [];
    for (const [lid, pi] of scan.providers) {
        if (deletedProviders.has(lid) || !pi.models)
            continue;
        for (const [mid, mi] of pi.models) {
            if (!target.has('providers.' + lid + '/models.' + mid))
                deletedModels.push({ lid, mid, mi });
        }
    }
    for (const d of deletedModels)
        push({ at: d.mi.line, order: 1, del: [d.mi.line, d.mi.end] });
    for (const [a, b] of deletedRanges)
        push({ at: a, order: 1, del: [a, b] });

    // 新增 scope：global 缺失 / provider 缺失 _ / 新 provider / 新 model
    const tailInserts = []; // 文件末尾追加
    const globalMissing = scan.scopes.get('global')?.kind === 'missing';
    for (const ns of newScopes) {
        const { scope, texts } = ns;
        if (scope === 'global') {
            if (globalMissing)
                push({ at: 0, order: -1, ins: ['global:', ...renderItems(texts, 2)] });
            continue;
        }
        const parts = scope.slice('providers.'.length).split('/models.');
        const lid = parts[0];
        const mid = parts.length > 1 ? parts[1] : null;
        const tp = targetProviders.get(lid);
        const pi = scan.providers.get(lid);
        if (mid === null) {
            // provider 存在但没有 `_`：在 provider 块开头插入
            if (pi && !pi.legacy) {
                if (texts.length === 0)
                    continue;
                const ci = pi.childIndent ?? (pi.indent + 2);
                if (pi.emptyBlock)
                    push({ at: pi.line, order: 2, ins: [' '.repeat(ci) + '_:', ...renderItems(texts, ci + 2)] });
                else
                    push({ at: pi.line, order: 2, ins: [' '.repeat(ci) + '_:', ...renderItems(texts, ci + 2)] });
                continue;
            }
            if (pi && pi.legacy)
                return { ok: false, error: 'providers.' + lid + ' 结构异常' };
            continue; // 新 provider 统一在下面处理
        }
        // 新 model
        if (!pi) {
            continue; // 新 provider 统一处理
        }
        if (pi.legacy)
            return { ok: false, error: 'providers.' + lid + ' 是数组形态，要加模型规则请先改成对象形态（_ / models）' };
        const tm = (tp.models ?? []).find((m) => String(m.id).toLowerCase() === mid);
        const mkey = tm ? String(tm.id) : mid;
        const ci = pi.childIndent ?? (pi.indent + 2);
        if (pi.modelsLine !== undefined && !pi.modelsInlineEmpty && !pi.modelsBlockEmpty) {
            const mi = pi.mIndent ?? (ci + 2);
            push({ at: pi.modelsLine, order: 2, ins: [' '.repeat(mi) + yamlKey(mkey) + ':', ...renderItems(texts, mi + 2)] });
        }
        else if (pi.modelsLine !== undefined) {
            const line = L[pi.modelsLine];
            push({ at: pi.modelsLine, order: 1, rep: ' '.repeat(childIndentOf(line)) + 'models:', ins: [' '.repeat(ci + 2) + yamlKey(mkey) + ':', ...renderItems(texts, ci + 4)], insAfterRep: true });
        }
        else {
            push({ at: pi.last, order: 2, ins: [' '.repeat(ci) + 'models:', ' '.repeat(ci + 2) + yamlKey(mkey) + ':', ...renderItems(texts, ci + 4)] });
        }
    }
    function childIndentOf(line) { return indentOf(line); }
    // 新 provider
    const newProvBlocks = [];
    for (const [lid, tp] of targetProviders) {
        if (scan.providers.has(lid))
            continue;
        const pind = scan.provIndent ?? 2;
        const block = [' '.repeat(pind) + yamlKey(String(tp.id)) + ':'];
        const base = (tp.base ?? []).map(String);
        const models = tp.models ?? [];
        if (models.length === 0) {
            block.push(...renderItems(base, pind + 2));
            if (base.length === 0)
                block[0] += ' []';
        }
        else {
            block.push(' '.repeat(pind + 2) + '_:');
            if (base.length === 0)
                block[block.length - 1] += ' []';
            else
                block.push(...renderItems(base, pind + 4));
            block.push(' '.repeat(pind + 2) + 'models:');
            for (const m of models) {
                block.push(' '.repeat(pind + 4) + yamlKey(String(m.id)) + ':');
                const rs = (m.rules ?? []).map(String);
                if (rs.length === 0)
                    block[block.length - 1] += ' []';
                else
                    block.push(...renderItems(rs, pind + 6));
            }
        }
        newProvBlocks.push(block);
    }
    if (newProvBlocks.length) {
        const flat = newProvBlocks.flat();
        if (scan.providersMissing) {
            const at = L.length;
            tailInserts.push('providers:', ...flat);
        }
        else if (scan.providersInlineEmpty || scan.providersBlockEmpty) {
            if (scan.providersInlineEmpty) {
                const line = L[scan.providersLine];
                push({ at: scan.providersLine, order: 1, rep: 'providers:', ins: flat, insAfterRep: true });
            }
            else
                push({ at: scan.providersLine, order: 2, ins: flat });
        }
        else if ([...scan.providers.keys()].every((id) => deletedProviders.has(id))) {
            // 原有 provider 全部被删：插在 providers: 行之后（被删区间之外）
            push({ at: scan.providersLine, order: 3, ins: flat });
        }
        else {
            const pi = [...scan.providers.values()];
            const last = pi.length ? pi[pi.length - 1] : null;
            const at = last ? last.end - 1 : scan.providersLine;
            // 插在 providers 块最后一个内容行之后（end 可能包含尾部注释，last 更稳）
            let anchor = scan.providersLine;
            for (let j = scan.providersLine + 1; j < scan.providersEnd; j++)
                if (!isBlankOrComment(L[j]))
                    anchor = j;
            push({ at: anchor, order: 2, ins: flat });
        }
    }
    // 应用
    const out = L.slice();
    const sorted = ops.slice().sort((x, y) => (y.at - x.at) || (y.order - x.order));
    // 删除区间可能包含其它操作：先检查
    for (const op of sorted) {
        if (op.del) {
            out.splice(op.del[0], op.del[1] - op.del[0]);
        }
        else if (op.rep !== undefined) {
            out[op.at] = op.rep;
            if (op.ins && op.insAfterRep)
                out.splice(op.at + 1, 0, ...op.ins);
        }
        else if (op.ins) {
            const pos = op.order === -1 ? 0 : op.at + 1;
            out.splice(pos, 0, ...op.ins);
        }
    }
    if (tailInserts.length) {
        while (out.length && out[out.length - 1] === '')
            out.pop();
        out.push(...tailInserts, '');
    }
    let text = out.join(scan.eol);
    if (originalText.endsWith(scan.eol) && !text.endsWith(scan.eol))
        text += scan.eol;
    return { ok: true, text };
}

/** 原文 → 编辑器结构（文本为文件里的原始写法，未解码） */
export function readEditorModel(text) {
    let doc;
    try {
        doc = yaml.load(text);
    }
    catch (err) {
        return { ok: false, parseError: String(err?.reason ?? err?.message ?? err) };
    }
    const root = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
    const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : typeof v === 'string' ? [v] : []);
    const model = { global: list(root.global), providers: [] };
    const provs = root.providers && typeof root.providers === 'object' && !Array.isArray(root.providers) ? root.providers : {};
    for (const [id, v] of Object.entries(provs)) {
        const p = { id, legacy: false, base: [], models: [] };
        if (Array.isArray(v) || typeof v === 'string' || v === null)
            {
                p.legacy = true;
                p.base = list(v);
            }
        else if (typeof v === 'object') {
            p.base = list(v._);
            const ms = v.models && typeof v.models === 'object' && !Array.isArray(v.models) ? v.models : {};
            for (const [mk, mv] of Object.entries(ms))
                p.models.push({ id: mk, rules: list(mv) });
        }
        model.providers.push(p);
    }
    return { ok: true, model };
}
