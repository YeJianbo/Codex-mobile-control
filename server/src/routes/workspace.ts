import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import {z} from 'zod';
import {replyDirectReadPermit,verifiedDirectRead} from './auth.js';
import type {ServerConfig} from '../types.js';
import type {LocalTerminal} from '../services/localTerminal.js';
import type {StateStore} from '../services/stateStore.js';
import { acceptFileDiff, acceptFileDiffHunk, acceptFileDiffs, listDirectory, listProjectDiffFiles, maxTextFileBytes, readFileDiff, readFileDiffHunks, readProjectDiff, readTextFile, resolveRawFile, configuredWorkspacePath, revertFileDiff, revertFileDiffHunk, revertFileDiffs, writeTextFile } from "../services/workspaceFiles.js";
import { rawFileResponseHeaders } from "../services/rawFileHeaders.js";
import { projectRootPaths } from "../services/projects.js";
const fileQuerySchema = z.object({
  path: z.string().optional(),
});
const writeFileSchema = z.object({
  content: z.string(),
});
const runCommandSchema = z.object({
  command: z.string().min(1).max(2000),
});
const terminalSessionSchema = z.object({
  cols: z.number().int().min(20).max(240).optional(),
  rows: z.number().int().min(5).max(80).optional(),
});
const terminalInputSchema = z.object({
  text: z.string().min(1).max(20000),
  appendNewline: z.boolean().optional(),
});
const terminalResizeSchema = z.object({
  cols: z.number().int().min(20).max(240),
  rows: z.number().int().min(5).max(80),
});
const terminalHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});
const terminalCommandsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  includeOutput: z.enum(["true", "false"]).optional(),
  previewChars: z.coerce.number().int().min(0).max(100000).optional(),
});
const terminalOutputQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100000).optional(),
  stream: z.enum(["stdout", "stderr", "combined"]).optional(),
});
const diffBatchSchema = z.object({
  paths: z.array(z.string().min(1)).min(1).max(200),
});
const diffHunkSchema = z.object({
  source: z.enum(["worktree", "staged"]),
  index: z.number().int().min(0),
});

// The caller has already resolved the file through the corresponding route's
// access checks. Only the private Rust connection can request this handoff.
export function replyFilePermit(request:FastifyRequest,reply:FastifyReply,file:string,options:{
  type?:string;limit?:number;cache?:'output'|'history';image?:boolean;
}) {
  if (!(verifiedDirectRead in request.headers)) return false;
  return replyWorkspacePermit(request,reply,{
    file,...options,sandbox:options.type?rawFileResponseHeaders(options.type)['Content-Security-Policy']==='sandbox':false,
  });
}
function replyWorkspacePermit(request:FastifyRequest,reply:FastifyReply,permit:object) {
  const target=Buffer.from(JSON.stringify(permit)).toString('base64url');
  if (target.length>8192) return false;
  reply.header('x-cmc-core-workspace-file',target);
  return replyDirectReadPermit(request,reply);
}

export function permitProjectRoots(request:FastifyRequest,reply:FastifyReply,config:ServerConfig) {
  return verifiedDirectRead in request.headers && replyWorkspacePermit(request,reply,{roots:projectRootPaths(config)});
}

const workspaceLocale = new Intl.Collator().resolvedOptions().locale;

// Fastify checks the caller and selects a configured root. The process doing
// the read resolves the target and checks its real path against that root.
export function registerWorkspaceRoutes(app:FastifyInstance,{config,localTerminal,store,contentTypeFor}:{config:ServerConfig;localTerminal:LocalTerminal;store:StateStore;contentTypeFor:(fileName:string)=>string}){
function permitFile(request:FastifyRequest,reply:FastifyReply,projectId:string,path:string,raw:boolean) {
  if (!(verifiedDirectRead in request.headers)) return false;
  const resolved=configuredWorkspacePath(config,projectId,path);
  if (!resolved) return false;
  const {project,absolutePath}=resolved;
  const type=raw?contentTypeFor(absolutePath):undefined;
  return replyWorkspacePermit(request,reply,{
    file:absolutePath,projectRoot:project.path,
    ...(raw?{type}:{limit:maxTextFileBytes}),
    sandbox:type?rawFileResponseHeaders(type)['Content-Security-Policy']==='sandbox':false,
  });
}
app.get("/api/projects/:projectId/files", async (request,reply) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.parse(request.query);
  if (verifiedDirectRead in request.headers) {
    const resolved=configuredWorkspacePath(config,params.projectId,query.path ?? "");
    if (resolved && replyWorkspacePermit(request,reply,{
      kind:'directory',root:resolved.absolutePath,projectRoot:resolved.project.path,locale:workspaceLocale,
    })) return;
  }
  return { files: await listDirectory(config, params.projectId, query.path ?? "") };
});

app.get("/api/projects/:projectId/file", async (request, reply) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  if (permitFile(request,reply,params.projectId,query.path,false)) return;
  return await readTextFile(config, params.projectId, query.path);
});

app.put("/api/projects/:projectId/file", async (request) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  const body = writeFileSchema.parse(request.body);
  return await writeTextFile(config, params.projectId, query.path, body.content);
});

app.get("/api/projects/:projectId/diff", async (request,reply) => {
  const params = request.params as { projectId: string };
  if (verifiedDirectRead in request.headers) {
    const resolved=configuredWorkspacePath(config,params.projectId,"");
    if (resolved && replyWorkspacePermit(request,reply,{kind:'project',root:resolved.project.path})) return;
  }
  return await readProjectDiff(config, params.projectId);
});

