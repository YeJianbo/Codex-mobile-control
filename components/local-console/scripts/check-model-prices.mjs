// 把本地价格表和各家官方价目页对一遍，输出差异，不改表。
//
// 价格表分三处维护（token-pricing / harness-usage / ecnu-pricing），
// 官方会调价、也会下线模型，而这三处没有自动更新的入口。
// 这个脚本只做「读官方页 → 和本地比对 → 报告」，写入仍由人确认：
// 同一模型常同时列出标准 / 批量 / 长上下文 / 优先多个档位，
// 自动写会把档位搞混，而且模型上下线需要人来判断要不要跟。
//
// 覆盖：
//   openai   开发者文档的价格页，价目埋在 RSC 流里，可解析
//   xai      docs.x.ai 内嵌 __XAI_PUBLIC_MODELS__ JSON，价格单位是 1e-4 美元/百万 token
//   deepseek 文档页的 HTML 表格，取 PEAK 档（本地表也是按高峰价存的）
//   ecnu     VitePress 文档的 credits 表
//   gemini   Google 文档页，价格随日期切换，本地用 GEMINI_PRICE_SCHEDULES 表达
// 不可达或解析不到的来源会单独标出，不会被当成「价格一致」。
//
// 不在自动核对范围内：
//   GLM（glm-5.3 等）——官方价目在 docs.z.ai，本机网络不可达；
//   open.bigmodel.cn 的价格页是前端渲染、模型接口要鉴权，都取不到稳定结构。
//   这个表在 src/harness-usage.mjs 的 glmRates，调价时手工核对。
//
// 用法：node scripts/check-model-prices.mjs [--json]
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(root, '..');

const UA = {'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'};

async function get(url, fetchImpl) {
  const response = await fetchImpl(url, {headers: UA, redirect: 'follow'});
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  return response.text();
}

