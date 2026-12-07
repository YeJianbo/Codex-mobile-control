// 后台断线提示条：接收桌面壳推送的全链路健康快照。
//
// desktop/main.js 在窗口存活期间每 20 秒探测一次 guard/console/relay/gateway，
// 并通过 executeJavaScript 调用 window.codexShellSetHealth(...)。这里负责把它
// 变成页面上一条可操作的横幅，而不是等到用户刷新后直接看到白屏报错。
// 浏览器直接打开控制台时没有桌面壳，脚本静默不做事。
const LABELS = { guard: '守护进程', console: '网页服务', relay: '模型中转', gateway: '网关', publicEntry: '公网入口' };
const STATES = { healthy: '正常', stopped: '未运行', timeout: '无响应', unhealthy: '响应异常', error: '异常', 'wrong-service': '端口被占用', stale: '进程已退出', missing: '缺少文件', disabled: '未启用' };

let banner = null;
let styleInjected = false;

// 样式写进一张表而不是 cssText：安全区内边距、触屏最小高度和高对比模式
// 都无法用内联属性表达。padding-top 用 max() 让刘海屏不被横幅压住，
// 桌面窗口则退回原来的 9px。
function injectStyle() {
  if (styleInjected) return;
  const style = document.createElement('style');
  style.dataset.shellBannerStyle = '1';
  style.textContent = `
.cmc-shell-banner{position:fixed;left:0;right:0;top:0;z-index:2147483000;
  display:flex;align-items:center;gap:10px;
  box-sizing:border-box;
  padding:9px 14px;
  padding-top:max(9px,env(safe-area-inset-top));
  padding-right:max(14px,env(safe-area-inset-right));
  padding-left:max(14px,env(safe-area-inset-left));
  background:#8a3f38;color:#fff;
  font:13px/1.5 "Microsoft YaHei UI","Segoe UI",sans-serif;
  box-shadow:0 2px 10px rgba(0,0,0,.18)}
[data-shell-banner-text]{flex:1;min-width:0}
.cmc-shell-banner button{font:inherit;padding:4px 12px;border-radius:7px;
  border:1px solid rgba(255,255,255,.6);background:transparent;color:#fff;cursor:pointer}
.cmc-shell-banner button[data-shell-banner-dismiss]{padding:4px 10px;border:0;background:rgba(255,255,255,.16)}
.cmc-shell-banner button:hover{background:rgba(255,255,255,.12)}
.cmc-shell-banner button[data-shell-banner-dismiss]:hover{background:rgba(255,255,255,.26)}
.cmc-shell-banner button:focus-visible{outline:2px solid #fff;outline-offset:2px}
@media(pointer:coarse){.cmc-shell-banner button{min-height:44px;min-width:44px}}
@media(forced-colors:active){.cmc-shell-banner{border-bottom:2px solid CanvasText}
  .cmc-shell-banner button{border:1px solid ButtonText;color:ButtonText;background:ButtonFace}
  .cmc-shell-banner button:focus-visible{outline-color:Highlight}}`;
  document.head.append(style);
  styleInjected = true;
}

function ensureBanner() {
  if (banner && banner.isConnected) return banner;
  injectStyle();
  banner = document.createElement('div');
  banner.className = 'cmc-shell-banner';
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  banner.style.display = 'none';

  const text = document.createElement('span');
  text.dataset.shellBannerText = '1';
  const restart = document.createElement('button');
  restart.type = 'button';
  restart.textContent = '重启后台服务';
  restart.addEventListener('click', () => window.codexShell?.restartServices?.());
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.dataset.shellBannerDismiss = '1';
  dismiss.textContent = '知道了';
  dismiss.addEventListener('click', () => { banner.style.display = 'none'; });
  banner.append(text, restart, dismiss);
  document.body.append(banner);
  return banner;
}

function render(health) {
  if (!document.body) return;
  const host = ensureBanner();
  if (!health || !health.services) return;
  if (health.ok) {
    host.style.display = 'none';
    return;
  }
  const broken = (health.blocking || Object.keys(health.services)).map((key) => {
    const value = health.services[key];
    if (!value || value.state === 'healthy' || value.state === 'disabled') return '';
    return `${LABELS[key] || key} ${STATES[value.state] || value.state}`;
  }).filter(Boolean);
  const text = host.querySelector('[data-shell-banner-text]');
  text.textContent = broken.length
    ? `后台服务异常：${broken.join('、')}。手机连接可能已中断。`
    : '后台服务连接异常，手机连接可能已中断。';
  host.style.display = 'flex';
}

// The shell calls this after every probe and when the error page loads.
window.codexShellSetHealth = render;

// Pick up the state that already existed before this script loaded.
if (window.codexShell?.health) {
  window.codexShell.health().then(render).catch(() => {});
}
