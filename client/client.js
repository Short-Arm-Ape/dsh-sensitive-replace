// dsh-sensitive-replace 0.8.0 —— 客户端半区：设置页里的「屏蔽表」编辑器 + 命中列表 + 400 记录索引。
//
// 槽位：settings.section（DSH 0.3.0-rc.2 仍提供；与 dsh-browser-unified 的设置页同一槽位）。
// 数据：宿主接口 /sensitive-replace/state | validate | save。
// 传输边界：宿主 ↔ 浏览器之间，规则文本、provider id、模型键都是码位转义形态（\u{XXXX}），只有 ASCII。
// 页面默认也按转义形态显示；「显示字形」开关只影响本机页面渲染，不影响传输。
window.__ModuleLoader__.load({
  id: 'dsh-sensitive-replace',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    // 与宿主 lib/editor.js 相同的可逆转义
    function encodeForTransport(s) {
      let out = '';
      for (const ch of String(s)) {
        const cp = ch.codePointAt(0);
        if (ch === '\\') out += '\\\\';
        else if (cp < 0x20 || cp > 0x7e) out += '\\u{' + cp.toString(16).toUpperCase() + '}';
        else out += ch;
      }
      return out;
    }
    function decodeTransport(s) {
      const str = String(s);
      let out = '';
      for (let i = 0; i < str.length; i++) {
        if (str[i] !== '\\') { out += str[i]; continue; }
        const next = str[i + 1];
        if (next === '\\') { out += '\\'; i++; continue; }
        const rest = str.slice(i);
        const m = /^\\u\{([0-9a-fA-F]{1,6})\}/.exec(rest) || /^\\u([0-9a-fA-F]{4})/.exec(rest);
        if (m) {
          const cp = parseInt(m[1], 16);
          if (cp <= 0x10ffff) { out += String.fromCodePoint(cp); i += m[0].length - 1; continue; }
        }
        out += '\\';
      }
      return out;
    }
    function kindOf(wire) {
      const raw = decodeTransport(wire);
      if (raw.startsWith('re:')) return 'regex';
      if (/\\u\{?[0-9a-fA-F]/.test(raw)) return 'codepoint';
      return 'literal';
    }
    const KIND_LABEL = { literal: '字面量', codepoint: '码位', regex: 're: 正则' };

    async function api(path, body) {
      const res = await fetch('/sensitive-replace' + path, body === undefined
        ? { headers: { accept: 'application/json' }, cache: 'no-store' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      return { status: res.status, data };
    }

    const CSS = `
.dshsr{display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary);font-size:13px}
.dshsr h3{margin:0;font-size:15px}
.dshsr h4{margin:8px 0 4px;font-size:13px}
.dshsr_bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dshsr button{cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;font:inherit;font-size:12px;padding:3px 8px}
.dshsr button[disabled]{opacity:.5;cursor:default}
.dshsr input,.dshsr select{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;font:inherit;font-size:12.5px;padding:3px 6px}
.dshsr_scope{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1)}
.dshsr_model{margin-left:18px;margin-top:6px}
.dshsr_row{display:flex;gap:6px;align-items:center;margin:3px 0}
.dshsr_row input.dshsr_text{flex:1;font-family:ui-monospace,monospace}
.dshsr_hits{min-width:120px;color:var(--dsw-alias-label-secondary);font-size:11.5px}
.dshsr_err{color:#d9534f;white-space:pre-wrap}
.dshsr_warn{color:#d08700;white-space:pre-wrap}
.dshsr_ok{color:var(--dsw-alias-brand-primary)}
.dshsr_muted{color:var(--dsw-alias-label-secondary);font-size:11.5px}
.dshsr table{border-collapse:collapse;font-size:12px}
.dshsr td,.dshsr th{border-bottom:1px solid var(--dsw-alias-border-l1);padding:2px 8px;text-align:left}
`;

    function fromState(st) {
      return {
        global: (st.global || []).map((e) => ({ ...e })),
        providers: (st.providers || []).map((p) => ({
          id: p.id, legacy: p.legacy,
          base: (p.base || []).map((e) => ({ ...e })),
          models: (p.models || []).map((m) => ({ id: m.id, rules: (m.rules || []).map((e) => ({ ...e })) })),
        })),
      };
    }

    function Section() {
      const [state, setState] = useState(null);
      const [draft, setDraft] = useState(null);
      const [glyphs, setGlyphs] = useState(false);
      const [msg, setMsg] = useState(null); // { kind: 'err'|'warn'|'ok', lines: [] }
      const [busy, setBusy] = useState(false);

      const load = useCallback(async () => {
        setBusy(true);
        try {
          const r = await api('/state');
            if (!r.data || !r.data.ok) { setMsg({ kind: 'err', lines: ['读取失败：HTTP ' + r.status] }); return; }
            setState(r.data);
            setDraft(fromState(r.data));
            setMsg(null);
        } catch (e) {
          setMsg({ kind: 'err', lines: ['读取失败：' + String(e && e.message || e)] });
        } finally { setBusy(false); }
      }, []);
      useEffect(() => { load(); }, [load]);

      const show = (wire) => (glyphs ? decodeTransport(wire) : wire);
      const toWire = (shown) => (glyphs ? encodeForTransport(shown) : shown);
      const update = (fn) => setDraft((d) => { const n = JSON.parse(JSON.stringify(d)); fn(n); return n; });

      const submit = async (path) => {
        if (!draft || !state) return;
        setBusy(true);
        try {
          const r = await api(path, { revision: state.revision, model: draft });
          const d = r.data || {};
          if (!d.ok && (d.errors || []).length === 0 && r.status >= 400) {
            setMsg({ kind: 'err', lines: ['请求失败：HTTP ' + r.status] });
            return;
          }
          if (!d.ok) {
            setMsg({ kind: 'err', lines: ['形态错误，未保存：'].concat((d.errors || []).map(decodeTransport)) });
            return;
          }
          const warns = d.warnings || [];
          if (path === '/save') {
            setState(d);
            setDraft(fromState(d));
            setMsg(warns.length
              ? { kind: 'warn', lines: ['已保存，但屏蔽表有形态警告（这些写法不会按预期生效）：'].concat(warns.map(decodeTransport)) }
              : { kind: 'ok', lines: [d.changed === false ? '内容没有变化。' : '已保存。屏蔽表按 mtime 热重载，下一次请求即生效，不用重启。'] });
          } else {
            setMsg(warns.length
              ? { kind: 'warn', lines: ['校验通过，但有形态警告：'].concat(warns.map(decodeTransport)) }
              : { kind: 'ok', lines: ['校验通过，没有形态错误。'] });
          }
        } catch (e) {
          setMsg({ kind: 'err', lines: ['请求失败：' + String(e && e.message || e)] });
        } finally { setBusy(false); }
      };

      const ruleRows = (list, setList) => h('div', null,
        list.map((e, i) => h('div', { className: 'dshsr_row', key: i },
          h('span', { className: 'dshsr_muted', style: { width: 34 } }, e.n ? '#' + e.n : '新'),
          h('select', {
            value: kindOf(e.text),
            title: '条目类型',
            onChange: (ev) => {
              const want = ev.target.value;
              setList((arr) => {
                const raw = decodeTransport(arr[i].text);
                let next = raw;
                if (want === 'regex' && !raw.startsWith('re:')) next = 're:' + raw;
                if (want !== 'regex' && raw.startsWith('re:')) next = raw.slice(3);
                if (want === 'codepoint') next = (next.startsWith('re:') ? 're:' : '') + Array.from(next.replace(/^re:/, '')).map((ch) => ch.charCodeAt(0) > 0x7e || ch.length > 1 ? '\\u{' + ch.codePointAt(0).toString(16).toUpperCase() + '}' : ch).join('');
                arr[i].text = encodeForTransport(next);
              });
            },
          }, Object.keys(KIND_LABEL).map((k) => h('option', { key: k, value: k }, KIND_LABEL[k]))),
          h('input', {
            className: 'dshsr_text', value: show(e.text), spellCheck: false,
            onChange: (ev) => { const v = ev.target.value; setList((arr) => { arr[i].text = toWire(v); }); },
          }),
          h('span', { className: 'dshsr_hits' }, '命中 ' + (e.hits || 0) + ' 次' + (e.lastAgoS === null || e.lastAgoS === undefined ? '' : '，最近 ' + e.lastAgoS + ' 秒前')),
          h('button', { type: 'button', title: '删除这条规则', onClick: () => setList((arr) => { arr.splice(i, 1); }) }, '删除'))),
        h('button', { type: 'button', onClick: () => setList((arr) => { arr.push({ text: '', kind: 'literal', n: null, hits: 0, lastAgoS: null }); }) }, '+ 规则'));

      if (!draft || !state) {
        return h('div', { className: 'dshsr' }, h('style', null, CSS), h('div', null, '加载中…'),
          msg ? h('div', { className: 'dshsr_err' }, msg.lines.join('\n')) : null);
      }
      const listSetter = (pick) => (fn) => update((d) => fn(pick(d)));

      return h('div', { className: 'dshsr' },
        h('style', null, CSS),
        h('h3', null, '敏感字符屏蔽表'),
        h('div', { className: 'dshsr_muted' }, '三级：global（所有 provider）/ providers.<provider 路由 id> / <id>.models.<真实 model id>。规则文本在传输中一律是 \\u{XXXX} 码位形态。保存即生效，不用重启。'),
          state.editable === false ? h('div', { className: 'dshsr_err' }, '当前屏蔽表不能在编辑器里按行安全改写，请直接编辑文件。' + (state.parseError ? ' ' + decodeTransport(state.parseError) : '') + ((state.editReasons || []).length ? '（' + state.editReasons.map(decodeTransport).join('；') + '）' : '')) : null,
        h('div', { className: 'dshsr_bar' },
          h('button', { type: 'button', disabled: busy, onClick: load }, '刷新'),
          h('button', { type: 'button', disabled: busy || state.editable === false, onClick: () => submit('/validate') }, '校验'),
          h('button', { type: 'button', disabled: busy || state.editable === false, onClick: () => submit('/save') }, '保存'),
          h('label', null, h('input', { type: 'checkbox', checked: glyphs, onChange: (ev) => setGlyphs(ev.target.checked) }), ' 在本页显示字形（只影响本机显示）')),
        msg ? h('div', { className: msg.kind === 'err' ? 'dshsr_err' : msg.kind === 'warn' ? 'dshsr_warn' : 'dshsr_ok' }, msg.lines.join('\n')) : null,
        (state.warnings || []).length ? h('div', { className: 'dshsr_warn' }, ['当前文件的形态警告：'].concat(state.warnings.map(decodeTransport)).join('\n')) : null,

        h('div', { className: 'dshsr_scope' },
          h('h4', null, 'global'),
          ruleRows(draft.global, listSetter((d) => d.global))),

        h('div', { className: 'dshsr_scope' },
          h('h4', null, 'providers'),
          draft.providers.map((p, pi) => h('div', { key: pi, style: { marginBottom: 10 } },
            h('div', { className: 'dshsr_row' },
              h('span', null, 'providers.'),
              h('input', { value: show(p.id), spellCheck: false, onChange: (ev) => { const v = ev.target.value; update((d) => { d.providers[pi].id = toWire(v); }); } }),
              p.legacy ? h('span', { className: 'dshsr_muted' }, '数组形态（基础规则）') : null,
              h('button', { type: 'button', onClick: () => update((d) => { d.providers.splice(pi, 1); }) }, '删除 provider')),
            h('div', { style: { marginLeft: 12 } },
              h('div', { className: 'dshsr_muted' }, '基础规则（_）'),
              ruleRows(p.base, listSetter((d) => d.providers[pi].base))),
            p.models.map((m, mi) => h('div', { className: 'dshsr_model', key: mi },
              h('div', { className: 'dshsr_row' },
                h('span', null, 'models.'),
                h('input', { value: show(m.id), spellCheck: false, onChange: (ev) => { const v = ev.target.value; update((d) => { d.providers[pi].models[mi].id = toWire(v); }); } }),
                h('button', { type: 'button', onClick: () => update((d) => { d.providers[pi].models.splice(mi, 1); }) }, '删除模型')),
              ruleRows(m.rules, listSetter((d) => d.providers[pi].models[mi].rules)))),
            h('button', { type: 'button', style: { marginLeft: 18, marginTop: 4 }, onClick: () => update((d) => { d.providers[pi].models.push({ id: '', rules: [] }); }) }, '+ 模型'))),
          h('button', { type: 'button', onClick: () => update((d) => { d.providers.push({ id: '', legacy: false, base: [], models: [] }); }) }, '+ provider')),

        h('div', { className: 'dshsr_scope' },
          h('h4', null, '命中列表（与 sensitive_replace_status 的 ruleHits 同源）'),
          (state.ruleHits || []).length === 0 ? h('div', { className: 'dshsr_muted' }, '暂无命中。') :
            h('table', null,
              h('thead', null, h('tr', null, h('th', null, '编号'), h('th', null, '位置'), h('th', null, '次数'), h('th', null, '最近命中（秒前）'))),
              h('tbody', null, state.ruleHits.map((x, i) => h('tr', { key: i }, h('td', null, x.n ? '#' + x.n : '-'), h('td', null, x.scope), h('td', null, String(x.count)), h('td', null, String(x.lastAgoS))))))),

        h('div', { className: 'dshsr_scope' },
          h('h4', null, '400 记录索引（只列索引；原文只在本机记录文件里）'),
          (state.records400 || []).length === 0 ? h('div', { className: 'dshsr_muted' }, '暂无记录。') :
            h('table', null,
              h('thead', null, h('tr', null, ['时间', '会话', '轮/步', 'provider / model', '状态', '字节', '消息数', '可疑码位', '命中规则', '偏移'].map((t) => h('th', { key: t }, t)))),
              h('tbody', null, state.records400.slice().reverse().map((r, i) => h('tr', { key: i },
                h('td', null, r.ts || ''), h('td', null, r.sessionId || ''), h('td', null, (r.turn ?? '-') + '/' + (r.step ?? '-')),
                h('td', null, (r.provider || '') + ' / ' + (r.model || '')), h('td', null, String(r.status ?? r.code ?? '')),
                h('td', null, String(r.requestBytes ?? '')), h('td', null, String(r.messageCount ?? '')),
                h('td', null, (r.suspiciousCodepoints || []).join(' ')), h('td', null, (r.matchedRules || []).map((n) => '#' + n).join(' ')),
                h('td', null, String(r.offset ?? ''))))))),
        h('div', { className: 'dshsr_muted' }, '形态提示：模型规则要写在 providers.<id>.models 下；models: 不能与 provider 键同级；模型键写本机真实 model id；providers 的键是 DSH 的 provider 路由 id。编辑器不会自动写入任何规则。'));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'sensitive-replace',
          order: 70,
          label: () => '屏蔽表',
        }, Section));
      },
    };
  },
});
