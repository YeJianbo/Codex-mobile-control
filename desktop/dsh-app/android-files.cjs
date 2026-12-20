'use strict';

// Android-aligned gateway file operations for the DSH desktop shell.
//
// The parent wires this into the `chat:api` handler in desktop/main.js as:
//   const handled = await handleFiles(method, target, body, gatewayRequest);
//   if (handled !== undefined) return handled;
// Only the exact routes below (the same project-file and project-diff
// routes the Android client uses through GatewayClient) are forwarded to
// the gateway with the main-process token. Every other method, path,
// query shape, or body shape returns `undefined` so the caller keeps its
// existing allowlist behaviour. The gateway itself still enforces
// project containment and realpath checks on every forwarded request.

const PROJECT_ID = /^[A-Za-z0-9_-]{1,160}$/;
const MAX_TARGET_LENGTH = 4096;
const MAX_REL_PATH_LENGTH = 1024;
const MAX_CONTENT_LENGTH = 1024 * 1024;
const MAX_PATHS = 500;
const MAX_HUNK_SOURCE_LENGTH = 128;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectKeys(value) {
  return isPlainObject(value) ? Object.keys(value) : null;
}

function isEmptyBody(body) {
  if (body === undefined || body === null) return true;
  const keys = objectKeys(body);
  return keys !== null && keys.length === 0;
}

// A project-relative path in the spelling the Android client and the
// gateway project-file API use: `/`-separated, no leading slash, no
// drive prefix, no `.`/`..`/empty segments.
function isValidRelPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REL_PATH_LENGTH) return false;
  if (CONTROL_CHARS.test(value) || value.includes('\\') || value.includes('\0')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

// Returns the single decoded `path` query value, or undefined when the
// query is anything other than exactly `?path=<rel>`.
function singlePathQuery(queryString) {
  if (queryString === null) return undefined;
  const params = new URLSearchParams(queryString);
  const keys = [...params.keys()];
  if (keys.length !== 1 || keys[0] !== 'path') return undefined;
  const value = params.get('path');
  return isValidRelPath(value) ? value : undefined;
}

function isValidPathsBody(body) {
  const keys = objectKeys(body);
  if (keys === null || keys.length !== 1 || keys[0] !== 'paths') return false;
  const paths = body.paths;
  return Array.isArray(paths)
    && paths.length >= 1
    && paths.length <= MAX_PATHS
    && paths.every((entry) => isValidRelPath(entry));
}

function isValidHunkBody(body) {
  const keys = objectKeys(body);
  if (keys === null || keys.length !== 2 || !keys.includes('source') || !keys.includes('index')) return false;
  return typeof body.source === 'string'
    && body.source.length <= MAX_HUNK_SOURCE_LENGTH
    && !CONTROL_CHARS.test(body.source)
    && Number.isSafeInteger(body.index)
    && body.index >= 0
    && body.index <= 1000000;
}

async function handleFiles(method, target, body, gatewayRequest) {
  if (typeof gatewayRequest !== 'function') return undefined;
  if (method !== 'GET' && method !== 'PUT' && method !== 'POST') return undefined;
  if (typeof target !== 'string' || target.length === 0 || target.length > MAX_TARGET_LENGTH) return undefined;
  if (CONTROL_CHARS.test(target) || target.includes('\\') || target.includes('#') || target.includes(' ')) return undefined;

  const queryIndex = target.indexOf('?');
  const pathname = queryIndex === -1 ? target : target.slice(0, queryIndex);
  const queryString = queryIndex === -1 ? null : target.slice(queryIndex + 1);
  if (queryString !== null && queryString.includes('?')) return undefined;

  const segments = pathname.split('/');
  if (segments.length < 3 || segments[0] !== '' || segments[1] !== 'api' || segments[2] !== 'projects') return undefined;

  // GET /api/projects — the authorized project list the preview toolbar
  // resolves an absolute file path against (longest project-path prefix).
  if (segments.length === 3) {
    if (method !== 'GET' || queryString !== null || !isEmptyBody(body)) return undefined;
    return gatewayRequest(method, target);
  }

  const projectId = segments[3];
  if (!PROJECT_ID.test(projectId)) return undefined;
  const rest = segments.slice(4);
  if (rest.some((segment) => segment === '')) return undefined;
  const route = rest.join('/');

  const noQuery = queryString === null;
  const pathQuery = singlePathQuery(queryString);
  const hasPathQuery = pathQuery !== undefined;

  // GET|PUT /api/projects/:id/file?path=<rel> — read / save one text file.
  if (route === 'file') {
    if (!hasPathQuery) return undefined;
    if (method === 'GET' && isEmptyBody(body)) return gatewayRequest(method, target);
    if (method === 'PUT') {
      const keys = objectKeys(body);
      if (keys === null || keys.length !== 1 || keys[0] !== 'content') return undefined;
      if (typeof body.content !== 'string' || body.content.length > MAX_CONTENT_LENGTH) return undefined;
      return gatewayRequest(method, target, { content: body.content });
    }
    return undefined;
  }

  // GET /api/projects/:id/diff — whole-project diff (stat + patch text).
  if (route === 'diff') {
    if (method !== 'GET' || !noQuery || !isEmptyBody(body)) return undefined;
    return gatewayRequest(method, target);
  }

  // GET /api/projects/:id/diff/files — changed-file list for the project.
  if (route === 'diff/files') {
    if (method !== 'GET' || !noQuery || !isEmptyBody(body)) return undefined;
    return gatewayRequest(method, target);
  }

  // GET /api/projects/:id/diff/file?path=<rel> — one file's patch text.
  if (route === 'diff/file') {
    if (method !== 'GET' || !hasPathQuery || !isEmptyBody(body)) return undefined;
    return gatewayRequest(method, target);
  }

  // GET /api/projects/:id/diff/file/hunks?path=<rel> — one file's hunks.
  if (route === 'diff/file/hunks') {
    if (method !== 'GET' || !hasPathQuery || !isEmptyBody(body)) return undefined;
    return gatewayRequest(method, target);
  }

  // POST /api/projects/:id/diff/file/(accept|revert)?path=<rel> — keep or
  // discard one file's changes. The Android client posts an empty JSON
  // object; normalize undefined/null bodies to `{}` for the gateway.
  if (route === 'diff/file/accept' || route === 'diff/file/revert') {
    if (method !== 'POST' || !hasPathQuery || !isEmptyBody(body)) return undefined;
    return gatewayRequest(method, target, {});
  }

  // POST /api/projects/:id/diff/files/(accept|revert) with {paths:[...]}.
  if (route === 'diff/files/accept' || route === 'diff/files/revert') {
    if (method !== 'POST' || !noQuery || !isValidPathsBody(body)) return undefined;
    return gatewayRequest(method, target, { paths: [...body.paths] });
  }

  // POST /api/projects/:id/diff/file/hunk/(accept|revert)?path=<rel>
  // with {source, index} identifying one hunk of the file.
  if (route === 'diff/file/hunk/accept' || route === 'diff/file/hunk/revert') {
    if (method !== 'POST' || !hasPathQuery || !isValidHunkBody(body)) return undefined;
    return gatewayRequest(method, target, { source: body.source, index: body.index });
  }

  return undefined;
}

module.exports = handleFiles;
