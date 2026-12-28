#!/usr/bin/env node
/**
 * 维护 DSH 闭包内 pi-ai 的 Responses 本地补丁：
 *   1. 同 provider+api 跨模型保留 MiniMax encrypted_content；
 *   2. kimi-coding/openai-responses 跨模型保留非空 summary/content；
 *   3. Kimi cacheRetention short→implicit/5m、long→implicit/1h，禁止误发 24h/30m。
 *
 * 用法：
 *   node apply-pi-ai-relay-patch.mjs --check     只读检查（默认；0=完整，1=待应用，2=漂移）
 *   node apply-pi-ai-relay-patch.mjs --apply     幂等应用，逐文件备份，语法失败回滚本次写入
 *   node apply-pi-ai-relay-patch.mjs --revert    从各目标最新本地备份还原
 *   node apply-pi-ai-relay-patch.mjs --selftest  离线逻辑回归
 *   以上命令均可加 --pi-ai-dir <pi-ai包根目录>，用于 fresh 目录/沙箱预演。
 *
 * 升级 pi-ai/DSH 后必须经 local-patch-manifest.json 重放；不要只改运行位而不维护本脚本。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const dirIndex = args.indexOf('--pi-ai-dir');
const PIAI_DIR = dirIndex >= 0 ? args[dirIndex + 1] : null;
if (dirIndex >= 0 && (!PIAI_DIR || PIAI_DIR.startsWith('--'))) {
  console.error('✗ --pi-ai-dir 需要 pi-ai 包根目录');
  process.exit(64);
}
const PACKAGE_CANDIDATES = [
  path.join(os.homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai'),
  path.join(path.dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@earendil-works', 'pi-ai'),
];

function findTarget(fileName) {
  if (PIAI_DIR) {
    const target = path.join(path.resolve(PIAI_DIR), 'dist', 'api', fileName);
    return fs.existsSync(target) ? target : null;
  }
  for (const root of PACKAGE_CANDIDATES) {
    const target = path.join(root, 'dist', 'api', fileName);
    if (fs.existsSync(target)) return target;
  }
  return null;
}

const RELAY_MARKER = '[dsh-relay-patch]';
const KIMI_REASONING_MARKER = '[dsh-kimi-reasoning-replay]';
const KIMI_TTL_MARKER = '[dsh-kimi-cache-ttl]';

const ANCHOR_A_OLD = `            const isSameModel = assistantMsg.provider === model.provider &&
                assistantMsg.api === model.api &&
                assistantMsg.model === model.id;`;
const ANCHOR_A_NEW = ANCHOR_A_OLD + `
            // [dsh-relay-patch] 同一 provider+api 的跨模型路由仍可复用受支持的 Responses 推理
            const isSameRoute = assistantMsg.provider === model.provider &&
                assistantMsg.api === model.api;`;
const ANCHOR_A_R6 = ANCHOR_A_OLD + `
            // [dsh-relay-patch] 同一 provider+api 的跨模型路由(仅模型不同)仍可复用服务端加密推理(ec)
            const isSameRoute = assistantMsg.provider === model.provider &&
                assistantMsg.api === model.api;`;
const ANCHOR_B_ORIGINAL = `                    if (!isSameModel)
                        return [];`;
const ANCHOR_B_R6 = `                    if (!isSameModel) {
                        // [dsh-relay-patch] 跨模型: 仅当同一 provider+api 且携带 Responses 的加密推理
                        // (reasoning item 内 encrypted_content 非空)时保留, 由服务端解密校验;
                        // 其他厂商/协议的签名跨模型无效, 仍按上游原逻辑丢弃。
                        if (!isSameRoute || !block.thinkingSignature)
                            return [];
                        try {
                            const parsedSig = JSON.parse(block.thinkingSignature);
                            if (parsedSig && parsedSig.type === "reasoning" && parsedSig.encrypted_content)
                                return block;
                        }
                        catch (e) { /* 非 JSON 签名: 跨模型无效, 按丢弃处理 */ }
                        return [];
                    }`;
const ANCHOR_B_NEW = `                    if (!isSameModel) {
                        // [dsh-relay-patch] 跨模型: 同 provider+api 才进入受支持推理的定向放行
                        if (!isSameRoute || !block.thinkingSignature)
                            return [];
                        try {
                            const parsedSig = JSON.parse(block.thinkingSignature);
                            if (!parsedSig || parsedSig.type !== "reasoning")
                                return [];
                            if (parsedSig.encrypted_content)
                                return block;
                            // [dsh-kimi-reasoning-replay] Kimi 不签发 encrypted_content，但端点实测会采用
                            // 回放的 summary/content；只放行 kimi-coding/openai-responses 的非空可读推理。
                            const isKimiResponses = model.provider === "kimi-coding" && model.api === "openai-responses";
                            const hasReadableReasoning = [parsedSig.summary, parsedSig.content]
                                .some((parts) => Array.isArray(parts) && parts.some((part) =>
                                    part && typeof part.text === "string" && part.text.trim()));
                            if (isKimiResponses && hasReadableReasoning)
                                return block;
                        }
                        catch (e) { /* 非 JSON 签名: 跨模型无效, 按丢弃处理 */ }
                        return [];
                    }`;

const RESPONSES_FUNCTIONS_OLD = `function getPromptCacheRetention(compat, cacheRetention) {
    return cacheRetention === "long" && compat.supportsLongCacheRetention && !compat.supportsExplicitPromptCacheMode
        ? "24h"
        : undefined;
}
function getPromptCacheOptions(compat, cacheRetention) {
    if (!compat.supportsExplicitPromptCacheMode)
        return undefined;
    if (cacheRetention === "none")
        return { mode: "explicit" };
    if (cacheRetention === "long" && compat.supportsLongCacheRetention)
        return { ttl: "30m" };
    return undefined;
}`;
const RESPONSES_FUNCTIONS_NEW = `function getPromptCacheRetention(model, compat, cacheRetention) {
    // [dsh-kimi-cache-ttl] Kimi 只接受 prompt_cache_options implicit/5m/1h，不发 OpenAI 24h。
    if (model.provider === "kimi-coding")
        return undefined;
    return cacheRetention === "long" && compat.supportsLongCacheRetention && !compat.supportsExplicitPromptCacheMode
        ? "24h"
        : undefined;
}
function getPromptCacheOptions(model, compat, cacheRetention) {
    if (model.provider === "kimi-coding") {
        // none 仅省略 prompt_cache_key；Kimi 没有 disable 枚举，不能伪造 explicit。
        if (cacheRetention === "none")
            return undefined;
        return { mode: "implicit", ttl: cacheRetention === "long" ? "1h" : "5m" };
    }
    if (!compat.supportsExplicitPromptCacheMode)
        return undefined;
    if (cacheRetention === "none")
        return { mode: "explicit" };
    if (cacheRetention === "long" && compat.supportsLongCacheRetention)
        return { ttl: "30m" };
    return undefined;
}`;
const RESPONSES_CALLS = [
  ['getPromptCacheRetention(compat, cacheRetention)', 'getPromptCacheRetention(model, compat, cacheRetention)'],
  ['getPromptCacheOptions(compat, cacheRetention)', 'getPromptCacheOptions(model, compat, cacheRetention)'],
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function count(src, anchor) {
  return src.split(anchor).length - 1;
}
function readState(file) {
  const buf = fs.readFileSync(file);
  return { buf, src: buf.toString('utf8'), hash: sha256(buf) };
}
function transformPlan(src) {
  const hasBase = src.includes(RELAY_MARKER);
  const hasKimi = src.includes(KIMI_REASONING_MARKER);
  if (hasKimi) {
    if (!hasBase) throw new Error('发现 Kimi 标记但基础 relay 标记缺失');
    return { changed: false, out: src, detail: '完整补丁态' };
  }
  if (hasBase) {
    if (count(src, ANCHOR_A_R6) !== 1 || count(src, ANCHOR_B_R6) !== 1)
      throw new Error('旧 R6 锚点 A/B 未各命中一次或已漂移');
    return {
      changed: true,
      out: src.replace(ANCHOR_A_R6, ANCHOR_A_NEW).replace(ANCHOR_B_R6, ANCHOR_B_NEW),
      detail: 'R6→Kimi 摘要回放升级',
    };
  }
  if (count(src, ANCHOR_A_OLD) !== 1 || count(src, ANCHOR_B_ORIGINAL) !== 1)
    throw new Error('原始 transform 锚点 A/B 未各命中一次');
  return {
    changed: true,
    out: src.replace(ANCHOR_A_OLD, ANCHOR_A_NEW).replace(ANCHOR_B_ORIGINAL, ANCHOR_B_NEW),
    detail: '原始版→完整思考回放补丁',
  };
}
function responsesPlan(src) {
  if (src.includes(KIMI_TTL_MARKER)) return { changed: false, out: src, detail: '完整 TTL 补丁态' };
  if (count(src, RESPONSES_FUNCTIONS_OLD) !== 1) throw new Error('缓存函数锚点未唯一命中');
  let out = src.replace(RESPONSES_FUNCTIONS_OLD, RESPONSES_FUNCTIONS_NEW);
  for (const [oldCall, newCall] of RESPONSES_CALLS) {
    if (count(out, oldCall) !== 1) throw new Error(`调用点锚点未唯一命中: ${oldCall}`);
    out = out.replace(oldCall, newCall);
  }
  return { changed: true, out, detail: 'Kimi 5m/1h TTL 映射' };
}
function plans() {
  const transform = findTarget('transform-messages.js');
  const responses = findTarget('openai-responses.js');
  if (!transform || !responses) throw new Error('未同时找到 transform-messages.js 与 openai-responses.js');
  const ts = readState(transform);
  const rs = readState(responses);
  return [
    { kind: 'transform', file: transform, ...ts, ...transformPlan(ts.src) },
    { kind: 'responses', file: responses, ...rs, ...responsesPlan(rs.src) },
  ];
}
function printPlan(p) {
  console.log(`${p.changed ? '待应用' : '已在位'} ${p.kind}: ${p.detail}`);
  console.log(`  ${p.file}`);
  console.log(`  sha256=${p.hash}`);
}

function doCheck() {
  try {
    const rows = plans();
    rows.forEach(printPlan);
    return rows.some((p) => p.changed) ? 1 : 0;
  } catch (e) {
    console.error(`✗ ${e.message}`);
    return 2;
  }
}

function backupName(file, kind, stamp) {
  const label = kind === 'transform' ? 'relay' : 'kimi-ttl';
  return `${file}.bak-dsh-${label}-${stamp}`;
}
function doApply() {
  let rows;
  try { rows = plans(); } catch (e) { console.error(`✗ ${e.message}`); return 2; }
  rows.forEach(printPlan);
  const changed = rows.filter((p) => p.changed);
  if (!changed.length) { console.log('✓ 两处均为完整补丁态，幂等退出'); return 0; }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backups = new Map();
  try {
    for (const p of changed) {
      const backup = backupName(p.file, p.kind, stamp);
      fs.copyFileSync(p.file, backup);
      backups.set(p.file, backup);
      console.log(`备份: ${backup}`);
    }
    for (const p of changed) fs.writeFileSync(p.file, p.out, 'utf8');
    for (const p of changed) execFileSync(process.execPath, ['--check', p.file], { stdio: 'pipe' });
  } catch (e) {
    for (const [file, backup] of backups) fs.copyFileSync(backup, file);
    console.error('✗ 应用或语法检查失败，本次写入已回滚:\n' + (e.stderr || e.message));
    return 3;
  }
  for (const p of changed)
    console.log(`✓ ${p.kind} ${p.hash.slice(0, 16)} → ${sha256(fs.readFileSync(p.file)).slice(0, 16)}`);
  console.log('⚠ 需重启 dsh web 才生效（运行进程仍持有旧模块）');
  return 0;
}
function doRevert() {
  let restored = 0;
  for (const kind of ['transform', 'responses']) {
    const name = kind === 'transform' ? 'transform-messages.js' : 'openai-responses.js';
    const file = findTarget(name);
    if (!file) { console.error(`✗ 未找到 ${name}`); return 2; }
    const prefix = `${path.basename(file)}.bak-dsh-${kind === 'transform' ? 'relay' : 'kimi-ttl'}-`;
    const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(prefix)).sort();
    if (!backups.length) { console.log(`跳过 ${kind}: 无本地备份`); continue; }
    const latest = path.join(path.dirname(file), backups[backups.length - 1]);
    fs.copyFileSync(latest, file);
    console.log(`✓ ${kind} 已从 ${path.basename(latest)} 还原`);
    restored++;
  }
  if (!restored) return 2;
  console.log('⚠ 需重启 dsh web 才生效');
  return 0;
}

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`找不到函数 ${name}`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`函数 ${name} 括号未配平`);
}
async function doSelftest() {
  const transform = findTarget('transform-messages.js');
  const responses = findTarget('openai-responses.js');
  if (!transform || !responses) return 2;
  const { transformMessages } = await import('file:///' + transform.replace(/\\/g, '/'));
  const mkModel = (p, a, id) => ({ provider: p, api: a, id, input: ['text', 'image'] });
  const asst = (p, a, m, content) => ({ role: 'assistant', provider: p, api: a, model: m, content });
  const think = (t, sig) => ({ type: 'thinking', thinking: t, ...(sig !== undefined ? { thinkingSignature: sig } : {}) });
  const item = (extra) => JSON.stringify({ type: 'reasoning', id: 'rs_1', summary: [], ...extra });
  const summary = (text) => item({ summary: [{ type: 'summary_text', text }] });
  const content = (text) => item({ content: [{ type: 'reasoning_text', text }] });
  const run = (msgs, model) => {
    const out = transformMessages(msgs, model, undefined);
    return ((out[0] && out[0].content) || []).map((b) => b.type);
  };
  const MM_SRC = ['minimax-cn-direct', 'openai-responses', 'MiniMax-M4'];
  const MM = mkModel('minimax-cn-direct', 'openai-responses', 'MiniMax-M3.1-Flash');
  const MM_SAME = mkModel(...MM_SRC);
  const KIMI_SRC = ['kimi-coding', 'openai-responses', 'k3.1-pro'];
  const KIMI = mkModel('kimi-coding', 'openai-responses', 'k3.2-flash');
  const QWEN = mkModel('qwen-token-plan-openai', 'openai-responses', 'qwen3.8-flash');
  const cases = [
    ['同模型带ec保留', [asst(...MM_SRC, [think('t', item({ encrypted_content: 'AAA' }))])], MM_SAME, ['thinking']],
    ['MiniMax跨模型ec保留', [asst(...MM_SRC, [think('t', item({ encrypted_content: 'AAA' }))])], MM, ['thinking']],
    ['MiniMax跨模型ec=null丢弃', [asst(...MM_SRC, [think('t', item({ encrypted_content: null }))])], MM, []],
    ['MiniMax跨模型无ec丢弃', [asst(...MM_SRC, [think('t', item({}))])], MM, []],
    ['MiniMax跨模型空ec丢弃', [asst(...MM_SRC, [think('t', item({ encrypted_content: '' }))])], MM, []],
    ['非JSON签名丢弃', [asst(...MM_SRC, [think('t', 'EqQBCkYIBxgCKkA')])], MM, []],
    ['跨provider带ec丢弃', [asst(...MM_SRC, [think('t', item({ encrypted_content: 'AAA' }))])], QWEN, []],
    ['跨api带ec丢弃', [asst('minimax-cn-direct', 'anthropic-messages', 'MiniMax-M4', [think('t', item({ encrypted_content: 'AAA' }))])], MM, []],
    ['无签名明文跨模型丢弃', [asst(...MM_SRC, [think('明文推理')])], MM, []],
    ['同模型空thinking有签名保留', [asst(...MM_SRC, [think('', item({ encrypted_content: 'AAA' }))])], MM_SAME, ['thinking']],
    ['同模型空白无签名丢弃', [asst(...MM_SRC, [think('  ')])], MM_SAME, []],
    ['JSON坏值不抛且丢弃', [asst(...MM_SRC, [think('t', '"just-a-string"')])], MM, []],
    ['ec+text混合保留', [asst(...MM_SRC, [think('r', item({ encrypted_content: 'AAA' })), { type: 'text', text: '答案' }])], MM, ['thinking', 'text']],
    ['Kimi Pro→Flash摘要保留', [asst(...KIMI_SRC, [think('摘要', summary('代号=K32'))])], KIMI, ['thinking']],
    ['Kimi Pro→Flash content保留', [asst(...KIMI_SRC, [think('内容', content('可回放内容'))])], KIMI, ['thinking']],
    ['Kimi空摘要丢弃', [asst(...KIMI_SRC, [think('空', summary('  '))])], KIMI, []],
    ['Kimi摘要跨provider不放行', [asst(...KIMI_SRC, [think('摘要', summary('K32'))])], QWEN, []],
    ['Kimi摘要跨api不放行', [asst('kimi-coding', 'anthropic-messages', 'k3.1-pro', [think('摘要', summary('K32'))])], KIMI, []],
    ['Qwen仅摘要仍丢弃', [asst('qwen-token-plan-openai', 'openai-responses', 'qwen4-max', [think('摘要', summary('K32'))])], QWEN, []],
    ['Kimi摘要+text混合保留', [asst(...KIMI_SRC, [think('摘要', summary('K32')), { type: 'text', text: '答案' }])], KIMI, ['thinking', 'text']],
  ];
  let pass = 0;
  const check = (name, condition, detail = '') => {
    console.log(`${condition ? '✓' : '✗'} ${name}${condition ? '' : ` ${detail}`}`);
    if (condition) pass++;
  };
  for (const [name, msgs, model, expect] of cases) {
    let got;
    try { got = run(msgs, model); } catch (e) { got = ['<THROW>']; }
    check(name, JSON.stringify(got) === JSON.stringify(expect), `期望=${expect} 实得=${got}`);
  }
  const responseSrc = fs.readFileSync(responses, 'utf8');
  const retention = new Function(`return (${extractFunction(responseSrc, 'getPromptCacheRetention')})`)();
  const options = new Function(`return (${extractFunction(responseSrc, 'getPromptCacheOptions')})`)();
  const kimi = { provider: 'kimi-coding' };
  const other = { provider: 'other' };
  const compat = { supportsLongCacheRetention: true, supportsExplicitPromptCacheMode: false };
  check('Kimi short→implicit/5m', JSON.stringify(options(kimi, compat, 'short')) === JSON.stringify({ mode: 'implicit', ttl: '5m' }));
  check('Kimi long→implicit/1h', JSON.stringify(options(kimi, compat, 'long')) === JSON.stringify({ mode: 'implicit', ttl: '1h' }));
  check('Kimi none不伪造explicit', options(kimi, compat, 'none') === undefined);
  check('Kimi long不发24h', retention(kimi, compat, 'long') === undefined);
  check('其它provider long仍发24h', retention(other, compat, 'long') === '24h');
  check('其它provider explicit long仍30m', options(other, { ...compat, supportsExplicitPromptCacheMode: true }, 'long')?.ttl === '30m');
  check('两个调用点都传model', responseSrc.includes('getPromptCacheRetention(model, compat, cacheRetention)')
    && responseSrc.includes('getPromptCacheOptions(model, compat, cacheRetention)'));
  const total = cases.length + 7;
  console.log(`\n== ${pass}/${total} PASS ==`);
  return pass === total ? 0 : 1;
}

const modes = args.filter((a) => ['--apply', '--revert', '--selftest', '--check'].includes(a));
if (modes.length > 1) { console.error('✗ 每次只能指定一种模式'); process.exit(64); }
const mode = modes[0] || '--check';
let code;
if (mode === '--apply') code = doApply();
else if (mode === '--revert') code = doRevert();
else if (mode === '--selftest') code = await doSelftest();
else code = doCheck();
process.exit(code);
