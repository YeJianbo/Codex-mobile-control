import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { listProjects } from "../dist/services/projects.js";
import { OutputDirectoryError } from "../dist/services/threadOutputFiles.js";
import {
  authorizeFilePreviewRequest,
  clearAllFilePreviewGrants,
  getFilePreviewGrant,
  invalidateFilePreviewGrant,
  issueFilePreviewGrant,
  registerPreviewProxy,
} from "../dist/services/previewProxy.js";

async function createPreviewFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-s2-preview-"));
  const dataDir = path.join(root, "data");
  const projectDir = path.join(root, "project");
  const outsideDir = path.join(root, "outside");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(path.join(projectDir, "dist", "styles"), { recursive: true });
  await fs.mkdir(path.join(projectDir, "dist", "scripts"), { recursive: true });
  await fs.mkdir(path.join(projectDir, "dist", "assets"), { recursive: true });
  await fs.mkdir(path.join(projectDir, "docs"), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  await fs.writeFile(
    path.join(projectDir, "dist", "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="styles/app.css"></head><body><script type="module" src="scripts/main.js"></script><img src="assets/logo.png"></body></html>',
  );
  await fs.writeFile(
    path.join(projectDir, "dist", "styles", "app.css"),
    "body { background: url('../assets/logo.png'); }",
  );
  await fs.writeFile(
    path.join(projectDir, "dist", "scripts", "main.js"),
    "import './helper.js'; export const ok = true;",
  );
  await fs.writeFile(
    path.join(projectDir, "dist", "scripts", "helper.js"),
    "export const helper = 1;",
  );
  await fs.writeFile(path.join(projectDir, "dist", "assets", "logo.png"), "PNG_DATA");
  await fs.writeFile(path.join(projectDir, "dist", ".hidden.json"), '{"hidden":true}');
  await fs.writeFile(path.join(projectDir, "dist", "source.ts"), "export const secret = 1;");
  await fs.writeFile(path.join(projectDir, "docs", "notes.txt"), "hello preview");
  await fs.writeFile(path.join(projectDir, "docs", "图 预览.png"), "PNG_SPACE");
  await fs.writeFile(path.join(projectDir, "other.txt"), "unauthorized sibling");
  await fs.writeFile(path.join(projectDir, ".env"), "TEST_TOKEN=fixture_only");
  await fs.writeFile(path.join(outsideDir, "outside.png"), "OUTSIDE");

  let symlinkCreated = false;
  try {
    await fs.symlink(
      outsideDir,
      path.join(projectDir, "dist", "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }

  const prevHome = process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME = dataDir;
  const config = {
    host: "127.0.0.1",
    port: 0,
    token: "fixture-token",
    projectRoots: [projectDir],
    https: { enabled: false },
  };
  const [project] = await listProjects(config);
  assert(project, "expected fixture project to resolve from projectRoots");
  const projectId = project.id;

  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof OutputDirectoryError) {
      return reply.code(409).send({ error: error.message, kind: "directory" });
    }
    return reply.code(500).send({ error: error instanceof Error ? error.message : String(error) });
  });
  registerPreviewProxy(app, config);

  return {
    root,
    projectDir,
    projectId,
    config,
    app,
    symlinkCreated,
    async cleanup() {
      clearAllFilePreviewGrants();
      await app.close();
      if (prevHome === undefined) delete process.env.CODEX_MOBILE_CONTROL_HOME;
      else process.env.CODEX_MOBILE_CONTROL_HOME = prevHome;
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test("ordinary single file preview allows authorized file and rejects sibling files in same project", async () => {
  const fixture = await createPreviewFixture();
  try {
    const issueRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "docs/notes.txt" },
    });
    assert.equal(issueRes.statusCode, 200);
    const { url } = issueRes.json();
    const grantId = url.split("/")[3];
    const stored = getFilePreviewGrant(grantId);
    assert.equal(stored?.mode, "single");
    assert.equal(stored?.normalizedPath, "docs/notes.txt");

    const okRes = await fixture.app.inject({ method: "GET", url });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body, "hello preview");

    const dlRes = await fixture.app.inject({ method: "GET", url: `${url}?download=1` });
    assert.equal(dlRes.statusCode, 200);
    assert.match(dlRes.headers["content-disposition"] ?? "", /attachment; filename\*=UTF-8''notes\.txt/);

    // Non-rewritable files stream off disk with single-range support (S2).
    const rangeRes = await fixture.app.inject({ method: "GET", url, headers: { range: "bytes=0-4" } });
    assert.equal(rangeRes.statusCode, 206);
    assert.equal(rangeRes.body, "hello");
    assert.equal(rangeRes.headers["content-range"], `bytes 0-4/${"hello preview".length}`);
    assert.equal(rangeRes.headers["accept-ranges"], "bytes");
    const suffixRes = await fixture.app.inject({ method: "GET", url, headers: { range: "bytes=-7" } });
    assert.equal(suffixRes.statusCode, 206);
    assert.equal(suffixRes.body, "preview");
    const beyondRes = await fixture.app.inject({ method: "GET", url, headers: { range: "bytes=999-" } });
    assert.equal(beyondRes.statusCode, 416);
    assert.equal(beyondRes.headers["content-range"], `bytes */${"hello preview".length}`);
    const fullRes = await fixture.app.inject({ method: "GET", url });
    assert.equal(fullRes.statusCode, 200);
    assert.equal(fullRes.body, "hello preview");
    // Zero-byte files must answer 200 without touching createReadStream.
    await fs.writeFile(path.join(fixture.projectDir, "empty.txt"), "");
    const emptyGrant = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "empty.txt" },
    });
    assert.equal(emptyGrant.statusCode, 200);
    const emptyRes = await fixture.app.inject({ method: "GET", url: emptyGrant.json().url });
    assert.equal(emptyRes.statusCode, 200);
    assert.equal(emptyRes.body, "");

    const siblingRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${grantId}/other.txt`,
    });
    assert.equal(siblingRes.statusCode, 403);

    const envRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${grantId}/.env`,
    });
    assert.equal(envRes.statusCode, 403);

    const traversalRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${grantId}/docs/../other.txt`,
    });
    assert.equal(traversalRes.statusCode, 403);
  } finally {
    await fixture.cleanup();
  }
});

test("ordinary file with spaces and non-ASCII characters resolves and downloads cleanly", async () => {
  const fixture = await createPreviewFixture();
  try {
    const issueRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "docs/图 预览.png" },
    });
    assert.equal(issueRes.statusCode, 200);
    const { url } = issueRes.json();
    const res = await fixture.app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "PNG_SPACE");
  } finally {
    await fixture.cleanup();
  }
});

test("expired or invalidated grant returns 410 and re-issuing grants a fresh preview URL", async () => {
  const fixture = await createPreviewFixture();
  try {
    const { grant, url } = await issueFilePreviewGrant(fixture.config, {
      projectId: fixture.projectId,
      path: "docs/notes.txt",
      ttlMs: 100,
      now: 1_000,
    });
    const valid = await authorizeFilePreviewRequest(fixture.config, grant.id, "docs/notes.txt", {
      now: 1_050,
    });
    assert.equal(valid.isEntry, true);

    await assert.rejects(
      authorizeFilePreviewRequest(fixture.config, grant.id, "docs/notes.txt", { now: 1_200 }),
      (error) => error.statusCode === 410,
    );
    assert.equal(getFilePreviewGrant(grant.id), undefined);

    const reissueRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "docs/notes.txt" },
    });
    assert.equal(reissueRes.statusCode, 200);
    const reissuedUrl = reissueRes.json().url;
    assert.notEqual(reissuedUrl, url);
    const reissuedId = reissuedUrl.split("/")[3];
    assert.equal((await fixture.app.inject({ method: "GET", url: reissuedUrl })).statusCode, 200);

    assert.equal(invalidateFilePreviewGrant(reissuedId), true);
    assert.equal((await fixture.app.inject({ method: "GET", url: reissuedUrl })).statusCode, 410);
  } finally {
    await fixture.cleanup();
  }
});

test("HTML preview permits scoped web assets and blocks parent, hidden, non-web, or escaped files", async () => {
  const fixture = await createPreviewFixture();
  try {
    const issueRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "dist/index.html" },
    });
    assert.equal(issueRes.statusCode, 200);
    const { url } = issueRes.json();
    const grantId = url.split("/")[3];
    assert.equal(getFilePreviewGrant(grantId)?.mode, "html-document");

    const htmlRes = await fixture.app.inject({ method: "GET", url });
    assert.equal(htmlRes.statusCode, 200);
    assert.match(htmlRes.body, new RegExp(`/preview/file/${grantId}/dist/styles/app\\.css`));
    assert.match(htmlRes.body, new RegExp(`/preview/file/${grantId}/dist/scripts/main\\.js`));

    const cssRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${grantId}/dist/styles/app.css`,
    });
    assert.equal(cssRes.statusCode, 200);
    assert.match(cssRes.body, new RegExp(`/preview/file/${grantId}/dist/assets/logo\\.png`));

    const jsRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${grantId}/dist/scripts/main.js`,
    });
    assert.equal(jsRes.statusCode, 200);
    assert.match(jsRes.body, new RegExp(`/preview/file/${grantId}/dist/scripts/helper\\.js`));

    const imgRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${grantId}/dist/assets/logo.png`,
    });
    assert.equal(imgRes.statusCode, 200);
    assert.equal(imgRes.body, "PNG_DATA");

    const dlRes = await fixture.app.inject({ method: "GET", url: `${url}?download=1` });
    assert.equal(dlRes.statusCode, 200);
    assert.match(dlRes.headers["content-disposition"] ?? "", /index\.html/);

    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/other.txt` })).statusCode,
      403,
    );
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/docs/notes.txt` })).statusCode,
      403,
    );
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/dist/.hidden.json` })).statusCode,
      403,
    );
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/dist/source.ts` })).statusCode,
      403,
    );
    if (fixture.symlinkCreated) {
      assert.equal(
        (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/dist/escape/outside.png` })).statusCode,
        403,
      );
    }

    const dirRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "dist" },
    });
    assert.equal(dirRes.statusCode, 409);
    assert.equal(dirRes.json().kind, "directory");
  } finally {
    await fixture.cleanup();
  }
});

test("root-level HTML allows static assets while still blocking .env and source files", async () => {
  const fixture = await createPreviewFixture();
  try {
    await fs.writeFile(
      path.join(fixture.projectDir, "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="dist/styles/app.css"></head></html>',
    );
    const issueRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "index.html" },
    });
    assert.equal(issueRes.statusCode, 200);
    const { url } = issueRes.json();
    const grantId = url.split("/")[3];

    assert.equal((await fixture.app.inject({ method: "GET", url })).statusCode, 200);
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/dist/styles/app.css` })).statusCode,
      200,
    );
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/.env` })).statusCode,
      403,
    );
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/dist/source.ts` })).statusCode,
      403,
    );
  } finally {
    await fixture.cleanup();
  }
});

