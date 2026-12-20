// v0.8.0 用例：4.1 400 记录 / 4.2 屏蔽表编辑器宿主接口 / 4.3 命中列表 / 出网字符串不含屏蔽词字形
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { encodeForTransport, decodeTransport, applyEditorModel, readEditorModel, scanBlocklistLines } from '../lib/editor.js'
import { readRecords } from '../lib/records.js'

// 测试用「屏蔽词」全部是 ASCII 占位串或码位转义，测试文件本身不带真实敏感字形
const W1 = 'zq-block-alpha'
const W2 = '\u{1F6D1}' // 码位写法，加载后是对应字形
const FLAG = String.fromCodePoint(0x1f6d1)

function setup(doc) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-v080-'))
  const path = join(dir, 'sensitive-blocklist.yaml')
  writeFileSync(path, doc)
  return { dir, path, records: join(dir, 'sensitive-replace', '400-records.jsonl'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function fakeCtx() {
  const handlers = new Map()
  const logs = []
  const tools = []
  const routes = []
  const ctx = {
    logger: () => ({
      info: (m) => logs.push(String(m)),
      warn: (m) => logs.push(String(m)),
      error: (m) => logs.push(String(m)),
      debug: (m) => logs.push(String(m)),
    }),
    on: (name, h) => { const l = handlers.get(name) ?? []; l.push(h); handlers.set(name, l) },
    effect: (fn) => fn(),
    get: (name) => name === 'llm' ? llm : name === 'webServer' ? web : undefined,
    tools: { register: (d) => { tools.push(d); return () => {} } },
  }
  const llm = { adapterStream: () => (async function* () {})(), stream: () => (async function* () {})() }
  const web = { register: (r) => { routes.push(r); return () => {} } }
  return { ctx, handlers, logs, tools, routes }
}

function mount(path, overrides = {}) {
  const f = fakeCtx()
  apply(f.ctx, { enabled: true, autoReplace: true, dispatchScrub: true, detectUnfiltered: true, recoverOn400: true, blocklistPath: path, replaceWith: '[BLOCKED]', ...overrides })
  const waterfall = async (name, payload) => {
    const hs = f.handlers.get(name) ?? []
    let i = 0
    const next = async () => { const h = hs[i++]; return h ? h(payload, next) : undefined }
    return next()
  }
  const stream = (options) => {
    const hs = f.handlers.get('llm/stream') ?? []
    let i = 0
    const next = () => { const h = hs[i++]; return h ? h(options, next) : (async function* () {})() }
    return next()
  }
  return {
    ...f, waterfall, stream,
    tool: (n) => f.tools.find((t) => t.name === n),
    status: () => f.tools.find((t) => t.name === 'sensitive_replace_status').execute({}),
  }
}

async function callRoute(route, method, url, body, headers = {}) {
  const chunks = []
  const res = { code: 0, headers: {}, writeHead(c, h) { this.code = c; this.headers = h }, end(b) { chunks.push(b ?? '') } }
  const req = {
    method, url, headers,
    on(ev, cb) {
      if (ev === 'data' && body !== undefined) cb(JSON.stringify(body))
      if (ev === 'end') cb()
      return req
    },
  }
  await route.handler(req, res)
  const text = chunks.join('')
  return { code: res.code, text, json: JSON.parse(text || 'null') }
}

const msg = (text, id = 'm1') => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

test('传输转义：可逆，且输出只含 ASCII', () => {
  for (const s of ['abc', '中文', FLAG, 'a\\b', '\\u{41}', 're:\\d+', "it's"]) {
    const e = encodeForTransport(s)
    assert.match(e, /^[\x00-\x7f]*$/)
    assert.equal(decodeTransport(e), s)
  }
})

test('4.1 验收①：造一次 400 → 磁盘落一条记录（含原文）；status 只多出索引，不带原文', async () => {
  const s = setup(`global:\n  - '${W1}'\n`)
  try {
    const f = mount(s.path, { dispatchScrub: false })
    const before = await f.status()
    assert.equal(before.records400Count, 0)
    const signal = { aborted: false }
    const secretText = 'hello ' + W1 + ' world ' + FLAG
    f.stream({ provider: 'deepseek-official', model: 'deepseek-flash', sessionId: 'sess-1', signal, messages: [msg(secretText)] })
    await f.waterfall('agent/request-error', { agent: { id: 'sess-1' }, turn: 3, step: 2, provider: 'deepseek-official', signal, failure: { status: 400, code: 'INVALID_REQUEST', message: 'Content Exists Risk ' + W1 } })
    assert.ok(existsSync(s.records), '记录文件应存在')
    const recs = readRecords(s.records)
    assert.equal(recs.length, 1)
    const r = recs[0]
    assert.equal(r.sessionId, 'sess-1')
    assert.equal(r.turn, 3)
    assert.equal(r.step, 2)
    assert.equal(r.provider, 'deepseek-official')
    assert.equal(r.model, 'deepseek-flash')
    assert.equal(r.status, 400)
    assert.equal(r.messageCount, 1)
    assert.ok(r.requestBytes > 0)
    assert.equal(r.offset, 0)
    assert.ok(JSON.stringify(r.request).includes(W1), '本机记录可以存原文')
    assert.deepEqual(r.matchedRules, [1])
    assert.deepEqual(r.suspiciousCodepoints.map((c) => c.cp), ['U+1F6D1'])
    const after = await f.status()
    assert.equal(after.records400Count, 1)
    const out = JSON.stringify(after)
    assert.equal(out.includes(W1), false, 'status 不含屏蔽词原文')
    assert.equal(out.includes(FLAG), false)
    assert.equal(out.includes('hello'), false, 'status 不含请求原文')
    const rendered = f.tool('sensitive_replace_status').output.render({}, after)[0].text
    assert.equal(rendered.includes(W1), false)
    assert.match(rendered, /400 记录 1 条/)
    for (const line of f.logs) {
      assert.equal(line.includes(W1), false, '日志不含屏蔽词字形: ' + line)
      assert.equal(line.includes(FLAG), false)
    }
  } finally { s.cleanup() }
})

test('4.1：非拒收失败不记录；按 signal 认人，不会串到别的会话', async () => {
  const s = setup(`global:\n  - '${W1}'\n`)
  try {
    const f = mount(s.path, { dispatchScrub: false })
    const sigA = {}, sigB = {}
    f.stream({ provider: 'p', model: 'm', sessionId: 'A', signal: sigA, messages: [msg('aaa')] })
    f.stream({ provider: 'p', model: 'm', sessionId: 'B', signal: sigB, messages: [msg('bbb ' + W1), msg('c')] })
    await f.waterfall('agent/request-error', { agent: { id: 'A' }, turn: 1, step: 1, provider: 'p', signal: sigA, failure: { status: 500, code: 'SERVER' } })
    assert.equal(existsSync(s.records), false)
    await f.waterfall('agent/request-error', { agent: { id: 'B' }, turn: 1, step: 1, provider: 'p', signal: sigB, failure: { status: 400, code: 'INVALID_REQUEST', message: 'x' } })
    const recs = readRecords(s.records)
    assert.equal(recs.length, 1)
    assert.equal(recs[0].sessionId, 'B')
    assert.equal(recs[0].messageCount, 2)
    assert.ok(JSON.stringify(recs[0].request).includes('bbb'))
  } finally { s.cleanup() }
})

test('4.1：保留条数可配，超出后只留最近 N 条，offset 与实际字节偏移一致', async () => {
  const s = setup(`global: []\n`)
  try {
    const f = mount(s.path, { record400Keep: 3 })
    for (let i = 0; i < 6; i++) {
      const sig = {}
      f.stream({ provider: 'p', model: 'm', sessionId: 'S' + i, signal: sig, messages: [msg('t' + i)] })
      await f.waterfall('agent/request-error', { agent: { id: 'S' + i }, turn: i, step: 1, provider: 'p', signal: sig, failure: { status: 400 } })
    }
    const recs = readRecords(s.records)
    assert.equal(recs.length, 3)
    assert.deepEqual(recs.map((r) => r.sessionId), ['S3', 'S4', 'S5'])
    const buf = readFileSync(s.records)
    for (const r of recs) {
      const line = buf.subarray(r.offset).toString('utf8').split('\n')[0]
      assert.equal(JSON.parse(line).sessionId, r.sessionId)
      assert.equal(r.offset === 0 || buf[r.offset - 1] === 0x0a, true)
    }
  } finally { s.cleanup() }
})

test('4.1：record400=false 时不记录', async () => {
  const s = setup(`global: []\n`)
  try {
    const f = mount(s.path, { record400: false })
    await f.waterfall('agent/request-error', { agent: { id: 'S' }, turn: 1, step: 1, provider: 'p', failure: { status: 400 } })
    assert.equal(existsSync(s.records), false)
    assert.equal((await f.status()).record400, false)
  } finally { s.cleanup() }
})

const DOC = `# 头部注释保留\nglobal:\n  - '${W1}'   # 行尾注释\nproviders:\n  deepseek-official:\n    _:\n      - 'base-rule'\n    models:\n      'deepseek-flash':\n        - 'model-rule'\n`

test('4.2 验收②：编辑器改一条规则并保存 → 不重启，下一次请求即体现；注释保留；GUI 传输只含 ASCII', async () => {
  const s = setup(DOC)
  try {
    const f = mount(s.path)
    const route = f.routes[0]
    assert.ok(route, '应注册编辑器路由')
    const st = await callRoute(route, 'GET', '/sensitive-replace/state')
    assert.equal(st.code, 200)
    assert.match(st.text, /^[\x00-\x7f]*$/)
    assert.equal(st.json.global.length, 1)
    assert.equal(st.json.providers[0].id, 'deepseek-official')
    assert.equal(st.json.providers[0].models[0].id, 'deepseek-flash')
    // 改 global 第一条为 W2 的字面字形（以传输形态提交）+ 新增一条正则
    const model = {
      global: [encodeForTransport(FLAG), encodeForTransport('re:zz[0-9]+')],
      providers: [{ id: 'deepseek-official', base: ['base-rule'], models: [{ id: 'deepseek-flash', rules: ['model-rule'] }] }],
    }
    const saved = await callRoute(route, 'POST', '/sensitive-replace/save', { revision: st.json.revision, model })
    assert.equal(saved.code, 200, saved.text)
    assert.equal(saved.json.saved, true)
    assert.match(saved.text, /^[\x00-\x7f]*$/)
    const text = readFileSync(s.path, 'utf8')
    assert.ok(text.includes('# 头部注释保留'))
    assert.ok(text.includes('# 行尾注释'))
    assert.equal(text.includes(W1), false)
    // 不重启：下一次出网请求即按新规则替换
    const opts = { provider: 'deepseek-official', model: 'deepseek-flash', messages: [msg(FLAG + ' zz42 ' + W1)] }
    f.stream(opts)
    const st2 = await f.status()
    const hits = Object.fromEntries(st2.ruleHits.map((h) => [h.n, h.count]))
    assert.ok(hits[1] >= 1, 'FLAG 规则应命中')
    assert.ok(hits[2] >= 1, '正则规则应命中')
    assert.equal(JSON.stringify(st2).includes(FLAG), false)
  } finally { s.cleanup() }
})

test('4.2 验收②：故意写坏形态 → 面板拿到形态错误 / 警告；YAML 解析失败不落盘', async () => {
  const s = setup(DOC)
  try {
    const f = mount(s.path)
    const route = f.routes[0]
    const st = (await callRoute(route, 'GET', '/sensitive-replace/state')).json
    // 无效正则：parseBlocklist 记形态警告
    const bad = { global: ['re:([unclosed'], providers: [] }
    const v = await callRoute(route, 'POST', '/sensitive-replace/validate', { revision: st.revision, model: bad })
    assert.equal(v.code, 200)
    assert.ok(v.json.warnings.some((w) => decodeTransport(w).includes('正则无效')), JSON.stringify(v.json))
    // 把 models 写成 provider id
    const v2 = await callRoute(route, 'POST', '/sensitive-replace/validate', { revision: st.revision, model: { global: [], providers: [{ id: 'models', base: ['x'], models: [] }] } })
    assert.ok(v2.json.warnings.some((w) => decodeTransport(w).includes('providers.models')), JSON.stringify(v2.json))
    // 空 provider id → 形态错误，拒绝
    const v3 = await callRoute(route, 'POST', '/sensitive-replace/save', { revision: st.revision, model: { global: [], providers: [{ id: '', base: ['x'], models: [] }] } })
    assert.equal(v3.code, 422)
    assert.equal(readFileSync(s.path, 'utf8'), DOC)
    // 文件本身坏掉：state 报解析错误，且不带出错行原文
    writeFileSync(s.path, `global:\n  - '${W1}\n   bad: [`)
    const broken = await callRoute(route, 'GET', '/sensitive-replace/state')
    assert.equal(broken.json.editable, false)
    assert.ok(broken.json.parseError)
    assert.equal(broken.text.includes(W1), false)
  } finally { s.cleanup() }
})

test('4.2：文件在编辑期间被改过 → 409，不覆盖', async () => {
  const s = setup(DOC)
  try {
    const f = mount(s.path)
    const route = f.routes[0]
    const st = (await callRoute(route, 'GET', '/sensitive-replace/state')).json
    writeFileSync(s.path, DOC + "  - 'later'\n")
    const r = await callRoute(route, 'POST', '/sensitive-replace/save', { revision: st.revision, model: { global: [], providers: [] } })
    assert.equal(r.code, 409)
    assert.ok(readFileSync(s.path, 'utf8').includes('later'))
  } finally { s.cleanup() }
})

test('4.2：跨站 POST 被拒绝', async () => {
  const s = setup(DOC)
  try {
    const f = mount(s.path)
    const r = await callRoute(f.routes[0], 'POST', '/sensitive-replace/save', { model: { global: [], providers: [] } }, { origin: 'http://evil.example', host: '127.0.0.1:3080' })
    assert.equal(r.code, 403)
    assert.equal(readFileSync(s.path, 'utf8'), DOC)
  } finally { s.cleanup() }
})

test('4.2：三级结构增删 provider / model', async () => {
  const s = setup(DOC)
  try {
    const f = mount(s.path)
    const route = f.routes[0]
    let st = (await callRoute(route, 'GET', '/sensitive-replace/state')).json
    const model = {
      global: [W1],
      providers: [
        { id: 'deepseek-official', base: ['base-rule'], models: [{ id: 'deepseek-flash', rules: ['model-rule'] }, { id: 'new-model', rules: ['nm-rule'] }] },
        { id: 'other-provider', base: ['op'], models: [] },
      ],
    }
    let r = await callRoute(route, 'POST', '/sensitive-replace/save', { revision: st.revision, model })
    assert.equal(r.code, 200, r.text)
    assert.equal(r.json.providers.length, 2)
    assert.equal(r.json.providers[0].models.length, 2)
    st = r.json
    r = await callRoute(route, 'POST', '/sensitive-replace/save', { revision: st.revision, model: { global: [W1], providers: [{ id: 'deepseek-official', base: ['base-rule'], models: [] }] } })
    assert.equal(r.code, 200, r.text)
    assert.equal(r.json.providers.length, 1)
    assert.equal(r.json.providers[0].models.length, 0)
    const back = readEditorModel(readFileSync(s.path, 'utf8')).model
    assert.deepEqual(back.providers.map((p) => p.id), ['deepseek-official'])
  } finally { s.cleanup() }
})

test('4.3 验收③：GUI 里每条规则的 ruleHits 与 sensitive_replace_status 一致', async () => {
  const s = setup(DOC)
  try {
    const f = mount(s.path)
    f.stream({ provider: 'deepseek-official', model: 'deepseek-flash', messages: [msg(W1 + ' base-rule model-rule ' + W1)] })
    const st = await f.status()
    const view = (await callRoute(f.routes[0], 'GET', '/sensitive-replace/state')).json
    assert.deepEqual(view.ruleHits, st.ruleHits)
    const byN = Object.fromEntries(st.ruleHits.map((h) => [h.n, h.count]))
    assert.equal(view.global[0].hits, byN[view.global[0].n] ?? 0)
    assert.equal(view.providers[0].base[0].hits, byN[view.providers[0].base[0].n] ?? 0)
    assert.equal(view.providers[0].models[0].rules[0].hits, byN[view.providers[0].models[0].rules[0].n] ?? 0)
    assert.ok(view.global[0].hits >= 2)
  } finally { s.cleanup() }
})

test('验收④：屏蔽词用字形写在表里时，GUI 传输、status、日志都不含字形', async () => {
  const s = setup(`global:\n  - '${FLAG}'\n  - '中文屏蔽'\n`)
  try {
    const f = mount(s.path, { dispatchScrub: false })
    const sig = {}
    f.stream({ provider: 'p', model: 'm', sessionId: 'S', signal: sig, messages: [msg('x ' + FLAG + ' 中文屏蔽')] })
    await f.waterfall('agent/request-error', { agent: { id: 'S' }, turn: 1, step: 1, provider: 'p', signal: sig, failure: { status: 400, message: 'risk ' + FLAG + ' 中文屏蔽' } })
    const view = await callRoute(f.routes[0], 'GET', '/sensitive-replace/state')
    const status = JSON.stringify(await f.status())
    for (const out of [view.text, status, ...f.logs]) {
      assert.equal(out.includes(FLAG), false, out)
      assert.equal(out.includes('中文屏蔽'), false, out)
    }
    assert.equal(decodeTransport(view.json.global[0].text), FLAG)
    const rec = readRecords(s.records)[0]
    assert.ok(JSON.stringify(rec.request).includes(FLAG), '本机记录保留原文')
  } finally { s.cleanup() }
})

  test('编辑器数据层：applyEditorModel 不改动时文本不变', () => {
    const m = readEditorModel(DOC).model
    const r = applyEditorModel(DOC, m)
    assert.equal(r.ok, true)
    assert.equal(r.text, DOC)
  })

  const ANCHOR_DOC = `# 头部注释保留
global:
  - 'g1'
providers:
  anchor-prov: &shared
    - 'rule-a'   # 行尾注释
  alias-prov: *shared
`

  test('编辑器数据层：识别 YAML 锚点/别名；不改动时原文不变', () => {
    const scan = scanBlocklistLines(ANCHOR_DOC)
    assert.equal(scan.editable, true, JSON.stringify(scan.reasons))
    assert.equal(scan.scopes.get('providers.anchor-prov').kind, 'seq')
    assert.equal(scan.scopes.get('providers.anchor-prov').anchor, 'shared')
    assert.equal(scan.scopes.get('providers.alias-prov').kind, 'alias')
    assert.equal(scan.scopes.get('providers.alias-prov').alias, 'shared')
    const m = readEditorModel(ANCHOR_DOC).model
    assert.deepEqual(m.providers.map((p) => p.base), [['rule-a'], ['rule-a']])
    const r = applyEditorModel(ANCHOR_DOC, m)
    assert.equal(r.ok, true)
    assert.equal(r.text, ANCHOR_DOC)
  })

  test('编辑器数据层：改别名那份列表 → 只展开别名，锚点那份不动', () => {
    const m = readEditorModel(ANCHOR_DOC).model
    m.providers.find((p) => p.id === 'alias-prov').base = ['rule-b']
    const r = applyEditorModel(ANCHOR_DOC, m)
    assert.equal(r.ok, true, r.error)
    assert.ok(r.text.includes('# 头部注释保留'))
    assert.ok(r.text.includes('# 行尾注释'))
    assert.equal(r.text.includes('*shared'), false)
    const back = readEditorModel(r.text).model
    assert.deepEqual(back.providers.map((p) => p.base), [['rule-a'], ['rule-b']])
  })

  test('编辑器数据层：改锚点那份列表 → 别名保持自己的旧值（展开成独立列表）', () => {
    const m = readEditorModel(ANCHOR_DOC).model
    m.providers.find((p) => p.id === 'anchor-prov').base = ['rule-a', 'rule-c']
    const r = applyEditorModel(ANCHOR_DOC, m)
    assert.equal(r.ok, true, r.error)
    const back = readEditorModel(r.text).model
    assert.deepEqual(back.providers.map((p) => p.base), [['rule-a', 'rule-c'], ['rule-a']])
    assert.equal(r.text.includes('*shared'), false)
  })

  test('编辑器数据层：删掉锚点 provider、别名还在 → 别名展开成独立列表', () => {
    const m = readEditorModel(ANCHOR_DOC).model
    m.providers = m.providers.filter((p) => p.id !== 'anchor-prov')
    const r = applyEditorModel(ANCHOR_DOC, m)
    assert.equal(r.ok, true, r.error)
    const back = readEditorModel(r.text).model
    assert.deepEqual(back.providers.map((p) => p.id), ['alias-prov'])
    assert.deepEqual(back.providers[0].base, ['rule-a'])
  })

  test('4.2：带 YAML 锚点/别名的屏蔽表，state 可编辑并能保存', async () => {
    const s = setup(ANCHOR_DOC)
    try {
      const f = mount(s.path)
      const route = f.routes[0]
      const st = await callRoute(route, 'GET', '/sensitive-replace/state')
      assert.equal(st.json.editable, true, JSON.stringify(st.json.editReasons))
      const view = st.json
      view.providers[1].base = [{ ...view.providers[1].base[0], text: encodeForTransport('rule-b') }]
      const saved = await callRoute(route, 'POST', '/sensitive-replace/save', { revision: view.revision, model: view })
      assert.equal(saved.code, 200, saved.text)
      assert.equal(saved.json.saved, true)
      const back = readEditorModel(readFileSync(s.path, 'utf8')).model
      assert.deepEqual(back.providers.map((p) => p.base), [['rule-a'], ['rule-b']])
    } finally { s.cleanup() }
  })
