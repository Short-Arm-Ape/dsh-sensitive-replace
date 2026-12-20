// dsh-sensitive-replace 0.8.0 —— 4.1 400 记录（数据层）
//
// 记录写在本机 $DSH_HOME/sensitive-replace/400-records.jsonl，一行一条 JSON，可以存原文。
// 出网面（工具输出、日志、GUI 传输）只能看到「索引」：时间、会话、轮次、规模、偏移、码位、规则编号。
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, statSync, renameSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_KEEP = 200;

export function recordsDir(home) {
    return join(home, 'sensitive-replace');
}
export function recordsPath(home) {
    return join(recordsDir(home), '400-records.jsonl');
}

export function cpLabel(cp) {
    return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * 可疑码位：官方内容审核最常硬命中的 emoji / 旗帜 / 杂项符号 / 变体选择符 / ZWJ / 键帽，
 * 外加孤立代理项（会让整条请求被判成非法 JSON）与零宽 / 双向控制字符。只返回码位标签。
 */
export function suspiciousCodepoints(text, limit = 64) {
    const found = new Map();
    if (typeof text !== 'string')
        return [];
    for (let i = 0; i < text.length; i++) {
        const u = text.charCodeAt(i);
        let cp = u;
        let lone = false;
        if (u >= 0xd800 && u <= 0xdbff) {
            const v = text.charCodeAt(i + 1);
            if (v >= 0xdc00 && v <= 0xdfff) {
                cp = text.codePointAt(i);
                i++;
            }
            else
                lone = true;
        }
        else if (u >= 0xdc00 && u <= 0xdfff)
            lone = true;
        const suspicious = lone
            || (cp >= 0x1f000 && cp <= 0x1faff)
            || (cp >= 0x2600 && cp <= 0x27bf)
            || (cp >= 0x2b00 && cp <= 0x2bff)
            || cp === 0xfe0f || cp === 0xfe0e || cp === 0x200d || cp === 0x20e3
            || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x2064) || cp === 0xfeff;
        if (!suspicious)
            continue;
        const label = cpLabel(cp);
        found.set(label, (found.get(label) ?? 0) + 1);
        if (found.size >= limit)
            break;
    }
    return [...found.entries()].map(([cp, count]) => ({ cp, count }));
}

/** 把请求里所有字符串收集起来（messages 全部嵌套字段 + system + tools），只在本机使用 */
export function collectStrings(value, out = [], depth = 0) {
    if (depth > 40 || value === null || value === undefined)
        return out;
    if (typeof value === 'string') {
        out.push(value);
        return out;
    }
    if (Array.isArray(value)) {
        for (const v of value)
            collectStrings(v, out, depth + 1);
        return out;
    }
    if (typeof value === 'object') {
        for (const k of Object.keys(value)) {
            if (k === 'signal')
                continue;
            collectStrings(value[k], out, depth + 1);
        }
    }
    return out;
}

/** 请求快照：去掉 signal 这类不可序列化字段；序列化失败时返回 null */
export function snapshotRequest(options) {
    try {
        const seen = new WeakSet();
        const json = JSON.stringify(options, (k, v) => {
            if (k === 'signal')
                return undefined;
            if (typeof v === 'object' && v !== null) {
                if (seen.has(v))
                    return undefined;
                seen.add(v);
            }
            if (typeof v === 'bigint')
                return String(v);
            return v;
        });
        return json ?? null;
    }
    catch {
        return null;
    }
}

function readLines(path) {
    try {
        const buf = readFileSync(path);
        return buf;
    }
    catch {
        return null;
    }
}

/**
 * 追加一条记录并按 keep 轮转。record 不含 offset；写入后补上 offset（该行在文件中的字节偏移）。
 * 轮转会重写文件，此时保留下来的记录的 offset 一并更新。
 * 返回 { ok, offset, line, error }。
 */