test("preview responses carry sandbox CSP and nosniff, and drop wildcard CORS", async () => {
  const fixture = await createPreviewFixture();
  try {
    const htmlGrant = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "dist/index.html" },
    });
    assert.equal(htmlGrant.statusCode, 200);
    const htmlUrl = htmlGrant.json().url;
    const htmlRes = await fixture.app.inject({ method: "GET", url: htmlUrl });
    assert.equal(htmlRes.statusCode, 200);
    // A directly opened preview URL is an active document: it must sandbox
    // itself even when it is not embedded by the console iframe.
    const csp = htmlRes.headers["content-security-policy"] ?? "";
    assert.match(csp, /\bsandbox\b/);
    assert.match(csp, /allow-scripts/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.doesNotMatch(csp, /allow-top-navigation/);
    assert.doesNotMatch(csp, /allow-popups/);
    assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");
    assert.equal(htmlRes.headers["referrer-policy"], "no-referrer");
    assert.equal(htmlRes.headers["access-control-allow-origin"], undefined);

    // A downloaded document keeps its bytes and does not claim to render.
    const downloadRes = await fixture.app.inject({ method: "GET", url: `${htmlUrl}?download=1` });
    assert.equal(downloadRes.statusCode, 200);
    assert.match(downloadRes.headers["content-disposition"] ?? "", /attachment/);
    assert.equal(downloadRes.headers["x-content-type-options"], "nosniff");

    // Static dependencies are not active documents, so they stay usable as
    // images/styles/scripts without a sandbox they could not satisfy anyway.
    const cssRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${htmlUrl.split("/")[3]}/dist/styles/app.css`,
    });
    assert.equal(cssRes.statusCode, 200);
    assert.equal(cssRes.headers["x-content-type-options"], "nosniff");
    assert.equal(cssRes.headers["content-security-policy"], undefined);

    const imgRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${htmlUrl.split("/")[3]}/dist/assets/logo.png`,
    });
    assert.equal(imgRes.statusCode, 200);
    assert.equal(imgRes.body, "PNG_DATA");
    // Existing byte-range media/download behaviour is unchanged by the headers.
    const rangeRes = await fixture.app.inject({
      method: "GET",
      url: `/preview/file/${htmlUrl.split("/")[3]}/dist/assets/logo.png`,
      headers: { range: "bytes=0-2" },
    });
    assert.equal(rangeRes.statusCode, 206);
    assert.equal(rangeRes.body, "PNG");
    assert.equal(rangeRes.headers["content-range"], "bytes 0-2/8");
  } finally {
    await fixture.cleanup();
  }
});

