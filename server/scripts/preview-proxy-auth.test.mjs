import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
