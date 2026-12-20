// 全部模型的价格只在这里定义。各计费函数（token-pricing / harness-usage /
// ecnu-pricing）从这里取费率，不再各写一份。
//
// 之前 DeepSeek 的费率在 token-pricing 和 ecnu-pricing 各有一份，ECNU 的
// credits 在 ecnu-pricing 和 harness-usage 各有一份，改一次漏一处；GLM 的
// 单价还只写在 harness-usage 里。这里按「厂商 → 模型」归类，一处改动全线生效。
//
// 单位：美元 / 百万 token，PEAK 高峰价（off-peak 由调用方按各家的时段规则折半）。
// ECNU 例外，用 credits / 百万 token。
// 价格核对见 scripts/check-model-prices.mjs。

export const PRICE_DATE = '2026-12-07';

export const PRICE_SOURCES = Object.freeze({
  openai: 'https://developers.openai.com/api/docs/pricing',
  deepseek: 'https://api-docs.deepseek.com/quick_start/pricing/',
  xai: 'https://docs.x.ai/docs/models',
  gemini: 'https://aistudio.google.com/docs/pricing',
  glm: 'https://docs.z.ai/guides/overview/pricing',
  ecnu: 'https://developer.ecnu.edu.cn/vitepress/llm/limit.html',
  codex: 'https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing',
});

// 直连 API 的按量计价。`fast` 是同模型的加速档倍数，`sessionLong` 表示
// 超过 272K 上下文的会话按长上下文档计价。
export const TOKEN_RATES = {
  'gpt-6.2-astra': {input: 8, cached: .4, output: 40, fast: 2},
  'gpt-6.2-sol': {input: 2, cached: .1, output: 10, fast: 2},
  'gpt-6-astra': {input: 10, cached: 1, output: 50, fast: 2},
  'gpt-6.1-sol': {input: 2, cached: .1, output: 10, fast: 2},
  'gpt-6.1-terra': {input: 1, cached: .05, output: 5, fast: 2},
  'gpt-6-sol': {input: 2, cached: .2, output: 10, fast: 2},
  'gpt-6-luna': {input: .1, cached: .01, output: .5, fast: 2},
  'gpt-5.6-sol': {input: 5, cached: .5, output: 30, fast: 2},
  'gpt-5.6-terra': {input: 2, cached: .2, output: 12, fast: 2},
  'gpt-5.6-luna': {input: .2, cached: .02, output: 1.2, fast: 2},
  'gpt-5.5': {input: 5, cached: .5, output: 30, sessionLong: true},
  'gpt-5.4': {input: 2.5, cached: .25, output: 15, sessionLong: true},
  'gpt-5.4-mini': {input: .75, cached: .075, output: 4.5},
  'gpt-5.2': {input: 1.75, cached: .175, output: 14},

  // DeepSeek：官方主名是 deepseek-flash，v4.1-flash 是版本名，v4-flash 是旧名。
  'deepseek-flash': {input: .3, cached: .006, output: 1.2},
  'deepseek-v4.1-flash': {input: .3, cached: .006, output: 1.2},
  'deepseek-v4-flash': {input: .3, cached: .006, output: 1.2},
  'deepseek-v4-pro': {input: 1.32, cached: .044, output: 3.96},

  // xAI：4.5 的缓存读 $0.30，4.6 与 4.7 是 $0.50。
  'grok-4.7': {input: 2, cached: .5, output: 6},
  'grok-4.6': {input: 2, cached: .5, output: 6},
  'grok-4.5': {input: 2, cached: .3, output: 6},

  // 智谱。官方只给这两个档位的美元价。
  'glm-5.3': {input: 1.4, cached: .26, output: 4.4},
  'glm-5.3-flash': {input: .15, cached: .03, output: .5},
  'glm-5.3-flashx': {input: .37, cached: .075, output: 1.25},

  // 免费通道：单价为 0 也要显式记录，否则会被当成「无价格」而显示为未计价。
  'longcat-2.5-free': {input: 0, cached: 0, output: 0},
  'longcat-2.5-preview-free': {input: 0, cached: 0, output: 0},
  'longcat-2.0-free': {input: 0, cached: 0, output: 0},
  'longcat-2.5-preview': {input: .3, cached: .006, output: 1.2},
  'longcat-2.0': {input: .3, cached: .006, output: 1.2},
  'hy4-flash-free': {input: 0, cached: 0, output: 0},
  'muse-spark-1.1': {input: 1.25, cached: .15, output: 4.25},
  'muse-spark-1.2': {input: 1.25, cached: .15, output: 4.25},
  'muse-spark-1.3': {input: 1.25, cached: .15, output: 4.25},
  'muse-spark-open': {input: 1.25, cached: .15, output: 4.25},
  'muse-spark-1.2-contributor': {input: .1, cached: .002, output: .2},
  'muse-spark-1.3-contributor': {input: .1, cached: .002, output: .2},
  'muse-spark-1.2-contributor-free': {input: 0, cached: 0, output: 0},
  'muse-spark-1.3-contributor-free': {input: 0, cached: 0, output: 0},
  'muse-ember-1.1': {input: .07, cached: .002, output: .35},
  'muse-ember-1.0': {input: .1, cached: .004, output: .5},
  'muse-wonder-1.0': {input: 4, cached: .2, output: 20},
};

// Gemini 的价目按日期切换，必须按调用时间取值，不能只存当前价。
export const GEMINI_PRICE_SCHEDULES = {
  'gemini-4-hydrogen': [
    {from: '0000-01-01', rate: {input: 1.5, cached: .075, output: 7.5}},
  ],
  'gemini-4-argon': [
    {from: '0000-01-01', rate: {input: 2, cached: .1, output: 10}},
    {from: '2026-12-01', rate: {input: 4, cached: .2, output: 20}},
  ],
  'gemini-3.8-flash': [
    {from: '0000-01-01', rate: {input: .75, cached: .075, output: 3.75}},
    {from: '2027-01-01', rate: {input: 1.5, cached: .15, output: 7.5}},
  ],
};

// ECNU 用 credits 计费，不是美元：miss 是缓存未命中、hit 是命中（官方为 miss 的 1/10）。
export const ECNU_CREDIT_RATES = {
  'ecnu-max': {miss: 300, hit: 30, output: 1200},
  'ecnu-plus': {miss: 80, hit: 8, output: 320},
};

// ecnu-max 在直连表里没有美元价，统计时按 DeepSeek flash 折算（见 harness-usage）。
export const ECNU_MAX_USD_PROXY = {'ecnu-max': TOKEN_RATES['deepseek-flash']};

const holidays2026=[['01-01','01-03'],['02-15','02-23'],['04-04','04-06'],['05-01','05-05'],['06-19','06-21'],['09-25','09-27'],['10-01','10-07']];
export const isChinaHoliday=date=>date.startsWith('2026-')&&holidays2026.some(([from,to])=>date.slice(5)>=from&&date.slice(5)<=to);

// The ECNU developer platform changed its peak window on 2026-11-30.
// Select by request date so older sessions retain their historical tariff.
export function ecnuPeak(time){
  const local=new Date(time+8*3600000);
  const day=local.getUTCDay(),hour=local.getUTCHours();
  if(day===0||day===6||hour<8)return false;
  const date=local.toISOString().slice(0,10);
  if(date>='2026-11-30')return hour<22;
  if(date>='2026-09-30')return hour<18&&(date<'2026-10-01'||date>'2026-10-07');
  if(date>='2026-09-18')return hour<23;
  return hour<18&&!isChinaHoliday(date);
}

