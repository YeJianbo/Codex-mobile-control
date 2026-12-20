// Pi provider/model management for the console settings page.
//
// Pi reads ~/.pi/agent/models.json at process start, so this is the one place a
// user can add a provider or a model without hand-editing that file. The server
// owns validation and writing; this module only renders and collects input.
//
// Secrets: the key field is write-only. It is never read back from the server
// (the API returns only the credential reference), and an empty field means
// "keep the existing credential".

const PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "mistral-conversations",
];

// Sign in with ChatGPT only exists on the gateway machine's own loopback page,
// and only over the origin Pi itself sends the user to. The server keeps its own
// assertCrossHarnessLocal check; this is the UI half of the same boundary.
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
// Pi's bundled openai-chatgpt flow authorizes at this host. Any other origin in
// an authorization URL is not an OpenAI consent page, so it is never offered.
const OPENAI_AUTH_ORIGIN = "https://auth.openai.com";

export function createPiProviderManager({ $, api, run, toast, errorMessage }) {
  let providers = [];
  let editing = null;
  let openAI = null;
  let authProblem = "";
  let attemptOpen = false;
  let signingIn = false;
  let checking = false;
  let refreshing = false;
  let callbackRequired = false;
  let loadSeq = 0;

  // Origin check for the authorization URL Pi returned. URL.origin already
  // normalizes default ports and case; a string prefix comparison would accept
  // https://auth.openai.com.attacker.example.
  function authOriginOf(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.origin : "";
    } catch {
      return "";
    }
  }
  const isTrustedAuthUrl = (value) => authOriginOf(value) === OPENAI_AUTH_ORIGIN;

  function statusText(status) {
    if (!status) return "";
    if (!status.authorized) return "";
    if (status.authType === "oauth" && status.subscription) {
      return status.expiresAt ? `授权到 ${status.expiresAt.slice(0, 10)} 到期。` : "";
    }
    if (status.authType === "oauth") return "该授权不含 ChatGPT 方案用量，模型可能无法调用。";
    return "当前使用 API Key。";
  }

  function badgeText(status) {
    if (!status) return "读取中";
    if (!status.authorized) return "未授权";
    if (status.authType === "oauth" && status.subscription) return "ChatGPT 订阅";
    if (status.authType === "oauth") return "已登录";
    return "API Key";
  }

  function renderOpenAI() {
    const card = $("piOpenAIAuth");
    card.hidden = !LOOPBACK_HOSTS.includes(location.hostname);
    if (card.hidden) return;
    const status = openAI;
    const authorized = Boolean(status?.authorized);
    const keyStillActive = authorized && status.authType === "api_key";
    $("piOpenAIAuthBadge").textContent = authProblem ? "未授权" : keyStillActive ? badgeText(status) : signingIn ? "授权中" : badgeText(status);
    // While an OAuth attempt runs the existing key keeps working; say so instead
    // of leaving a blank line that implies the key was replaced.
    $("piOpenAIAuthStatus").textContent = authProblem || (signingIn ? (keyStillActive ? statusText(status) : "") : statusText(status));
    // One attempt at a time: while this page's attempt is still on the server,
    // only checking or cancelling it is offered. A second sign-in would collide
    // with Pi's fixed loopback callback port.
    $("piOpenAISignIn").hidden = authorized || attemptOpen;
    $("piOpenAISignIn").disabled = attemptOpen || refreshing;
    // An API key is a separate credential. Signing in with ChatGPT is only ever
    // offered as this explicit switch, never applied on its own.
    $("piOpenAISwitch").hidden = !keyStillActive || attemptOpen;
    $("piOpenAISwitch").disabled = attemptOpen || refreshing;
    $("piOpenAICheck").hidden = !attemptOpen;
    $("piOpenAICheck").disabled = checking;
    $("piOpenAIRefresh").hidden = !(authorized && status.authType === "oauth");
    $("piOpenAIRefresh").disabled = refreshing || attemptOpen;
    $("piOpenAICancel").hidden = !attemptOpen;
    $("piOpenAICancel").disabled = !attemptOpen;
    $("piOpenAISignOut").hidden = !authorized;
    $("piOpenAISignOut").disabled = attemptOpen || refreshing;
    $("piOpenAIAuthLink").hidden = !signingIn;
    const anchor = $("piOpenAIAuthAnchor");
    // The href is only ever set after the origin check; a rejected URL leaves no
    // clickable link and no partial value behind.
    anchor.hidden = !isTrustedAuthUrl(anchor.dataset.url || "");
    $("piOpenAIAuthCallback").hidden = !(signingIn && callbackRequired);
    $("piOpenAICallbackSubmit").disabled = !signingIn;
    $("piOpenAICallbackToggle").hidden = !signingIn || callbackRequired;
    $("piOpenAICallbackToggle").disabled = !signingIn;
  }

  function startSignIn(authorizationUrl) {
    const anchor = $("piOpenAIAuthAnchor");
    attemptOpen = true;
    if (!isTrustedAuthUrl(authorizationUrl)) {
      delete anchor.dataset.url;
      anchor.removeAttribute("href");
      signingIn = false;
      callbackRequired = false;
      // The server attempt is real even though its URL was refused, so the user
      // can cancel it here instead of retrying into the same busy callback port.
      authProblem = "授权地址不是 OpenAI 官方页面。可取消后重试。";
      renderOpenAI();
      return;
    }
    authProblem = "";
    anchor.dataset.url = authorizationUrl;
    anchor.href = authorizationUrl;
    signingIn = true;
    // A loopback callback normally ends the flow without any input here; the
    // manual field is only a fallback for a gateway reached from another device,
    // which is exactly the case this page cannot see. It starts hidden.
    callbackRequired = false;
    renderOpenAI();
  }

  function endSignIn() {
    signingIn = false;
    callbackRequired = false;
    const anchor = $("piOpenAIAuthAnchor");
    delete anchor.dataset.url;
    anchor.removeAttribute("href");
    $("piOpenAICallbackUrl").value = "";
  }

  // Only a completed OAuth grant settles the attempt. An API key keeps
  // authorized=true during the OAuth flow, so that value alone must not close
  // the card: the loopback callback has not happened yet and the server still
  // holds Pi's fixed callback port. A subscription:false OAuth grant is still a
  // real sign-in and settles normally.
  const settlesAttempt = (status) => Boolean(status?.authorized) && status.authType === "oauth";

  // One authorization check, shared by the button and the window-focus hint.
  // There is no interval: the browser calls this once when the consent page
  // hands focus back, and the user can always ask again with 检查授权.
  async function checkAuthorization() {
    if (checking) return;
    checking = true;
    renderOpenAI();
    try {
      const result = await api("/api/pi/openai/status");
      const status = result.status || null;
      authProblem = "";
      openAI = status;
      if (settlesAttempt(status)) {
        // The loopback callback already reached the gateway; stop waiting and
        // drop the one-time URL so a stale link cannot be reused.
        attemptOpen = false;
        endSignIn();
      }
    } catch (error) {
      // Kept in authProblem so the next render keeps this text instead of
      // replacing it with the (unknown) status wording.
      authProblem = `读取 ChatGPT 授权状态失败：${errorMessage(error)}`;
    } finally {
      checking = false;
      renderOpenAI();
    }
  }

  async function loadOpenAI() {
    const card = $("piOpenAIAuth");
    if (!LOOPBACK_HOSTS.includes(location.hostname)) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    try {
      const result = await api("/api/pi/openai/status");
      authProblem = "";
      openAI = result.status || null;
      if (settlesAttempt(openAI)) {
        attemptOpen = false;
        endSignIn();
      }
    } catch (error) {
      authProblem = `读取 ChatGPT 授权状态失败：${errorMessage(error)}`;
    }
    renderOpenAI();
  }

  async function load() {
    const seq = ++loadSeq;
    try {
      const result = await api("/api/pi/providers");
      if (seq !== loadSeq) return;
      providers = result.providers || [];
      render();
    } catch (error) {
      if (seq !== loadSeq) return;
      $("piProviderStatus").textContent = `读取 Pi 配置失败：${errorMessage(error)}`;
    }
    await loadOpenAI();
  }

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  function modelRow(model = {}) {
    const row = el("div", "pi-model-row");
    const id = el("input");
    id.placeholder = "模型 id";
    id.value = model.id || "";
    id.dataset.field = "id";
    id.required = true;
    id.spellcheck = false;

    const name = el("input");
    name.placeholder = "显示名称（可选）";
    name.value = model.name || "";
    name.dataset.field = "name";

    const context = el("input");
    context.type = "number";
    context.min = "0";
    context.placeholder = "上下文窗口";
    context.value = Number.isFinite(model.contextWindow) ? String(model.contextWindow) : "";
    context.dataset.field = "contextWindow";

    const maxTokens = el("input");
    maxTokens.type = "number";
    maxTokens.min = "0";
    maxTokens.placeholder = "最大输出";
    maxTokens.value = Number.isFinite(model.maxTokens) ? String(model.maxTokens) : "";
    maxTokens.dataset.field = "maxTokens";

    const reasoningLabel = el("label", "pi-model-check");
    const reasoning = el("input");
    reasoning.type = "checkbox";
    reasoning.checked = model.reasoning === true;
    reasoning.dataset.field = "reasoning";
    reasoningLabel.append(reasoning, document.createTextNode("支持推理"));

    const imageLabel = el("label", "pi-model-check");
    const image = el("input");
    image.type = "checkbox";
    image.checked = Array.isArray(model.input) && model.input.includes("image");
    image.dataset.field = "image";
    imageLabel.append(image, document.createTextNode("支持图片"));

    const remove = el("button", "button secondary compact", "删除");
    remove.type = "button";
    remove.addEventListener("click", () => {
      if (row.parentElement && row.parentElement.children.length === 1) {
        toast("至少保留一个模型");
        return;
      }
      row.remove();
    });

    row.append(id, name, context, maxTokens, reasoningLabel, imageLabel, remove);
    return row;
  }

  function readModelRows() {
    return [...$("piProviderModels").querySelectorAll(".pi-model-row")].map((row) => {
      const value = (field) => row.querySelector(`[data-field="${field}"]`);
      const number = (field) => {
        const raw = value(field).value.trim();
        const parsed = Number(raw);
        return raw && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
      };
      return {
        id: value("id").value.trim(),
        name: value("name").value.trim() || undefined,
        contextWindow: number("contextWindow"),
        maxTokens: number("maxTokens"),
        reasoning: value("reasoning").checked,
        input: value("image").checked ? ["text", "image"] : ["text"],
      };
    });
  }

  function resetForm() {
    editing = null;
    $("piProviderForm").hidden = true;
    $("piProviderFormTitle").textContent = "新增供应商";
    $("piProviderId").value = "";
    $("piProviderId").disabled = false;
    $("piProviderName").value = "";
    $("piProviderBaseUrl").value = "";
    $("piProviderApi").value = PROTOCOLS[0];
    $("piProviderApiKey").value = "";
    $("piProviderModels").replaceChildren(modelRow());
  }

  function startCreate() {
    resetForm();
    $("piProviderForm").hidden = false;
    $("piProviderId").focus();
  }

  function startEdit(provider) {
    resetForm();
    editing = provider.id;
    $("piProviderFormTitle").textContent = `编辑供应商：${provider.name || provider.id}`;
    $("piProviderId").value = provider.id;
    // The id is the key Pi stores models under; renaming would orphan the old
    // entry, so it stays fixed while editing.
    $("piProviderId").disabled = true;
    $("piProviderName").value = provider.name || "";
    $("piProviderBaseUrl").value = provider.baseUrl || "";
    $("piProviderApi").value = PROTOCOLS.includes(provider.api) ? provider.api : PROTOCOLS[0];
    $("piProviderApiKey").value = "";
    $("piProviderApiKey").placeholder = provider.usesCredential
      ? `沿用 ${provider.credentialRef || "现有凭据"}`
      : "沿用现有 API Key";
    $("piProviderModels").replaceChildren(...(provider.models.length ? provider.models.map(modelRow) : [modelRow()]));
    $("piProviderForm").hidden = false;
    $("piProviderForm").scrollIntoView({ block: "center" });
  }

  function render() {
    const list = $("piProviderList");
    list.replaceChildren();
    $("piProviderStatus").textContent = providers.length ? "" : "还没有 Pi 供应商。点击“新增供应商”开始配置。";
    for (const provider of providers) {
      const card = el("article", "pi-provider-card");
      const head = el("div", "pi-provider-head");
      head.append(el("strong", null, provider.name || provider.id), el("span", "muted", provider.id));
      if (provider.usesCredential) head.append(el("span", "pi-provider-badge", provider.credentialRef || "凭据引用"));
      if (provider.compat) head.append(el("span", "pi-provider-badge", "已套用端点兼容设置"));

      const meta = el("p", "muted", `${provider.baseUrl} · ${provider.api} · ${provider.models.length} 个模型`);
      const models = el("ul", "pi-provider-models");
      for (const model of provider.models) {
        const item = el("li", null, model.name || model.id);
        const notes = [
          model.id !== (model.name || model.id) ? model.id : "",
          Number.isFinite(model.contextWindow) ? `${model.contextWindow} 上下文` : "",
          model.reasoning ? "推理" : "",
          Array.isArray(model.input) && model.input.includes("image") ? "图片" : "",
        ].filter(Boolean);
        if (notes.length) item.append(el("span", "muted", ` — ${notes.join(" · ")}`));
        models.append(item);
      }

      const actions = el("div", "pi-provider-actions");
      const edit = el("button", "button secondary compact", "编辑");
      edit.type = "button";
      edit.addEventListener("click", () => startEdit(provider));
      const remove = el("button", "button secondary compact danger", "删除");
      remove.type = "button";
      remove.addEventListener("click", () => {
        if (!window.confirm(`删除供应商“${provider.name || provider.id}”及其 ${provider.models.length} 个模型？`)) return;
        run(async () => {
          const result = await api(`/api/pi/providers/${encodeURIComponent(provider.id)}`, { method: "DELETE" });
          providers = result.providers || [];
          if (editing === provider.id) resetForm();
          render();
          toast("供应商已删除");
        });
      });
      actions.append(edit, remove);
      card.append(head, meta, models, actions);
      list.append(card);
    }
  }

  // Re-reads providers after a model refresh so the list on the page reflects
  // what the server actually wrote, without reloading the console.
  async function reloadProviders() {
    const result = await api("/api/pi/providers");
    providers = result.providers || [];
    render();
  }

  async function beginSignIn() {
    run(async () => {
      const result = await api("/api/pi/openai/sign-in", { method: "POST", body: {} });
      openAI = result.status || openAI;
      startSignIn(result.authorizationUrl || "");
    }, $("piOpenAISignIn"));
  }

  // Cancels only when this page has an attempt open. The server side is already
  // idempotent, but gating here keeps a stray click from clearing an attempt
  // another tab started.
  function maybeCancelAttempt() {
    if (!attemptOpen) return;
    run(async () => {
      const result = await api("/api/pi/openai/sign-in/cancel", { method: "POST", body: {} });
      openAI = result.status || null;
      authProblem = "";
      attemptOpen = false;
      endSignIn();
      renderOpenAI();
      toast("已取消 OpenAI 授权");
    }, $("piOpenAICancel"));
  }

  // One focus-driven status check while an attempt is open. The consent page
  // hands focus back after the loopback callback; there is no interval, and an
  // already-authorized card never re-requests on focus.
  function bindFocusCheck() {
    window.addEventListener("focus", () => {
      if (!attemptOpen || checking) return;
      if (!LOOPBACK_HOSTS.includes(location.hostname)) return;
      void checkAuthorization();
    });
  }

  function bindOpenAI() {
    $("piOpenAISignIn").addEventListener("click", () => {
      if (attemptOpen) return;
      beginSignIn();
    });
    // The API key stays in place until this switch is used; an explicit ChatGPT
    // sign-in is the only thing that replaces it, through the same auth contract.
    $("piOpenAISwitch").addEventListener("click", () => {
      if (attemptOpen) return;
      beginSignIn();
    });
    $("piOpenAICheck").addEventListener("click", () => void checkAuthorization());
    $("piOpenAICancel").addEventListener("click", () => {
      maybeCancelAttempt();
    });
    $("piOpenAICallbackToggle").addEventListener("click", () => {
      if (!signingIn) return;
      callbackRequired = true;
      renderOpenAI();
      $("piOpenAICallbackUrl").focus();
    });
    $("piOpenAICallbackSubmit").addEventListener("click", () => {
      const field = $("piOpenAICallbackUrl");
      const value = field.value.trim();
      if (!value) return toast("请粘贴浏览器最终的跳转地址");
      if (!/^https?:\/\//i.test(value)) return toast("跳转地址必须以 http:// 或 https:// 开头");
      run(async () => {
        try {
          const result = await api("/api/pi/openai/sign-in/callback", { method: "POST", body: { url: value } });
          openAI = result.status || null;
          endSignIn();
          renderOpenAI();
          toast("ChatGPT 授权已完成");
          await reloadProviders();
        } finally {
          // Never keep a credential-bearing URL in the field, even on failure.
          field.value = "";
        }
      }, $("piOpenAICallbackSubmit"));
    });
    $("piOpenAIRefresh").addEventListener("click", () => {
      if (refreshing) return;
      refreshing = true;
      renderOpenAI();
      run(async () => {
        try {
          const result = await api("/api/pi/openai/models/refresh", { method: "POST", body: {} });
          openAI = result.status || openAI;
          renderOpenAI();
          // The models land in models.json; the provider list is the same read
          // the page already uses, so refreshing it needs no page reload.
          await reloadProviders();
          toast(`已刷新 ${result.models?.length ?? 0} 个 OpenAI 模型`);
        } finally {
          refreshing = false;
          renderOpenAI();
        }
      });
    });
    $("piOpenAISignOut").addEventListener("click", () => {
      if (signingIn) return;
      run(async () => {
        const result = await api("/api/pi/openai/sign-out", { method: "POST", body: {} });
        openAI = result.status || null;
        endSignIn();
        renderOpenAI();
        await reloadProviders();
        toast("已退出 ChatGPT 授权");
      }, $("piOpenAISignOut"));
    });
  }

  function bind() {
    $("piProviderAdd").addEventListener("click", startCreate);
    $("piProviderModelAdd").addEventListener("click", () => $("piProviderModels").append(modelRow()));
    $("piProviderCancel").addEventListener("click", resetForm);
    $("piProviderForm").addEventListener("submit", (event) => {
      event.preventDefault();
      const id = $("piProviderId").value.trim();
      if (!id) return toast("请填写供应商标识");
      const models = readModelRows();
      if (!models.length || models.some((model) => !model.id)) return toast("每个模型都需要 id");
      run(async () => {
        const body = {
          baseUrl: $("piProviderBaseUrl").value.trim(),
          api: $("piProviderApi").value,
          models,
        };
        const name = $("piProviderName").value.trim();
        if (name) body.name = name;
        const key = $("piProviderApiKey").value.trim();
        if (key) body.apiKey = key;
        const result = await api(`/api/pi/providers/${encodeURIComponent(id)}`, { method: "PUT", body });
        providers = result.providers || [];
        resetForm();
        render();
        toast("Pi 供应商已保存");
      });
    });
    bindOpenAI();
    bindFocusCheck();
    renderOpenAI();
    resetForm();
  }

  return { bind, load };
}