// OpenAI 价格页把价目表塞进 RSC 流：`[1,[[0,"模型"]],[0,输入],[0,缓存],[0,输出]]`。
// 同一个模型重复出现（标准 / 批量 / 长上下文 / 优先），只取第一次出现的标准价。
function parseOpenai(html) {
  const text = html.replace(/&quot;/g, '"');
  const pattern = /\[1,\[\[0,"([a-z0-9.\-]+)"\],\[0,([\d.]+)\],\[0,([\d.]+)\](?:,\[0,([\d.]+)\])?,?\[0,([\d.]+)\]\]/g;
  const found = new Map();
  for (const match of text.matchAll(pattern)) {
    const [, model, input, cached, , output] = match;
    if (found.has(model) || /-healthcare$|-batch$|-priority$/.test(model)) continue;
    found.set(model, {input: Number(input), cached: Number(cached), output: Number(output)});
  }
  return found;
}

// xAI 把模型目录内嵌成 `globalThis.__XAI_PUBLIC_MODELS__={...}`，价格是 1e-4 美元/百万 token。
function parseXai(html) {
  const marker = html.indexOf('__XAI_PUBLIC_MODELS__=');
  if (marker < 0) throw Error('页面上没有 __XAI_PUBLIC_MODELS__');
  const start = html.indexOf('{', marker);
  let depth = 0;
  let end = -1;
  for (let i = start; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const data = JSON.parse(html.slice(start, end));
  const found = new Map();
  for (const cluster of data.clusterConfigs || []) {
    for (const model of cluster.languageModels || []) {
      if (!model.name || found.has(model.name)) continue;
      // 同一模型会有普通价和长上下文档价两组条目，maxPromptLength 较小的那条是标准价。
      found.set(model.name, {
        input: Number(model.promptTextTokenPrice) / 1e4,
        cached: Number(model.cachedPromptTokenPrice) / 1e4,
        output: Number(model.completionTextTokenPrice) / 1e4,
      });
    }
  }
  return found;
}

// DeepSeek 的价目是一张居中表格，本地表按高峰价（PEAK）存。
// 表格按「缓存命中 / 缓存未命中 / 输出」三段，每段先 off-peak 再 peak，
// 左右两列分别是 flash 与 pro，所以美元数按位置排列是：
//   0.003 0.022 | 0.006 0.044 | 0.15 0.66 | 0.3 1.32 | 0.6 1.98 | 1.2 3.96
// 每个模型的峰值价落在固定下标上。
function parseDeepseek(html) {
  const text = html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').replace(/&quot;/g, '"');
  const found = new Map();
  const head = text.slice(text.indexOf('MODEL'), text.indexOf('PRICING'));
  const models = [...head.matchAll(/deepseek-[a-z0-9.\-]+/g)].map((m) => m[0]);
  const table = text.slice(text.indexOf('PRICING'));
  const cells = [...table.matchAll(/\$([\d.]+)/g)].map((m) => Number(m[1]));
  if (models.length >= 2 && cells.length >= 12) {
    found.set(models[0], {input: cells[6], cached: cells[2], output: cells[10]});
    found.set(models[1], {input: cells[7], cached: cells[3], output: cells[11]});
  }
  return found;
}

// ECNU 用 credits 计费：miss / hit / output 三个单价，hit 是 miss 的 1/10。
function parseEcnu(html) {
  const text = html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').replace(/&quot;/g, '"');
  const found = new Map();
  for (const match of text.matchAll(/ecnu-(plus|max)\|按 token\|(\d+) credits \/ 1M tokens\|(\d+) credits \/ 1M tokens\|(\d+) credits \/ 1M tokens/g)) {
    found.set(`ecnu-${match[1]}`, {miss: Number(match[2]), hit: Number(match[3]), output: Number(match[4])});
  }
  return found;
}

// Gemini 文档按模型分节，每节里 Standard 表格的单元格是
// `* Input price * Free of charge * $0.75 through December 31, 2026. ...`，
// 取第一个美元数就是当前生效价（后面的 “starting <日期>” 是未来调价）。
function parseGemini(html) {
  const text = html.replace(/&quot;/g, '"').replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').replace(/\s+/g, ' ');
  const found = new Map();
  for (const match of text.matchAll(/gemini-[0-9.]+-[a-z]+/g)) {
    const id = match[0];
    if (found.has(id)) continue;
    const section = text.slice(match.index, match.index + 2600);
    const input = /Input price \* [^$]{0,40}\$([\d.]+)/.exec(section);
    const output = /Output price[^$]{0,80}\$([\d.]+)/.exec(section);
    const cached = /Context caching price[^$]{0,80}\$([\d.]+)/.exec(section);
    if (input && output) found.set(id, {input: Number(input[1]), cached: cached ? Number(cached[1]) : 0, output: Number(output[1])});
  }
  return found;
}

const PROVIDERS = [
  {key: 'openai', label: 'OpenAI', url: 'https://developers.openai.com/api/docs/pricing', parse: parseOpenai, module: 'token-pricing.mjs', unit: '$'},
  {key: 'xai', label: 'xAI', url: 'https://docs.x.ai/docs/models', parse: parseXai, module: 'token-pricing.mjs', unit: '$'},
  {key: 'deepseek', label: 'DeepSeek', url: 'https://api-docs.deepseek.com/quick_start/pricing/', parse: parseDeepseek, module: 'token-pricing.mjs', unit: '$'},
  {key: 'gemini', label: 'Gemini', url: 'https://aistudio.google.com/docs/pricing', parse: parseGemini, module: 'token-pricing.mjs', unit: '$'},
  {key: 'ecnu', label: 'ECNU', url: 'https://developer.ecnu.edu.cn/vitepress/llm/limit.html', parse: parseEcnu, module: 'ecnu-pricing.mjs', unit: 'credits'},
];

async function loadLocal(moduleName) {
  const file = path.join(repo, 'src', moduleName);
  return (await import(pathToFileURL(file).href + `?t=${Date.now()}`));
}

// 本地表里只存在于别的模块中的模型（比如 ecnu 在 ecnu-pricing.mjs，也有 token-pricing 里的
// ecnu-max 美元近似值）需要合并判断，否则会一直报「缺价」。
// 本地价格只从 src/model-prices.mjs 读，那是唯一的定义源。
async function localRates() {
  const prices = await loadLocal('model-prices.mjs');
  const rates = new Map();
  for (const [model, rate] of Object.entries(prices.TOKEN_RATES)) {
    rates.set(model, {input: rate.input, cached: rate.cached, output: rate.output});
  }
  // ecnu-max 在直连表里有美元折算值，计入美元比对。
  for (const [model, rate] of Object.entries(prices.ECNU_MAX_USD_PROXY || {})) {
    rates.set(model, {input: rate.input, cached: rate.cached, output: rate.output});
  }
  // Gemini 按调用时间生效，比对时取当前这一档。
  for (const [model, schedule] of Object.entries(prices.GEMINI_PRICE_SCHEDULES || {})) {
    const active = schedule.filter((stage) => new Date().toISOString().slice(0, 10) >= stage.from).at(-1) || schedule[0];
    rates.set(model, {input: active.rate.input, cached: active.rate.cached, output: active.rate.output});
  }
  return {rates, credits: new Map(Object.entries(prices.ECNU_CREDIT_RATES || {})), date: prices.PRICE_DATE};
}

function diffDollar(remote, local) {
  const rows = [];
  for (const [model, want] of remote) {
    const have = local.get(model);
    if (!have) { rows.push({model, kind: 'missing', remote: want}); continue; }
    const changed = ['input', 'cached', 'output'].filter((key) => Math.abs((have[key] ?? 0) - want[key]) > 1e-9);
    if (changed.length) rows.push({model, kind: 'changed', fields: changed.map((key) => ({field: key, local: have[key], remote: want[key]}))});
  }
  return rows;
}

export async function checkPrices({fetchImpl = fetch, onlyModel} = {}) {
  const local = await localRates();
  const results = [];
  for (const provider of PROVIDERS) {
    try {
      let remote = provider.parse(await get(provider.url, fetchImpl));
      if (!remote.size) throw Error('页面上没有解析到价格');
      // 官方页会列出大量本地没用到的模型；只核对本地表里已有的，
      // 外加调用方点名的模型，避免「缺价」被无关条目淹没。
      const known = provider.key === 'ecnu' ? local.credits.keys() : local.rates.keys();
      const tracked = new Set(known);
      if (onlyModel) for (const id of onlyModel) if (remote.has(id)) tracked.add(id);
      remote = new Map([...remote].filter(([id]) => tracked.has(id)));
      const diffs = provider.key === 'ecnu'
        ? diffCredits(remote, local.credits)
        : diffDollar(remote, local.rates);
      results.push({...pick(provider), status: 'ok', checked: remote.size, diffs});
    } catch (error) {
      results.push({...pick(provider), status: 'unavailable', error: error.message});
    }
  }
  return {checkedAt: new Date().toISOString(), localDate: local.date, results};
}

function diffCredits(remote, local) {
  const rows = [];
  for (const [model, want] of remote) {
    const have = local.get(model);
    if (!have) { rows.push({model, kind: 'missing', remote: want}); continue; }
    const changed = ['miss', 'hit', 'output'].filter((key) => have[key] !== want[key]);
    if (changed.length) rows.push({model, kind: 'changed', fields: changed.map((key) => ({field: key, local: have[key], remote: want[key]}))});
  }
  return rows;
}

const pick = ({key, label, unit}) => ({key, label, unit});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 额外要核对的模型可以写在参数里：node scripts/check-model-prices.mjs grok-4.3
  const onlyModel = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  const report = await checkPrices({onlyModel});
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const result of report.results) {
      if (result.status === 'unavailable') {
        console.log(`${result.label}: 无法核对（${result.error}）`);
        continue;
      }
      const unit = result.unit === 'credits' ? ' credits' : '';
      if (!result.diffs.length) {
        console.log(`${result.label}: 一致（核对 ${result.checked} 个）`);
        continue;
      }
      console.log(`${result.label}: ${result.diffs.length} 处差异（核对 ${result.checked} 个）`);
      for (const row of result.diffs) {
        if (row.kind === 'missing') {
          const want = row.remote;
          console.log(`  缺价 ${row.model}: 官方 ${[want.input ?? want.miss, want.cached ?? want.hit, want.output].join('/')}${unit}`);
        } else {
          console.log(`  调价 ${row.model}: ${row.fields.map((f) => `${f.field} ${f.local}→${f.remote}`).join(', ')}`);
        }
      }
    }
  }
}
