// ZCode 原版组件的懒加载门：浏览器打包里返回 mount.tsx，
// jsdom/Node 单测里 import 会失败，返回 null，旧 UI 照常工作。
let cached = null;

export async function loadZcodeMount() {
  if (cached !== null) return cached || null;
  try {
    cached = await import('./mount.tsx');
  } catch {
    cached = false;
  }
  return cached || null;
}
