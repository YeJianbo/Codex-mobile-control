// 控制台自愈：连接失败页出现时盯着服务端，一旦恢复就整页重载换取新的本机令牌。
// app.js 在模块初始化时就把 meta 里的令牌读进闭包，重启后旧令牌永远对不上，
// 于是「重新连接」原地重试必然失败，只能手动刷新。
const ERROR_SCREEN = '.boot-error';
const RETRY_BUTTON = '[data-console-retry]';
const GUARD_KEY = 'cmc.recovery';
const MAX_AUTO_RELOADS = 3;

let reloading = false;

const screen = () => document.querySelector(ERROR_SCREEN);

function attempts() {
  return Number(sessionStorage.getItem(GUARD_KEY) || 0) || 0;
}

function bump() {
  try {
    sessionStorage.setItem(GUARD_KEY, String(attempts() + 1));
  } catch {}
}

async function serverAlive() {
  try {
    const response = await fetch('/health', { cache: 'no-store' });
    return response.ok;
  } catch {
    return false;
  }
}

function reloadForFreshToken() {
  if (reloading) return;
  reloading = true;
  location.reload();
}

// 启动成功就把计数清零，下次真的断线时还能再自愈。
if (!screen()) {
  try {
    sessionStorage.removeItem(GUARD_KEY);
  } catch {}
}

document.addEventListener(
  'click',
  event => {
    const button = event.target instanceof Element ? event.target.closest(RETRY_BUTTON) : null;
    if (!button || reloading) return;
    // 服务端在，只是令牌过期：整页重载直接拿到新令牌，比原地重试有用。
    serverAlive().then(alive => {
      if (alive && screen()) reloadForFreshToken();
    });
  },
  true,
);

setInterval(() => {
  if (reloading || document.visibilityState === 'hidden' || !screen()) return;
  if (attempts() >= MAX_AUTO_RELOADS) return;
  serverAlive().then(alive => {
    if (!alive || reloading || !screen()) return;
    bump();
    reloadForFreshToken();
  });
}, 2500);

// 页面重新可见时补一次检查，避免一直在后台空转。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || reloading || !screen()) return;
  if (attempts() >= MAX_AUTO_RELOADS) return;
  serverAlive().then(alive => {
    if (!alive || reloading || !screen()) return;
    bump();
    reloadForFreshToken();
  });
});
