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

export function createPiProviderManager({ $, api, run, toast, errorMessage }) {
  let providers = [];
  let editing = null;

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

  async function load() {
    try {
      const result = await api("/api/pi/providers");
      providers = result.providers || [];
      render();
    } catch (error) {
      $("piProviderStatus").textContent = `读取 Pi 配置失败：${errorMessage(error)}`;
    }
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
    resetForm();
  }

  return { bind, load };
}