app.get("/api/projects/:projectId/diff/files", async (request,reply) => {
  const params = request.params as { projectId: string };
  if (verifiedDirectRead in request.headers) {
    const resolved=configuredWorkspacePath(config,params.projectId,"");
    if (resolved && replyWorkspacePermit(request,reply,{kind:'list',root:resolved.project.path,locale:workspaceLocale})) return;
  }
  return await listProjectDiffFiles(config, params.projectId);
});

const fileDiffHandler=(kind:'file'|'hunks')=>async (request:FastifyRequest,reply:FastifyReply) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  if (verifiedDirectRead in request.headers) {
    const resolved=configuredWorkspacePath(config,params.projectId,query.path);
    if (resolved && replyWorkspacePermit(request,reply,{kind,root:resolved.project.path,absolutePath:resolved.absolutePath,path:query.path.replaceAll("\\","/")})) return;
  }
  const read=kind==='file'?readFileDiff:readFileDiffHunks;
  return read(config, params.projectId, query.path);
};
app.get("/api/projects/:projectId/diff/file", fileDiffHandler('file'));
app.get("/api/projects/:projectId/diff/file/hunks", fileDiffHandler('hunks'));

app.post("/api/projects/:projectId/diff/file/accept", async (request) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  return await acceptFileDiff(config, params.projectId, query.path);
});

app.post("/api/projects/:projectId/diff/file/revert", async (request) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  return await revertFileDiff(config, params.projectId, query.path);
});

app.post("/api/projects/:projectId/diff/file/hunk/accept", async (request) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  const body = diffHunkSchema.parse(request.body);
  return await acceptFileDiffHunk(config, params.projectId, query.path, body.source, body.index);
});

app.post("/api/projects/:projectId/diff/file/hunk/revert", async (request) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  const body = diffHunkSchema.parse(request.body);
  return await revertFileDiffHunk(config, params.projectId, query.path, body.source, body.index);
});

app.post("/api/projects/:projectId/diff/files/accept", async (request) => {
  const params = request.params as { projectId: string };
  const body = diffBatchSchema.parse(request.body);
  return await acceptFileDiffs(config, params.projectId, body.paths);
});

app.post("/api/projects/:projectId/diff/files/revert", async (request) => {
  const params = request.params as { projectId: string };
  const body = diffBatchSchema.parse(request.body);
  return await revertFileDiffs(config, params.projectId, body.paths);
});

app.post("/api/projects/:projectId/terminal/run", async (request) => {
  const params = request.params as { projectId: string };
  const body = runCommandSchema.parse(request.body);
  return await localTerminal.runCommand(params.projectId, body.command);
});

app.post("/api/projects/:projectId/terminal/session", async (request) => {
  const params = request.params as { projectId: string };
  const body = terminalSessionSchema.parse(request.body ?? {});
  return await localTerminal.startInteractiveSession(params.projectId, body);
});

// terminal.output events are appended in batches (the WS message returns
// before the flush timer commits them), so these reads must flush first
// or a just-emitted output is invisible until the batch lands.
app.get("/api/terminal/history", async (request, reply) => {
  const query = terminalHistoryQuerySchema.parse(request.query);
  await store.flushEventsAsync();
  if (replyDirectReadPermit(request, reply)) return;
  return { events: await store.terminalEvents(query.limit) };
});

app.get("/api/terminal/commands", async (request, reply) => {
  const query = terminalCommandsQuerySchema.parse(request.query);
  await store.flushEventsAsync();
  if (replyDirectReadPermit(request, reply)) return;
  return {
    commands: await store.terminalCommands(query.limit, {
      includeOutput: query.includeOutput === undefined ? true : query.includeOutput === "true",
      previewChars: query.previewChars,
    }),
  };
});

app.get("/api/terminal/commands/:commandId/output", async (request, reply) => {
  const params = request.params as { commandId: string };
  const query = terminalOutputQuerySchema.parse(request.query);
  await store.flushEventsAsync();
  if (replyDirectReadPermit(request, reply)) return;
  return {
    output: await store.terminalCommandOutput(params.commandId, query),
  };
});

app.post("/api/terminal/:commandId/stop", async (request) => {
  const params = request.params as { commandId: string };
  return localTerminal.stopCommand(params.commandId);
});

app.post("/api/terminal/sessions/:sessionId/input", async (request) => {
  const params = request.params as { sessionId: string };
  const body = terminalInputSchema.parse(request.body);
  return localTerminal.writeInteractiveSession(params.sessionId, body.text, body.appendNewline !== false);
});

app.post("/api/terminal/sessions/:sessionId/resize", async (request) => {
  const params = request.params as { sessionId: string };
  const body = terminalResizeSchema.parse(request.body);
  return localTerminal.resizeInteractiveSession(params.sessionId, body);
});

app.post("/api/terminal/sessions/:sessionId/stop", async (request) => {
  const params = request.params as { sessionId: string };
  return localTerminal.stopInteractiveSession(params.sessionId);
});

app.get("/raw/projects/:projectId/file", async (request, reply) => {
  const params = request.params as { projectId: string };
  const query = fileQuerySchema.extend({ path: z.string().min(1) }).parse(request.query);
  if (permitFile(request,reply,params.projectId,query.path,true)) return;
  const file = await resolveRawFile(config, params.projectId, query.path);
  const type = contentTypeFor(file.fileName);
  const stream = createReadStream(file.absolutePath);
  reply.raw.once('close', () => stream.destroy());
  request.raw.once('aborted', () => stream.destroy());
  return reply.headers(rawFileResponseHeaders(type)).type(type).send(stream);
});

}
