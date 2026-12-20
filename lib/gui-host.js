// dsh-sensitive-replace 0.8.0 —— 4.2 屏蔽表编辑器的宿主接口
//
// 路由前缀 /sensitive-replace（webServer，默认要求登录鉴权）：
//   GET  /sensitive-replace/state     读屏蔽表结构 + 形态警告 + ruleHits + 400 记录索引
//   POST /sensitive-replace/validate  保存前校验（不落盘）
//   POST /sensitive-replace/save      校验通过后按行最小改动写回；mtime 变化即热重载，不用重启
//
// GUI 传输边界：所有来自屏蔽表的文本（规则、provider id、模型键）都用码位转义形态，只传 ASCII。
// 警告文本只含位置与形态；再过一遍规则脱敏兜底。
import { readFileSync, writeFileSync, renameSync, statSync, existsSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { encodeForTransport, decodeTransport, ruleKind, applyEditorModel, readEditorModel, scanBlocklistLines } from './editor.js';

export const GUI_PREFIX = '/sensitive-replace';

const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const isAscii = (s) => /^[\x00-\x7f]*$/.test(s);

/** 非 ASCII 一律转成 \u{XXXX}（用于 id、scope 这类不需要可逆的展示串） */
export function asciiOnly(s) {
    let out = '';
    for (const ch of String(s)) {
        const cp = ch.codePointAt(0);
        out += cp >= 0x20 && cp <= 0x7e ? ch : '\\u{' + cp.toString(16).toUpperCase() + '}';
    }
    return out;
}

export function readBlocklistText(path) {
    try {
        const st = statSync(path);
        return { exists: true, text: readFileSync(path, 'utf8'), mtimeMs: st.mtimeMs };
    }
    catch {
        return { exists: false, text: '', mtimeMs: 0 };
    }
}

/**
 * 组装编辑器视图。deps: { blocklistPath, parseBlocklist, ruleIndex, ruleHitReport, records, redact, safeParseError }
 */
export function buildEditorState(deps) {
    const file = readBlocklistText(deps.blocklistPath);
    const bl = deps.parseBlocklist(file.text, file.mtimeMs);
    const read = readEditorModel(file.text);
    const scan = scanBlocklistLines(file.text);
    const { order, scopeOf } = deps.ruleIndex(bl);
    const numberOf = new Map(order.map((r, i) => [r, i + 1]));
    const hitsByNumber = new Map(deps.ruleHitReport().map((h) => [h.n, h]));
    const decode = (raw) => {
        // 与 parseBlocklist 相同：YAML 字符串里的 \u 转义会被解码
        return deps.decodeEscapes(raw).trim();
    };
    const entry = (raw) => {
        const n = numberOf.get(decode(raw)) ?? null;
        const h = n === null ? undefined : hitsByNumber.get(n);
        return {
            text: encodeForTransport(raw),
            kind: ruleKind(raw),
            n,
            hits: h ? h.count : 0,
            lastAgoS: h ? h.lastAgoS : null,
        };
    };
    const model = read.ok ? read.model : { global: [], providers: [] };
    const view = {
        ok: true,
        exists: file.exists,
        revision: sha(file.text) + ':' + String(file.mtimeMs),
              editable: read.ok && scan.editable,
        global: model.global.map(entry),
        providers: model.providers.map((p) => ({
            id: encodeForTransport(p.id),
            legacy: p.legacy === true,
            base: p.base.map(entry),
            models: p.models.map((m) => ({ id: encodeForTransport(m.id), rules: m.rules.map(entry) })),
        })),
              parseError: bl.parseError ? deps.safeParseError(bl.parseError) : null,
              editReasons: scan.reasons.map(asciiOnly),
        warnings: (bl.warnings ?? []).map((w) => asciiOnly(deps.redact(w, bl))),
        ruleHits: deps.ruleHitReport().map((h) => ({ ...h, scope: asciiOnly(h.scope) })),
        records400: deps.records(),
    };
    if (!read.ok)
        view.editable = false;
    return view;
}

/** 把 GUI 传来的模型（传输形态）解码成真实文本 */
export function decodeModel(m) {
    if (!m || typeof m !== 'object')
        throw new Error('model 缺失');
    const arr = (a) => (Array.isArray(a) ? a.map((x) => decodeTransport(typeof x === 'string' ? x : String(x?.text ?? ''))) : []);
    return {
        global: arr(m.global),
        providers: (Array.isArray(m.providers) ? m.providers : []).map((p) => ({
            id: decodeTransport(String(p?.id ?? '')),
            base: arr(p?.base),
            models: (Array.isArray(p?.models) ? p.models : []).map((mm) => ({ id: decodeTransport(String(mm?.id ?? '')), rules: arr(mm?.rules) })),
        })),
    };
}

/** 结构检查：空 id、重复 id */
function structureProblems(model) {
    const out = [];
    const ids = new Set();
    for (const p of model.providers) {
        const id = p.id.trim();
        if (!id)
            out.push('有 provider id 为空');
        if (ids.has(id.toLowerCase()))
            out.push('provider id 重复（大小写不敏感）');
        ids.add(id.toLowerCase());
        const ms = new Set();
        for (const m of p.models) {
            const mid = m.id.trim();
            if (!mid)
                out.push('providers.' + asciiOnly(id) + ' 下有模型键为空');
            if (ms.has(mid.toLowerCase()))
                out.push('providers.' + asciiOnly(id) + ' 下模型键重复（大小写不敏感）');
            ms.add(mid.toLowerCase());
        }
    }
    return out;
}

/**
 * 计算保存结果（不落盘）。返回 { ok, status, text?, errors, warnings, parseError }
 */
export function prepareSave(deps, body) {
    const file = readBlocklistText(deps.blocklistPath);
    if (typeof body?.revision === 'string' && body.revision !== sha(file.text) + ':' + String(file.mtimeMs))
        return { ok: false, status: 409, errors: ['屏蔽表在你打开编辑器之后被改过（文件已变化）。请先刷新再改，避免覆盖别人的修改。'], warnings: [] };
    let model;
    try {
        model = decodeModel(body?.model);
    }
    catch (err) {
        return { ok: false, status: 400, errors: ['请求格式不对: ' + asciiOnly(String(err?.message ?? err))], warnings: [] };
    }
    const problems = structureProblems(model);
    if (problems.length)
        return { ok: false, status: 422, errors: problems, warnings: [] };
    const base = file.exists ? file.text : 'global: []\nproviders: {}\n';
    const current = readEditorModel(base);
    if (!current.ok)
        return { ok: false, status: 422, errors: ['当前屏蔽表 YAML 解析失败，编辑器不能安全改写，请直接编辑文件'], warnings: [] };
    const applied = applyEditorModel(base, model);
    if (!applied.ok)
        return { ok: false, status: 422, errors: [asciiOnly(applied.error)], warnings: [] };
    const bl = deps.parseBlocklist(applied.text, 0);
    if (bl.parseError)
        return { ok: false, status: 422, errors: [deps.safeParseError(bl.parseError)], warnings: [] };
    // 回读校验：写出来的文本再读回编辑器结构，必须与提交的一致（防止按行改写把结构改坏）
    const back = readEditorModel(applied.text);
    const norm = (m) => JSON.stringify({
        g: m.global.map((s) => deps.decodeEscapes(s).trim()).filter(Boolean),
        // provider / 模型的先后不影响匹配，只比内容；同一列表里规则的先后要一致
        p: m.providers.map((p) => [p.id.toLowerCase(), p.base.map((s) => deps.decodeEscapes(s).trim()).filter(Boolean), p.models.map((mm) => [mm.id.toLowerCase(), mm.rules.map((s) => deps.decodeEscapes(s).trim()).filter(Boolean)]).sort((a, b) => a[0].localeCompare(b[0]))]).sort((a, b) => a[0].localeCompare(b[0])),
    });
    const want = norm(model);
    if (!back.ok || norm(back.model) !== want)
        return { ok: false, status: 422, errors: ['保存后的内容与编辑器里的不一致，已放弃写入（这份屏蔽表的写法可能超出编辑器能处理的范围），请直接编辑文件'], warnings: [] };
    return {
        ok: true,
        status: 200,
        text: applied.text,
        changed: applied.text !== file.text,
        errors: [],
        warnings: (bl.warnings ?? []).map((w) => asciiOnly(deps.redact(w, bl))),
    };
}

export function commitSave(path, text) {
    const tmp = path + '.tmp-' + process.pid;
    let mode = 0o600;
    try { mode = statSync(path).mode & 0o777; } catch { /* 新文件 */ }
    if (existsSync(path)) {
        try { copyFileSync(path, path + '.bak'); } catch { /* 备份失败不阻止保存 */ }
    }
    writeFileSync(tmp, text, { mode });
    renameSync(tmp, path);
}

function readBody(req, limit = 1_000_000) {
    return new Promise((resolve) => {
        let raw = '';
        let tooBig = false;
        req.on('data', (c) => {
            raw += c;
            if (raw.length > limit) {
                tooBig = true;
                req.destroy?.();
            }
        });
        req.on('end', () => {
            if (tooBig)
                return resolve(null);
            try { resolve(JSON.parse(raw || '{}')); }
            catch { resolve(null); }
        });
        req.on('error', () => resolve(null));
    });
}

/** 注册路由；返回注销函数或 null */
export function registerEditorRoutes(webServer, deps) {
    if (!webServer?.register)
        return null;
    const json = (res, code, obj) => {
        const body = JSON.stringify(obj);
        // 最后一道闸：响应必须是 ASCII（所有屏蔽表文本都已转义）
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(body);
    };
    return webServer.register({
        kind: 'prefix',
        path: GUI_PREFIX,
        handler: async (req, res) => {
            try {
                const url = new URL(req.url ?? '/', 'http://sensitive-replace.invalid');
                const sub = url.pathname.slice(GUI_PREFIX.length) || '/';
                if ((req.method === 'GET' || req.method === 'HEAD') && (sub === '/state' || sub === '/'))
                    return json(res, 200, buildEditorState(deps));
                if (req.method === 'POST' && (sub === '/validate' || sub === '/save')) {
                    // 防跨站：浏览器跨站 POST 会带别的 Origin
                    const origin = req.headers?.origin;
                    const host = req.headers?.host;
                    if (origin && host) {
                        let oh = '';
                        try { oh = new URL(origin).host; } catch { oh = '?'; }
                        if (oh !== host)
                            return json(res, 403, { ok: false, errors: ['跨站请求被拒绝'] });
                    }
                    const body = await readBody(req);
                    if (body === null)
                        return json(res, 400, { ok: false, errors: ['请求体不是合法 JSON 或过大'] });
                    const prep = prepareSave(deps, body);
                    if (!prep.ok || sub === '/validate') {
                        const { text, ...rest } = prep;
                        return json(res, prep.ok ? 200 : prep.status, rest);
                    }
                    if (prep.changed)
                        commitSave(deps.blocklistPath, prep.text);
                    deps.afterSave?.();
                    return json(res, 200, { ...buildEditorState(deps), saved: true, changed: prep.changed, warnings: prep.warnings });
                }
                return json(res, 404, { ok: false, errors: ['没有这个接口'] });
            }
            catch (err) {
                return json(res, 500, { ok: false, errors: ['编辑器接口异常: ' + asciiOnly(String(err?.code ?? err?.name ?? 'error'))] });
            }
        },
    });
}
