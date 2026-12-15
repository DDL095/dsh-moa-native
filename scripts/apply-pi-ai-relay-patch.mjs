#!/usr/bin/env node
/**
 * apply-pi-ai-relay-patch.mjs — 给 pi-ai 打「跨模型加密推理(ec)沿袭」补丁
 *
 * 背景（详见 docs/RELAY-MAINTENANCE.md §4.8 与 docs/RELAY-REVISION-LOG.md R-6）：
 *   pi-ai 的 dist/api/transform-messages.js 里，thinking 块只要「provider+api+model 三元组
 *   不完全相等」就整体丢弃（上游注释：签名只对产出它的模型有效）。这使 relay chain 的
 *   跨模型加密推理（Responses 的 reasoning item 内 encrypted_content）无法沿袭。
 *   实测 MiniMax 的 ec 是「同 provider 跨模型自足」的（M4 ↔ M3.1-Flash 双向 8/8 命中），
 *   故补丁按「同 provider+api 且 ec 非空」放行，其余一切情形保持上游丢弃语义。
 *
 * 幂等：已打过补丁则报告并退出 0；上游文件被升级改动（哈希不匹配）则报警退出 2，需人工复核。
 *
 * 用法：
 *   node apply-pi-ai-relay-patch.mjs --check     只检查状态（默认）
 *   node apply-pi-ai-relay-patch.mjs --apply     应用补丁
 *   node apply-pi-ai-relay-patch.mjs --revert    还原（用同目录 .bak-dsh-relay-* 备份）
 *   node apply-pi-ai-relay-patch.mjs --selftest  只跑离线逻辑单测（13 例）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// ── 定位 pi-ai 的 transform-messages.js ──────────────────────────────────────
const CANDIDATES = [
  path.join(os.homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js'),
  path.join('D:/Program Files/nodejs/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js'),
  'D:/Program Files/nodejs/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js',
];

function findTarget() {
  for (const p of CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ── 补丁内容：两处锚点（各命中一次） ────────────────────────────────────────
const PATCH_MARKER = '[dsh-relay-patch]';

const ANCHOR_A_OLD = `            const isSameModel = assistantMsg.provider === model.provider &&
                assistantMsg.api === model.api &&
                assistantMsg.model === model.id;`;

const ANCHOR_A_NEW = ANCHOR_A_OLD + `
            // [dsh-relay-patch] 同一 provider+api 的跨模型路由(仅模型不同)仍可复用服务端加密推理(ec)
            const isSameRoute = assistantMsg.provider === model.provider &&
                assistantMsg.api === model.api;`;

const ANCHOR_B_OLD = `                    if (!isSameModel)
                        return [];`;

const ANCHOR_B_NEW = `                    if (!isSameModel) {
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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function status(file) {
  const buf = fs.readFileSync(file);
  const src = buf.toString('utf-8');
  const patched = src.includes(PATCH_MARKER);
  return { buf, src, patched, hash: sha256(buf) };
}

function doCheck() {
  const file = findTarget();
  if (!file) { console.error('✗ 未找到 pi-ai transform-messages.js'); return 2; }
  const st = status(file);
  console.log(`目标: ${file}`);
  console.log(`sha256: ${st.hash}`);
  console.log(`补丁状态: ${st.patched ? '已打 (含 [dsh-relay-patch] 标记)' : '未打'}`);
  if (!st.patched) {
    const a = st.src.split(ANCHOR_A_OLD).length - 1;
    const b = st.src.split(ANCHOR_B_OLD).length - 1;
    console.log(`锚点命中: A=${a} B=${b} ${a === 1 && b === 1 ? '(可安全应用)' : '✗ 上游结构已变, 需人工复核'}`);
    return a === 1 && b === 1 ? 0 : 2;
  }
  return 0;
}

function doApply() {
  const file = findTarget();
  if (!file) { console.error('✗ 未找到 pi-ai transform-messages.js'); return 2; }
  const st = status(file);
  if (st.patched) { console.log('✓ 已是补丁态, 无需重复应用（幂等）'); return 0; }

  const a = st.src.split(ANCHOR_A_OLD).length - 1;
  const b = st.src.split(ANCHOR_B_OLD).length - 1;
  if (a !== 1 || b !== 1) {
    console.error(`✗ 锚点命中异常 A=${a} B=${b}（期望各 1）。上游可能已升级，须人工复核后再改本脚本。`);
    return 2;
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const bak = `${file}.bak-dsh-relay-${stamp}`;
  fs.copyFileSync(file, bak);
  console.log(`备份: ${bak}`);

  const out = st.src.replace(ANCHOR_A_OLD, ANCHOR_A_NEW).replace(ANCHOR_B_OLD, ANCHOR_B_NEW);
  fs.writeFileSync(file, out, 'utf-8');

  // 语法闸
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (e) {
    fs.copyFileSync(bak, file);
    console.error('✗ node --check 失败, 已回滚:\n' + (e.stderr || e.message));
    return 3;
  }

  console.log(`✓ 补丁已应用  sha256 ${st.hash.slice(0, 16)} → ${sha256(fs.readFileSync(file)).slice(0, 16)}`);
  console.log('⚠ 需重启 dsh web 才生效（pi-ai 模块已在内存中）');
  return 0;
}

function doRevert() {
  const file = findTarget();
  if (!file) { console.error('✗ 未找到目标文件'); return 2; }
  const dir = path.dirname(file);
  const base = path.basename(file);
  const baks = fs.readdirSync(dir)
    .filter((f) => f.startsWith(base + '.bak-dsh-relay-'))
    .sort();
  if (!baks.length) { console.error('✗ 无备份可还原'); return 2; }
  const latest = path.join(dir, baks[baks.length - 1]);
  fs.copyFileSync(latest, file);
  console.log(`✓ 已从 ${path.basename(latest)} 还原, sha256=${sha256(fs.readFileSync(file)).slice(0, 16)}`);
  console.log('⚠ 需重启 dsh web 才生效');
  return 0;
}

// ── 离线逻辑单测（不依赖 DSH 运行态） ───────────────────────────────────────
async function doSelftest() {
  const file = findTarget();
  if (!file) { console.error('✗ 未找到目标文件'); return 2; }
  const { transformMessages } = await import('file:///' + file.replace(/\\/g, '/'));

  const mkModel = (p, a, id) => ({ provider: p, api: a, id, input: ['text', 'image'] });
  const asst = (p, a, m, content) => ({ role: 'assistant', provider: p, api: a, model: m, content });
  const think = (t, sig) => ({ type: 'thinking', thinking: t, ...(sig !== undefined ? { thinkingSignature: sig } : {}) });
  const ecItem = (ec) => JSON.stringify({ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: ec });

  const run = (msgs, model) => {
    const out = transformMessages(msgs, model, undefined);
    return ((out[0] && out[0].content) || []).map((b) => b.type);
  };

  const MM_SRC = ['minimax-cn-direct', 'openai-responses', 'MiniMax-M4'];
  const MM_DST = mkModel('minimax-cn-direct', 'openai-responses', 'MiniMax-M3.1-Flash');
  const QWEN_DST = mkModel('qwen-token-plan-openai', 'openai-responses', 'qwen3.8-flash');
  const MM_SAME = mkModel('minimax-cn-direct', 'openai-responses', 'MiniMax-M4');

  const cases = [
    ['同模型 带ec → 保留', [asst(...MM_SRC, [think('t', ecItem('AAA'))])], MM_SAME, ['thinking']],
    ['跨模型 同provider+api 带非空ec → 保留', [asst(...MM_SRC, [think('上游推理', ecItem('AAA'))])], MM_DST, ['thinking']],
    ['跨模型 ec=null → 丢弃', [asst(...MM_SRC, [think('t', ecItem(null))])], MM_DST, []],
    ['跨模型 无ec字段 → 丢弃', [asst(...MM_SRC, [think('t', JSON.stringify({ type: 'reasoning', id: 'x' }))])], MM_DST, []],
    ['跨模型 ec="" → 丢弃', [asst(...MM_SRC, [think('t', ecItem(''))])], MM_DST, []],
    ['跨模型 非JSON签名(anthropic) → 丢弃', [asst(...MM_SRC, [think('t', 'EqQBCkYIBxgCKkA')])], MM_DST, []],
    ['跨provider 带ec → 丢弃', [asst('minimax-cn-direct', 'openai-responses', 'MiniMax-M4', [think('t', ecItem('AAA'))])], QWEN_DST, []],
    ['跨api 带ec → 丢弃', [asst('minimax-cn-direct', 'anthropic-messages', 'MiniMax-M4', [think('t', ecItem('AAA'))])], MM_DST, []],
    ['跨模型 无签名明文 → 丢弃', [asst(...MM_SRC, [think('明文推理')])], MM_DST, []],
    ['同模型 空thinking有签名 → 保留', [asst(...MM_SRC, [think('', ecItem('AAA'))])], MM_SAME, ['thinking']],
    ['同模型 空thinking无签名 → 丢弃', [asst(...MM_SRC, [think('  ')])], MM_SAME, []],
    ['跨模型 签名JSON坏值 → 丢弃且不抛', [asst(...MM_SRC, [think('t', '"just-a-string"')])], MM_DST, []],
    ['跨模型 ec+text 混合 → [thinking,text]', [asst(...MM_SRC, [think('r', ecItem('AAA')), { type: 'text', text: '答案' }])], MM_DST, ['thinking', 'text']],
  ];

  let pass = 0;
  for (const [name, msgs, model, expect] of cases) {
    let got;
    try { got = run(msgs, model); } catch (e) { got = ['<THROW ' + e.constructor.name + '>']; }
    const ok = JSON.stringify(got) === JSON.stringify(expect);
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `  期望[${expect}] 实得[${got}]`}`);
    if (ok) pass++;
  }
  console.log(`\n== ${pass}/${cases.length} PASS ==`);
  return pass === cases.length ? 0 : 1;
}

// ── 入口 ────────────────────────────────────────────────────────────────────
const mode = process.argv.includes('--apply') ? 'apply'
  : process.argv.includes('--revert') ? 'revert'
  : process.argv.includes('--selftest') ? 'selftest'
  : 'check';

let code;
if (mode === 'apply') code = doApply();
else if (mode === 'revert') code = doRevert();
else if (mode === 'selftest') code = await doSelftest();
else code = doCheck();
process.exit(code);
