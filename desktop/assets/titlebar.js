/* Desktop-only single-row titlebar for the Electron shell.
 *
 * Contract with the shell (desktop/main.js + preload.js):
 * - Mounts #cmc-titlebar (data-cmc-titlebar) only in the desktop shell,
 *   which injects assets/titlebar.css + this script after DSH loads.
 *   A browser page never receives either file, so it has no window bar.
 * - If the DSH adapter later mounts its own [data-cmc-titlebar] (or
 *   sets window.__cmcReactTitlebar), this script steps aside.
 * - Menu triggers are plain buttons (keyboard focusable); clicks go to
 *   window.dshChrome.popupMenu with the button rect, and the main
 *   process pops the matching native Menu submenu built from the same
 *   template as the original menu bar. Closing the window never stops
 *   the background services; that behavior is unchanged in main.
 * - Theme: reports {dark, background} to window.dshChrome so main can
 *   paint the native overlay buttons to match. Detection order:
 *   body[data-ds-dark-theme] (DSH's own dark marker), sampled opaque
 *   background luminance of #root/body, then prefers-color-scheme.
 */
(function () {
  if (window.__cmcDesktopTitlebar) return;
  if (window.__cmcReactTitlebar || document.querySelector('[data-cmc-titlebar]')) {
    window.__cmcDesktopTitlebar = true;
    return;
  }
  window.__cmcDesktopTitlebar = true;

  var MENUS = [
    {id: 'console', label: '控制台'},
    {id: 'services', label: '服务'},
    {id: 'phone', label: '手机'},
    {id: 'view', label: '视图'},
  ];

  function bridge() {
    return window.dshChrome || null;
  }

  var bar = document.createElement('div');
  bar.id = 'cmc-titlebar';
  bar.setAttribute('data-cmc-titlebar', '');
  bar.setAttribute('role', 'banner');
  bar.setAttribute('aria-label', '窗口工具栏');
  bar.dataset.theme = 'light';
  bar.dataset.active = 'true';
  bar.dataset.maximized = 'false';

  var nav = document.createElement('nav');
  nav.className = 'cmc-tb-left';
  nav.setAttribute('aria-label', '控制台菜单');
  MENUS.forEach(function (menu) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'cmc-tb-menu';
    button.dataset.cmcMenu = menu.id;
    button.textContent = menu.label;
    button.setAttribute('aria-haspopup', 'menu');
    button.addEventListener('click', function () {
      var api = bridge();
      if (!api || typeof api.popupMenu !== 'function') return;
      var rect = button.getBoundingClientRect();
      api.popupMenu({id: menu.id, x: rect.x, y: rect.bottom, width: rect.width, height: rect.height});
    });
    nav.appendChild(button);
  });

  var spacer = document.createElement('div');
  spacer.className = 'cmc-tb-spacer';
  spacer.setAttribute('aria-hidden', 'true');

  bar.append(nav, spacer);
  document.documentElement.classList.add('cmc-desktop-titlebar');
  document.body.appendChild(bar);

  // Double-clicking a drag area toggles maximize on Windows; the app
  // region handles dragging, this only covers the dblclick affordance
  // on non-interactive parts of the bar.
  bar.addEventListener('dblclick', function (event) {
    var api = bridge();
    if (!api || typeof api.toggleMaximize !== 'function') return;
    if (event.target.closest('button, a, input, select, textarea')) return;
    api.toggleMaximize();
  });

  function parseRgb(value) {
    var match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(value || '');
    if (!match) return null;
    return {r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : Number(match[4])};
  }
  function toHex(rgb) {
    return '#' + [rgb.r, rgb.g, rgb.b].map(function (v) {
      return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    }).join('');
  }
  function sampledDark() {
    var candidates = [];
    var root = document.getElementById('root');
    if (root) candidates.push(getComputedStyle(root).backgroundColor);
    candidates.push(getComputedStyle(document.body).backgroundColor);
    candidates.push(getComputedStyle(document.documentElement).backgroundColor);
    for (var i = 0; i < candidates.length; i++) {
      var rgb = parseRgb(candidates[i]);
      if (rgb && rgb.a > 0.05) {
        var luminance = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
        return {dark: luminance < 0.45, background: rgb};
      }
    }
    return null;
  }
  function isDark() {
    var body = document.body;
    if (body && body.hasAttribute('data-ds-dark-theme')) return true;
    var sampled = sampledDark();
    if (sampled) return sampled.dark;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  var lastReportedTheme = null;
  function reportTheme() {
    var dark = isDark();
    var theme = dark ? 'dark' : 'light';
    if (bar.dataset.theme !== theme) bar.dataset.theme = theme;
    var api = bridge();
    if (!api || typeof api.setOverlayTheme !== 'function') return;
    var rgb = parseRgb(getComputedStyle(bar).backgroundColor);
    var background = rgb ? toHex(rgb) : null;
    var key = String(dark) + '|' + background;
    if (key === lastReportedTheme) return;
    api.setOverlayTheme({dark: dark, background: background});
    lastReportedTheme = key;
  }
  // Mutation/media bursts (pointerdown toggles classes on html/body) must
  // not each force a style recalc via getComputedStyle in the event
  // handler; coalesce them into one report per animation frame.
  var themeFrame = 0;
  function scheduleThemeReport() {
    if (themeFrame) return;
    themeFrame = requestAnimationFrame(function () {
      themeFrame = 0;
      reportTheme();
    });
  }

  function applyState(state) {
    if (!state) return;
    if (typeof state.maximized === 'boolean') bar.dataset.maximized = String(state.maximized);
    if (typeof state.active === 'boolean') bar.dataset.active = String(state.active);
  }

  var api = bridge();
  if (api) {
    if (typeof api.getState === 'function') {
      api.getState().then(applyState).catch(function () {});
    }
    if (typeof api.onStateChange === 'function') api.onStateChange(applyState);
  }
  reportTheme();

  var media = window.matchMedia('(prefers-color-scheme: dark)');
  if (typeof media.addEventListener === 'function') media.addEventListener('change', scheduleThemeReport);
  // DSH (current and new bundles alike) marks dark theme solely with
  // body[data-ds-dark-theme]; class/style can still move the sampled
  // background behind the luminance fallback, so watch only those three.
  var THEME_ATTRIBUTES = ['class', 'style', 'data-ds-dark-theme'];
  new MutationObserver(scheduleThemeReport).observe(document.documentElement, {attributes: true, attributeFilter: THEME_ATTRIBUTES});
  new MutationObserver(scheduleThemeReport).observe(document.body, {attributes: true, attributeFilter: THEME_ATTRIBUTES});

  // React owns #root, not body children; this only re-mounts the same
  // node if something removed it.
  setInterval(function () {
    if (!document.getElementById('cmc-titlebar') && !document.querySelector('[data-cmc-titlebar]:not(#cmc-titlebar)')) {
      document.body.appendChild(bar);
      scheduleThemeReport();
    }
  }, 1500);
})();