test("standalone SVG preview is sandboxed and its grant does not widen to the entry file", async () => {
  const fixture = await createPreviewFixture();
  try {
    await fs.writeFile(
      path.join(fixture.projectDir, "docs", "art.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__ran = true</script><rect width="10" height="10"/></svg>',
    );
    const issueRes = await fixture.app.inject({
      method: "POST",
      url: "/api/preview/file",
      payload: { projectId: fixture.projectId, path: "docs/art.svg" },
    });
    assert.equal(issueRes.statusCode, 200);
    const { url } = issueRes.json();
    const grantId = url.split("/")[3];
    const svgRes = await fixture.app.inject({ method: "GET", url });
    assert.equal(svgRes.statusCode, 200);
    assert.match(svgRes.headers["content-security-policy"] ?? "", /\bsandbox\b/);
    assert.doesNotMatch(svgRes.headers["content-security-policy"] ?? "", /allow-same-origin/);
    // SVG is a single-file grant: sibling documents in the same directory stay
    // outside its scope.
    assert.equal(
      (await fixture.app.inject({ method: "GET", url: `/preview/file/${grantId}/docs/notes.txt` })).statusCode,
      403,
    );
  } finally {
    await fixture.cleanup();
  }
});

test("site preview keeps local upstream HTML/SSE/images working while responses stay sandboxed", async () => {
  const fixture = await createPreviewFixture();
  let upstream;
  try {
    upstream = http.createServer((request, response) => {
      if (request.url === "/sse") {
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        response.write("data: one\n\n");
        response.end("data: two\n\n");
        return;
      }
      if (request.url === "/pixel.png") {
        response.writeHead(200, { "Content-Type": "image/png" });
        response.end("PIXEL");
        return;
      }
      if (request.url === "/echo" && request.method === "POST") {
        let body = "";
        request.on("data", chunk => { body += chunk; });
        request.on("end", () => {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ body }));
        });
        return;
      }
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end('<!doctype html><html><head></head><body><img src="/pixel.png"><script type="module" src="/app.js"></script></body></html>');
    });
    await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${upstream.address().port}`;

    const created = await fixture.app.inject({
      method: "POST",
      url: "/api/preview",
      payload: { url: `${origin}/` },
    });
    assert.equal(created.statusCode, 200);
    const siteUrl = created.json().url;
    // The site preview URL starts at the requested page, not at a grant root.
    assert.match(siteUrl, /^\/preview\/site\/[^/]+\/$/);

    const page = await fixture.app.inject({ method: "GET", url: siteUrl });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers["content-security-policy"] ?? "", /\bsandbox\b/);
    assert.equal(page.headers["access-control-allow-origin"], undefined);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    // Relative references are still rewritten to stay inside the preview prefix.
    assert.match(page.body, /\/preview\/site\/[^/]+\/pixel\.png/);

    // The proxied POST keeps working; the preview must not have become read-only.
    const echoed = await fixture.app.inject({
      method: "POST",
      url: siteUrl.replace(/\/$/, "/echo"),
      headers: { "content-type": "application/json" },
      payload: { hello: "world" },
    });
    assert.equal(echoed.statusCode, 200);
    assert.equal(JSON.parse(echoed.body).body, '{"hello":"world"}');

    const image = await fixture.app.inject({
      method: "GET",
      url: siteUrl.replace(/\/$/, "/pixel.png"),
    });
    assert.equal(image.statusCode, 200);
    assert.equal(image.body, "PIXEL");
    assert.equal(image.headers["content-security-policy"], undefined);

    const sse = await fixture.app.inject({
      method: "GET",
      url: siteUrl.replace(/\/$/, "/sse"),
    });
    assert.equal(sse.statusCode, 200);
    assert.equal(sse.body, "data: one\n\ndata: two\n\n");
    assert.equal(sse.headers["content-security-policy"], undefined);
  } finally {
    if (upstream) await new Promise(resolve => upstream.close(resolve));
    await fixture.cleanup();
  }
});

test("site preview rejects non-loopback upstreams and cross-origin redirects", async () => {
  const fixture = await createPreviewFixture();
  let upstream;
  try {
    upstream = http.createServer((_request, response) => {
      response.writeHead(302, { Location: "http://example.com/" });
      response.end();
    });
    await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const port = upstream.address().port;

    const outside = await fixture.app.inject({
      method: "POST",
      url: "/api/preview",
      payload: { url: "http://192.168.1.10:5173/" },
    });
    assert.notEqual(outside.statusCode, 200);

    const created = await fixture.app.inject({
      method: "POST",
      url: "/api/preview",
      payload: { url: `http://127.0.0.1:${port}/` },
    });
    assert.equal(created.statusCode, 200);
    const siteUrl = created.json().url;
    const redirected = await fixture.app.inject({ method: "GET", url: siteUrl });
    assert.notEqual(redirected.statusCode, 200);
  } finally {
    if (upstream) await new Promise(resolve => upstream.close(resolve));
    await fixture.cleanup();
  }
});