export function appendRecord(path, record, keep = DEFAULT_KEEP) {
    const limit = Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : DEFAULT_KEEP;
    try {
        mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
        const existing = readLines(path);
        const prevLines = existing === null ? [] : existing.toString('utf8').split('\n').filter((l) => l.length > 0);
        if (prevLines.length + 1 <= limit) {
            const offset = existing === null ? 0 : existing.length;
            const full = { ...record, offset };
            const line = JSON.stringify(full);
            const prefix = existing !== null && existing.length > 0 && existing[existing.length - 1] !== 0x0a ? '\n' : '';
            appendFileSync(path, prefix + line + '\n', { mode: 0o600 });
            return { ok: true, offset: offset + Buffer.byteLength(prefix), line };
        }
        const all = [...prevLines, JSON.stringify({ ...record, offset: 0 })];
        const kept = all.slice(all.length - limit);
        // 先按 offset=0 序列化，再逐行算真实偏移，若位数变化则再算一轮（收敛）
        let parsed = kept.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
        let lines = [];
        for (let round = 0; round < 4; round++) {
            let off = 0;
            lines = parsed.map((obj) => {
                const o = obj.raw !== undefined ? obj : { ...obj, offset: off };
                const s = obj.raw !== undefined ? obj.raw : JSON.stringify(o);
                off += Buffer.byteLength(s) + 1;
                return s;
            });
            const reparsed = lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
            const stable = reparsed.every((o, i) => o.raw !== undefined || o.offset === parsed[i].offset || parsed[i].raw !== undefined);
            parsed = reparsed;
            if (stable && round > 0)
                break;
        }
        const tmp = path + '.tmp-' + process.pid;
        writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 });
        renameSync(tmp, path);
        const last = parsed[parsed.length - 1];
        return { ok: true, offset: last?.offset ?? 0, line: lines[lines.length - 1], rotated: true };
    }
    catch (err) {
        return { ok: false, error: String(err?.code ?? err) };
    }
}

/** 读出全部记录（坏行跳过），附带该行当前的字节偏移 */
export function readRecords(path) {
    const buf = readLines(path);
    if (buf === null)
        return [];
    const out = [];
    let off = 0;
    let start = 0;
    for (let i = 0; i <= buf.length; i++) {
        if (i === buf.length || buf[i] === 0x0a) {
            if (i > start) {
                const line = buf.subarray(start, i).toString('utf8');
                try {
                    const rec = JSON.parse(line);
                    out.push({ ...rec, offset: off });
                }
                catch { /* 坏行跳过 */ }
            }
            off = i + 1;
            start = i + 1;
        }
    }
    return out;
}

/**
 * 出网索引：只含时间、会话、轮次、步骤、provider、model、状态、规模、偏移、可疑码位、规则编号。
 * 不含原文、不含错误原文、不含规则文本。
 */
export function recordIndex(rec) {
    const idx = {
        ts: rec.ts ?? null,
        sessionId: rec.sessionId ?? null,
        turn: rec.turn ?? null,
        step: rec.step ?? null,
        provider: rec.provider ?? null,
        model: rec.model ?? null,
        status: rec.status ?? null,
        code: rec.code ?? null,
        requestBytes: rec.requestBytes ?? null,
        messageCount: rec.messageCount ?? null,
        suspiciousCodepoints: Array.isArray(rec.suspiciousCodepoints) ? rec.suspiciousCodepoints.map((c) => (typeof c === 'string' ? c : c.cp)) : [],
        matchedRules: Array.isArray(rec.matchedRules) ? rec.matchedRules : [],
        offset: rec.offset ?? null,
        requestCached: rec.requestCached !== false,
    };
    return idx;
}

export function fileExists(path) {
    return existsSync(path);
}
export function statSafe(path) {
    try { return statSync(path); } catch { return null; }
}
export function tightenPermissions(path) {
    try { chmodSync(path, 0o600); } catch { /* 平台不支持时忽略 */ }
}
