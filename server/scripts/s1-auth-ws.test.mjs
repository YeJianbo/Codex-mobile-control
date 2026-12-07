import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-s1-auth-"));
process.env.CODEX_MOBILE_CONTROL_HOME = root;

const { StateStore } = await import("../dist/services/stateStore.js");
const { EventHub } = await import("../dist/services/eventHub.js");
const { GatewayAuthManager, WEB_SESSION_COOKIE } = await import("../dist/routes/auth.js");
const { verifyDeviceProof, deviceProofTarget } = await import("../dist/services/deviceProof.js");
const { publicAccessRequestTarget } = await import("../dist/services/publicAccessUrl.js");
const { permittedPublicRequest } = await import("./public-routes.mjs");
const { protocolMetadata } = await import("../dist/protocol.js");

test("S1: protocol advertises ws-bearer-auth, ws-ticket-auth and web-session-cookie", () => {
  const meta = protocolMetadata();
  assert(meta.capabilities.includes("ws-bearer-auth"));
  assert(meta.capabilities.includes("ws-ticket-auth"));
  assert(meta.capabilities.includes("web-session-cookie"));
});

test("S1: GatewayAuthManager supports Bearer WS, single-use WS tickets, HttpOnly sessions, revocation and logout", async () => {
  const store = new StateStore();
  await store.load();
  let adminToken = "admin-token-" + "a".repeat(24);
  const auth = new GatewayAuthManager(() => adminToken, store);

  try {
    const pairing = await store.createPairing();
    const { device, token: deviceToken } = await store.consumePairing({ code: pairing.code, name: "Pixel" });

    // 1. Bearer WS upgrade auth succeeds without ?token= query param.
    const bearerIdentity = auth.authenticateWsUpgrade({
      url: "/ws?device=Android&activityDetails=deferred",
      headers: { host: "localhost", authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(bearerIdentity?.authSource, "bearer");
    assert.equal(bearerIdentity?.deviceId, device.id);
    assert.equal(bearerIdentity?.isAdmin, false);

    // 2. Web HttpOnly session & single-use short-lived WS ticket.
    const adminReqAuth = auth.authenticateHttpRequest({
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminReqAuth?.isAdmin, true);
    const { cookie, sessionId } = auth.createWebSession(adminReqAuth, { secure: true });
    assert.match(cookie, /cmc_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure/);

    const cookieValue = cookie.split(";")[0];
    const resolvedCookie = auth.authenticateHttpRequest({ headers: { cookie: cookieValue } });
    assert.equal(resolvedCookie?.authSource, "cookie");
    assert.equal(resolvedCookie?.sessionId, sessionId);

    const { ticket } = auth.issueWsTicket(resolvedCookie);
    // Ticket grants once, second consumption is rejected.
    const wsTicketAuth = auth.authenticateWsUpgrade({
      url: `/ws?ticket=${encodeURIComponent(ticket)}&device=Web`,
      headers: { host: "localhost" },
    });
    assert.equal(wsTicketAuth?.authSource, "ticket");
    assert.equal(wsTicketAuth?.isAdmin, true);
    assert.equal(
      auth.authenticateWsUpgrade({
        url: `/ws?ticket=${encodeURIComponent(ticket)}&device=Web`,
        headers: { host: "localhost" },
      }),
      null,
    );

    // 3. Expired ticket fails.
    const expired = auth.issueWsTicket(resolvedCookie, { now: 1_000, ttlMs: 500 });
    assert.equal(auth.consumeWsTicket(expired.ticket, 2_000), null);

    // 4. Logout revokes session and any pending tickets bound to it.
    const pendingBeforeLogout = auth.issueWsTicket(resolvedCookie);
    assert.equal(auth.revokeWebSession(sessionId), true);
    assert.equal(auth.authenticateHttpRequest({ headers: { cookie: cookieValue } }), null);
    assert.equal(auth.consumeWsTicket(pendingBeforeLogout.ticket), null);

    // 5. Device revocation invalidates active device sessions & pending tickets immediately.
    const devHttp = auth.authenticateHttpRequest({ headers: { authorization: `Bearer ${deviceToken}` } });
    const devSession = auth.createWebSession(devHttp);
    const devTicket = auth.issueWsTicket(auth.authenticateHttpRequest({ headers: { cookie: devSession.cookie.split(";")[0] } }));
    await store.revokeDevice(device.id);
    assert.equal(auth.authenticateHttpRequest({ headers: { cookie: devSession.cookie.split(";")[0] } }), null);
    assert.equal(auth.consumeWsTicket(devTicket.ticket), null);
    assert.equal(
      auth.authenticateTokenHash(bearerIdentity.tokenHash, false),
      null,
      "revoked device must immediately fail live authorized() check",
    );

    // 6. Legacy ?token= still works when no Bearer/ticket provided; bad Bearer never falls back to ?token=.
    const legacy = auth.authenticateWsUpgrade({
      url: `/ws?token=${encodeURIComponent(adminToken)}`,
      headers: { host: "localhost" },
    });
    assert.equal(legacy?.authSource, "query");
    assert.equal(
      auth.authenticateWsUpgrade({
        url: `/ws?token=${encodeURIComponent(adminToken)}`,
        headers: { host: "localhost", authorization: "Bearer wrong-token" },
      }),
      null,
    );
  } finally {
    auth.clear();
    store.close();
  }
});

test("S1: public proxy + Bearer WS + DeviceCertificate signature verifies forwarded external target", async (t) => {
  const store = new StateStore();
  await store.load();
  const auth = new GatewayAuthManager(() => "admin-" + "x".repeat(24), store);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  // Build a minimal self-signed X509? Node 24 verifyDeviceProof parses X509Certificate; check if crypto.X509Certificate or openssl exists, OR generate via openssl / selfsigned.
  const { default: selfsigned } = await import("selfsigned");
  const pems = await selfsigned.generate([{ name: "commonName", value: "Codex Test" }], {
    keyType: "ec",
    curve: "P-256",
  });
  const certObj = new crypto.X509Certificate(pems.cert);
  const certBase64 = certObj.raw.toString("base64");

  const pairing = await store.createPairing();
  const { device, token: deviceToken } = await store.consumePairing({ code: pairing.code, name: "Phone" });
  store.bindDeviceCertificate(device.id, certBase64);

  const proxySecret = "proxy-secret-" + "s".repeat(32);
  const secretPrefix = "/SecretPrefix1234567890123456";
  const publicBase = "https://gw.example.com" + secretPrefix;

  let upgradeResult = null;
  const wss = new WebSocketServer({ noServer: true });
  const gatewayServer = http.createServer();
  gatewayServer.on("upgrade", (req, socket, head) => {
    const id = auth.authenticateWsUpgrade(req);
    const viaPublic = req.headers["x-public-proxy-secret"] === proxySecret;
    const cert = id && !id.isAdmin ? id.certificate : undefined;
    const target = deviceProofTarget(req.url ?? "/ws", req.headers, proxySecret);
    const proofOk = cert ? verifyDeviceProof(cert, "GET", target, req.headers) : false;
    upgradeResult = { hasId: Boolean(id), viaPublic, target, proofOk, url: req.url, authSource: id?.authSource };
    if (!id || !viaPublic || !proofOk) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ type: "connected" })));
  });

  // Simulate public-entry proxy stripping secretPrefix and adding x-public-request-target + x-public-proxy-secret.
  const proxyServer = http.createServer();
  proxyServer.on("upgrade", (req, socket, head) => {
    const stripped = publicAccessRequestTarget(req.url || "/", publicBase);
    assert(stripped && permittedPublicRequest("GET", stripped), `public target must be permitted: ${stripped}`);
    const gwPort = gatewayServer.address().port;
    const headers = {
      ...req.headers,
      host: `127.0.0.1:${gwPort}`,
      "x-public-request-target": req.url,
      "x-public-proxy-secret": proxySecret,
    };
    delete headers["x-remote-password"];
    const upstream = http.request({ hostname: "127.0.0.1", port: gwPort, path: stripped, method: "GET", headers });
    upstream.on("upgrade", (res, remote, remoteHead) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n`);
      for (const [k, v] of Object.entries(res.headers)) if (v) socket.write(`${k}: ${v}\r\n`);
      socket.write("\r\n");
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      socket.pipe(remote).pipe(socket);
    });
    upstream.end();
  });

  await new Promise((r) => gatewayServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(() => {
    wss.close();
    proxyServer.close();
    gatewayServer.close();
    auth.clear();
    store.close();
  });

  const externalTarget = `${secretPrefix}/ws?device=Android`;
  const time = String(Date.now());
  const nonce = "nonce-" + crypto.randomBytes(12).toString("hex");
  const msg = `GET\n${externalTarget}\n${time}\n${nonce}`;
  const signature = crypto.sign("sha256", Buffer.from(msg), pems.private).toString("base64");

  const proxyPort = proxyServer.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}${externalTarget}`, {
    headers: {
      Authorization: `Bearer ${deviceToken}`,
      "X-Device-Time": time,
      "X-Device-Nonce": nonce,
      "X-Device-Signature": signature,
    },
  });
  const firstFrame = await new Promise((resolve, reject) => {
    ws.once("message", (d) => resolve(JSON.parse(d.toString())));
    ws.once("error", reject);
  });
  ws.close();

  assert.equal(firstFrame.type, "connected");
  assert.equal(upgradeResult?.hasId, true);
  assert.equal(upgradeResult?.viaPublic, true);
  assert.equal(upgradeResult?.authSource, "bearer");
  assert.equal(upgradeResult?.url, "/ws?device=Android");
  assert.equal(upgradeResult?.target, externalTarget);
  assert.equal(upgradeResult?.proofOk, true);
});

test("S1: active WS event streams enforce Web session logout, expiration, device revocation and reconnect matrix", async (t) => {
  const store = new StateStore();
  await store.load();
  let adminToken = "admin-live-" + "z".repeat(20);
  let now = 100_000;
  const auth = new GatewayAuthManager(() => adminToken, store);
  const hub = new EventHub(store);
  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer();

  srv.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const id = auth.authenticateWsUpgrade(req, now);
      if (!id) {
        ws.close(1008, "unauthorized");
        return;
      }
      hub.add(ws, () => auth.isIdentityActive(id, now));
    });
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const openSockets = new Set();
  t.after(() => {
    for (const s of openSockets) s.terminate();
    clearInterval(hub.heartbeatTimer);
    wss.close();
    srv.close();
    auth.clear();
    store.close();
  });

  async function openSocket(pathAndQuery, headers = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${pathAndQuery}`, { headers });
    openSockets.add(ws);
    const frames = [];
    let closed;
    const closePromise = new Promise((resolve) => {
      closed = (code, reason) => resolve({ code, reason: reason.toString() });
    });
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    ws.on("close", closed);
    await new Promise((resolve, reject) => {
      ws.once("message", resolve);
      ws.once("error", reject);
    });
    return { ws, frames, closePromise };
  }

  // Matrix entry 1: Browser Web session (cookie + short-lived ws-ticket)
  const adminHttp = auth.authenticateHttpRequest({ headers: { authorization: `Bearer ${adminToken}` } }, undefined, now);
  const webSess1 = auth.createWebSession(adminHttp, { now, ttlMs: 10_000 });
  const ticket1 = auth.issueWsTicket(
    auth.authenticateHttpRequest({ headers: { cookie: webSess1.cookie.split(";")[0] } }, undefined, now),
    { now },
  );
  const browserConn1 = await openSocket(`/ws?ticket=${encodeURIComponent(ticket1.ticket)}&device=Web`);

  // Matrix entry 2: Android Bearer connection
  const pairing = await store.createPairing();
  const { device, token: devToken } = await store.consumePairing({ code: pairing.code, name: "Pixel 9" });
  const androidBearerConn = await openSocket("/ws?device=Android", { Authorization: `Bearer ${devToken}` });

  // Matrix entry 3: Legacy ?token= compatibility connection
  const legacyConn = await openSocket(`/ws?token=${encodeURIComponent(adminToken)}&device=LegacyAndroid`);

  // While all active, live publish reaches all three.
  hub.publish({ type: "thread.read-state.changed" }, false);
  await new Promise((r) => setTimeout(r, 30));
  assert(browserConn1.frames.some((f) => f.type === "thread.read-state.changed"));
  assert(androidBearerConn.frames.some((f) => f.type === "thread.read-state.changed"));
  assert(legacyConn.frames.some((f) => f.type === "thread.read-state.changed"));

  // A) Logout revokes browser webSession -> active WS settles with 1008 unauthorized, Android stays live!
  assert.equal(auth.revokeWebSession(webSess1.sessionId), true);
  hub.closeUnauthorized();
  const close1 = await browserConn1.closePromise;
  assert.equal(close1.code, 1008);
  assert.equal(auth.authenticateHttpRequest({ headers: { cookie: webSess1.cookie.split(";")[0] } }, undefined, now), null);

  // Page refresh / reconnect after logout cannot reuse old cookie to issue a ticket or open WS.
  assert.equal(auth.authenticateWsUpgrade({ url: `/ws?ticket=${encodeURIComponent(ticket1.ticket)}`, headers: { host: "localhost" } }, now), null);

  // Android Bearer and Legacy still receive events after browser logout
  const subSeen = [];
  const unsub = hub.subscribe((e) => subSeen.push(e.type));
  hub.publish({ type: "projects.changed" }, false);
  unsub();
  await new Promise((r) => setTimeout(r, 100));
  assert(
    androidBearerConn.frames.some((f) => f.type === "projects.changed"),
    `androidBearerConn state=${androidBearerConn.ws.readyState} buffered=${androidBearerConn.ws.bufferedAmount} subSeen=${JSON.stringify(subSeen)} hubClients=${hub.performanceStatus().connections} legacyFrames=${JSON.stringify(legacyConn.frames.map((f) => f.type))} frames=${JSON.stringify(androidBearerConn.frames.map((f) => f.type))}`,
  );
  assert(legacyConn.frames.some((f) => f.type === "projects.changed"));

  // B) Browser logs in again with short TTL, opens WS, then session expires -> next publish closes it before delivering payload!
  const webSess2 = auth.createWebSession(adminHttp, { now, ttlMs: 5_000 });
  const ticket2 = auth.issueWsTicket(
    auth.authenticateHttpRequest({ headers: { cookie: webSess2.cookie.split(";")[0] } }, undefined, now),
    { now },
  );
  const browserConn2 = await openSocket(`/ws?ticket=${encodeURIComponent(ticket2.ticket)}&device=Web2`);
  now += 6_000; // Advance simulated time past TTL!
  const secretBeforeCount = browserConn2.frames.length;
  hub.publish({ type: "message.delta", threadId: "t-secret", text: "must-not-leak-after-expiry" }, false);
  const close2 = await browserConn2.closePromise;
  assert.equal(close2.code, 1008);
  assert.equal(browserConn2.frames.length, secretBeforeCount, "expired Web WS must be closed instead of receiving new event");

  // C) Revoking Android device closes its Bearer WS and keeps Legacy admin WS alive.
  await store.revokeDevice(device.id);
  hub.closeUnauthorized();
  const closeAndroid = await androidBearerConn.closePromise;
  assert.equal(closeAndroid.code, 1008);

  hub.publish({ type: "thread.read-state.changed" }, false);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(legacyConn.ws.readyState, WebSocket.OPEN);
  legacyConn.ws.close();
});
