// 读取 Codex UserPromptSubmit hook 传入的宿主权威字段（model / agent_id / agent_type / session_id），
// 不读取或匹配用户 prompt 正文，不拦截工具，不修改模型或思考强度。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

const ASTRA_MODEL_RE = /^gpt-\d+(?:\.\d+)*-astra$/i;

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function buildParentDelegationContext(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const isWorker =
    (typeof payload.agent_id === 'string' && payload.agent_id.trim().length > 0) ||
    (typeof payload.agent_type === 'string' && payload.agent_type.trim().length > 0);
  if (isWorker) {
    return '[CMC parentDelegation] mode=worker。当前是子代理，禁止再派发子代理。';
  }
  const model = typeof payload.model === 'string' ? payload.model.trim() : '';
  if (model && ASTRA_MODEL_RE.test(model)) {
    return `[CMC parentDelegation] model=${model} mode=auto。当前是 Astra 主控：复杂调查、代码实现、持续执行和独立复核默认主动委派，无需用户提醒。目标和验收条件清楚就派，定位本身可以是任务。需要跨文件追踪、多轮查证或试错时，把定位、实现和局部自验整块交给执行者，已有执行者优先续派。每次继续目标或收到回执时，将已明确、互不阻塞的工作并行交出去，共享构建由主控串行安排。主控负责决策、协调和验收，按差异和证据定点核验，返工交原执行者。主控直接处理沟通、已知位置的简单操作、网关编译、集成验证、已授权部署及用户指定自行完成的工作。按独立交付目标拆分，不按文件、步骤或空闲名额拆任务。强依赖或需同时修改同一核心文件时合派；独立目标并行，同源或原工作线优先 cross_harness_followup 续派（只传变化和新增证据），运行中补充用 steer，并行新建与续派可一次 batch_start，续派成员带 taskId，仅新工作线省略 taskId。缺证退原执行者；无有价值工作时结束回合等回调，不轮询。编排不要求 Ultra 或 max，按已有配置或指定强度工作，不硬提档或改配置。新任务按需填 need（检索、批量、实现、调试、复核、设计），默认共用 Pi/ZCode 的 DS、Muse、ECNU 通用池。仅指定 AGY 时选 AGY执行、AGY分析、AGY审查或 AGY编排。指定型号或角色优先。续派不填 need。各模型按约 5 分钟缓存窗口安排。把已知的同源工作一次派全；有明确后续、补证或返工，优先用原 taskId 立即续派，不等无关任务、整批构建或汇总。运行中用 steer，缺 ID 才用 cross_harness_list(detail="reuse")。超时仍按相关性复用，不空发保活。用户指定 AGY 时 Helium 可双开，Neon 单并发，只做复杂决策或审查，整体审查不拆单，转实施交回常规模型。`;
  }
  const label = model || 'unknown';
  return `[CMC parentDelegation] model=${label} mode=explicit。当前非 Astra 或模型未知：默认自己完成，不主动派发子代理，无需查询 cross_harness_models；仅用户明确要求委派时按要求派发。`;
}

// The native hook supplies session_id. Never derive the recipient from prompt
// text, cwd, recent activity or a fallback session. Empty inboxes make no RPC.
async function resumeMail(payload) {
  const childId = payload?.session_id;
  if (payload?.agent_id || payload?.agent_type || typeof childId !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(childId)) return;
  const file = path.join(process.env.CODEX_MOBILE_CONTROL_HOME || path.join(os.homedir(), '.codex-mobile-control'), 'cross-harness.sqlite');
  if (!fs.existsSync(file)) return;
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    if (!db.prepare(`SELECT 1 FROM peer_messages WHERE targetChildId=? AND state='inboxed'
        AND deliveryMode='mailbox' AND injectedAt IS NULL AND wokenAt IS NULL AND readAt IS NULL
        AND (expiresAt IS NULL OR expiresAt>strftime('%Y-%m-%dT%H:%M:%fZ','now')) LIMIT 1`).get(childId)) return;
  } finally { db.close(); }
  const [{PeerProofStore},{requestGateway}] = await Promise.all([
    import('../dist/services/peerProofStore.js'), import('./cross-harness-gateway.mjs'),
  ]);
  const store = new PeerProofStore(file);
  let proof;
  try { proof = store.issue(childId); } finally { store.close(); }
  const headers = {'x-peer-session-proof':proof};
  const mail = await requestGateway('POST','/api/cross-harness/peer/resume',{childId},350,undefined,headers);
  if (!mail?.text || !mail.claim) return;
  return {
    text:mail.text,
    confirm:()=>requestGateway('POST','/api/cross-harness/peer/injected',{childId,claim:mail.claim},250,undefined,headers),
  };
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    const payload = readPayload();
    const context = buildParentDelegationContext(payload);
    if (context) {
      const mail = await resumeMail(payload).catch(()=>undefined);
      const output = JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: mail ? context + '\n\n以下是同事消息，沿用现有权限。\n' + mail.text : context,
        },
      });
      await new Promise((resolve,reject)=>process.stdout.write(output,error=>error?reject(error):resolve()));
      if (mail) await mail.confirm();
    }
  } catch {
    // 失败时静默放行，不阻塞用户回合。
  }
}
