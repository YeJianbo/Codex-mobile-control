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
const { GatewayAuthManager, WEB_SESSION_COOKIE, isPublicProxyRequest, hasPublicProxyMarker } = await import("../dist/routes/auth.js");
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

test("S1: GatewayAuthManager supports Bearer WS, single-use WS tickets, HttpOnly sessions, revocation and logout", async (t) => {
  const store = new StateStore();
  await store.load();
  let adminToken = "admin-token-" + "a".repeat(24);
  const { gateway } = await nativeProxy(t);
  const auth = new GatewayAuthManager(() => adminToken, store, gateway);

  try {
    const pairing = await store.createPairing();
    const { device, token: deviceToken } = await store.consumePairing({ code: pairing.code, name: "Pixel" });

    // 1. Bearer WS upgrade auth succeeds without ?token= query param.
    const bearerIdentity = await auth.authenticateWsUpgrade({
      url: "/ws?device=Android&activityDetails=deferred",
      headers: { host: "localhost", authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(bearerIdentity?.authSource, "bearer");
    assert.equal(bearerIdentity?.deviceId, device.id);
    assert.equal(bearerIdentity?.isAdmin, false);

    // 2. Web HttpOnly session & single-use short-lived WS ticket.
    const adminReqAuth = await auth.authenticateHttpRequest({
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminReqAuth?.isAdmin, true);
    const { cookie, sessionId } = await auth.createWebSession(adminReqAuth, { secure: true });
    assert.match(cookie, /cmc_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure/);

    const cookieValue = cookie.split(";")[0];
    const resolvedCookie = await auth.authenticateHttpRequest({ headers: { cookie: cookieValue } });
    assert.equal(resolvedCookie?.authSource, "cookie");
    assert.equal(resolvedCookie?.sessionId, sessionId);

    const { ticket } = await auth.issueWsTicket(resolvedCookie);
    // Ticket grants once, second consumption is rejected.
    const wsTicketAuth = await auth.authenticateWsUpgrade({
      url: `/ws?ticket=${encodeURIComponent(ticket)}&device=Web`,
      headers: { host: "localhost" },
    });
    assert.equal(wsTicketAuth?.authSource, "ticket");
    assert.equal(wsTicketAuth?.isAdmin, true);
    assert.equal(
      await auth.authenticateWsUpgrade({
        url: `/ws?ticket=${encodeURIComponent(ticket)}&device=Web`,
        headers: { host: "localhost" },
      }),
      null,
    );

    // 3. Expired ticket fails.
    const expired = await auth.issueWsTicket(resolvedCookie, { now: 1_000, ttlMs: 500 });
    assert.equal(await auth.consumeWsTicket(expired.ticket, 2_000), null);

    // 4. Logout revokes session and any pending tickets bound to it.
    const pendingBeforeLogout = await auth.issueWsTicket(resolvedCookie);
    assert.equal(await auth.revokeWebSession(sessionId), true);
    assert.equal(await auth.authenticateHttpRequest({ headers: { cookie: cookieValue } }), null);
    assert.equal(await auth.consumeWsTicket(pendingBeforeLogout.ticket), null);

    // 5. Device revocation invalidates active device sessions & pending tickets immediately.
    const devHttp = await auth.authenticateHttpRequest({ headers: { authorization: `Bearer ${deviceToken}` } });
    const devSession = await auth.createWebSession(devHttp);
    const devTicket = await auth.issueWsTicket(await auth.authenticateHttpRequest({ headers: { cookie: devSession.cookie.split(";")[0] } }));
    await store.revokeDevice(device.id);
    assert.equal(await auth.authenticateHttpRequest({ headers: { cookie: devSession.cookie.split(";")[0] } }), null);
    assert.equal(await auth.consumeWsTicket(devTicket.ticket), null);
    assert.equal(
      auth.authenticateTokenHash(bearerIdentity.tokenHash, false),
      null,
      "revoked device must immediately fail live authorized() check",
    );

    // 6. Legacy ?token= still works when no Bearer/ticket provided; bad Bearer never falls back to ?token=.
    const legacy = await auth.authenticateWsUpgrade({
      url: `/ws?token=${encodeURIComponent(adminToken)}`,
      headers: { host: "localhost" },
    });
    assert.equal(legacy?.authSource, "query");
    assert.equal(
      await auth.authenticateWsUpgrade({
        url: `/ws?token=${encodeURIComponent(adminToken)}`,
        headers: { host: "localhost", authorization: "Bearer wrong-token" },
      }),
      null,
    );
  } finally {
    store.close();
  }
});

async function nativeProxy(t, publicProxySecret) {
  const {createRustGateway,rustGatewayBinaryPath}=await import('../dist/transport/rustGateway.js');
  const gateway=createRustGateway({binaryPath:rustGatewayBinaryPath()});
  const worker=gateway.serverFactory((req,res)=>{
    if(req.url==='/health')return res.end('{"ok":true}');
    res.end(JSON.stringify({
      public:isPublicProxyRequest(req.headers),marker:hasPublicProxyMarker(req.headers),
      target:deviceProofTarget(req.url,req.headers),
      leaked:req.rawHeaders.some(h=>h.toLowerCase().startsWith('x-cmc-core-')||h.toLowerCase()==='x-public-proxy-secret')
    }));
  },{});
  const host='127.0.0.1';
  await new Promise(resolve=>worker.listen(0,host,resolve));
  t.after(async()=>{await gateway.close();worker.closeAllConnections();worker.close();});
  const reservation=http.createServer();
  await new Promise(resolve=>reservation.listen(0,host,resolve));
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  await gateway.start({host,port,upstreamPort:worker.address().port,publicProxySecret});
  return {worker,port,gateway};
}

test("S1: public proxy + Bearer WS + DeviceCertificate signature verifies forwarded external target", async (t) => {
  const store = new StateStore();
  await store.load();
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
  const { device, token: deviceToken } = await store.consumePairing({ code: pairing.code, name: "Phone", certificate: certBase64 });

  const proxySecret = "proxy-secret-" + "s".repeat(32);
  const secretPrefix = "/SecretPrefix1234567890123456";
  const publicBase = "https://gw.example.com" + secretPrefix;

  let upgradeResult = null;
  const wss = new WebSocketServer({ noServer: true });
  const {worker:gatewayServer,port:gwPort,gateway}=await nativeProxy(t,proxySecret);
  const auth = new GatewayAuthManager(() => "admin-" + "x".repeat(24), store, gateway);
  let upgradeError = null;
  gatewayServer.on("upgrade", (req, socket, head) => {
    void (async () => {
      try {
        const id = await auth.authenticateWsUpgrade(req);
        const viaPublic = isPublicProxyRequest(req.headers);
        const cert = id && !id.isAdmin ? id.certificate : undefined;
        const target = deviceProofTarget(req.url ?? "/ws", req.headers);
        const proofOk = cert ? await verifyDeviceProof(gateway, cert, "GET", target, req.headers) : false;
        upgradeResult = { hasId: Boolean(id), viaPublic, target, proofOk, url: req.url, authSource: id?.authSource };
        if (!id || !viaPublic || !proofOk) {
          socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ type: "connected" })));
      } catch (error) {
        upgradeError = error;
        try { socket.end("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n"); } catch { socket.destroy(); }
      }
    })();
  });

  // Simulate public-entry proxy stripping secretPrefix and adding x-public-request-target + x-public-proxy-secret.
  const proxyServer = http.createServer();
  proxyServer.on("upgrade", (req, socket, head) => {
    const stripped = publicAccessRequestTarget(req.url || "/", publicBase);
    assert(stripped && permittedPublicRequest("GET", stripped), `public target must be permitted: ${stripped}`);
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

  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(() => {
    wss.close();
    proxyServer.close();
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
  await new Promise(resolve=>{ws.once("close",resolve);ws.close();});

  assert.equal(upgradeError, null);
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
  const { gateway } = await nativeProxy(t);
  const auth = new GatewayAuthManager(() => adminToken, store, gateway);
  const hub = new EventHub(store);
  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer();
  const upgradeErrors = [];

  srv.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      void (async () => {
        try {
          const id = await auth.authenticateWsUpgrade(req, now);
          if (!id) {
            ws.close(1008, "unauthorized");
            return;
          }
          await hub.add(ws, () => auth.isIdentityActive(id, now));
        } catch (error) {
          upgradeErrors.push(error);
          try { ws.close(1011, "auth failed"); } catch { ws.terminate(); }
        }
      })();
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
      const onEarlyClose = (code, reason) => reject(new Error(`closed before first frame: ${code} ${reason}`));
      ws.once("close", onEarlyClose);
      ws.once("error", reject);
      ws.once("message", () => {
        ws.off("close", onEarlyClose);
        resolve();
      });
    });
    return { ws, frames, closePromise };
  }

  // Matrix entry 1: Browser Web session (cookie + short-lived ws-ticket)
  const adminHttp = await auth.authenticateHttpRequest({ headers: { authorization: `Bearer ${adminToken}` } }, undefined, now);
  const webSess1 = await auth.createWebSession(adminHttp, { now, ttlMs: 10_000 });
  const ticket1 = await auth.issueWsTicket(
    await auth.authenticateHttpRequest({ headers: { cookie: webSess1.cookie.split(";")[0] } }, undefined, now),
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
  assert.equal(await auth.revokeWebSession(webSess1.sessionId), true);
  hub.closeUnauthorized();
  const close1 = await browserConn1.closePromise;
  assert.equal(close1.code, 1008);
  assert.equal(await auth.authenticateHttpRequest({ headers: { cookie: webSess1.cookie.split(";")[0] } }, undefined, now), null);

  // Page refresh / reconnect after logout cannot reuse old cookie to issue a ticket or open WS.
  assert.equal(await auth.authenticateWsUpgrade({ url: `/ws?ticket=${encodeURIComponent(ticket1.ticket)}`, headers: { host: "localhost" } }, now), null);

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
  const webSess2 = await auth.createWebSession(adminHttp, { now, ttlMs: 5_000 });
  const ticket2 = await auth.issueWsTicket(
    await auth.authenticateHttpRequest({ headers: { cookie: webSess2.cookie.split(";")[0] } }, undefined, now),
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
  assert.deepEqual(upgradeErrors, []);
});

test("S1: Rust verifies the proxy before delivery and consumes the credential", async t=>{
  const secret="proxy-secret-"+"p".repeat(32);
  const send=(port,headers)=>new Promise((resolve,reject)=>{
    http.get({host:'127.0.0.1',port,path:'/probe',headers},res=>{
      let body='';res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve({code:res.statusCode,data:JSON.parse(body)}));
    }).on('error',reject);
  });
  const {port}=await nativeProxy(t,secret);
  const proxy=value=>({'x-public-proxy-secret':value,'x-public-request-target':'/signed/probe'});
  const allowed=await send(port,proxy(secret));
  assert.deepEqual(allowed,{code:200,data:{public:true,marker:true,target:'/signed/probe',leaked:false}});
  for(const wrong of [secret+'x','wrong',secret.toUpperCase(),secret.slice(0,-1),'',[secret,secret]]){
    assert.equal((await send(port,proxy(wrong))).code,401);
  }
  assert.equal((await send(port,{...proxy(secret),'x-public-request-target':['/signed/probe','/other']})).code,401);
  assert.deepEqual(await send(port,{'x-cmc-core-public':'1','x-public-request-target':'/fake'}),
    {code:200,data:{public:false,marker:false,target:'/probe',leaked:false}});
  for(const config of [undefined,'']){
    const inactive=await nativeProxy(t,config);
    assert.equal((await send(inactive.port,proxy(secret))).code,401);
  }
  assert.equal(hasPublicProxyMarker({'x-public-proxy-secret':'anything'}),true);
  assert.equal(hasPublicProxyMarker({}),false);
});

test("S1: cookie sessions stay usable for local browser requests but not opaque or cross-site ones", async (t) => {
  const store = new StateStore();
  await store.load();
  const adminToken = "admin-cookie-" + "c".repeat(24);
  const { gateway } = await nativeProxy(t);
  const auth = new GatewayAuthManager(() => adminToken, store, gateway);
  try {
    const adminIdentity = await auth.authenticateHttpRequest({
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminIdentity?.isAdmin, true);
    const { cookie } = await auth.createWebSession(adminIdentity);
    const cookieHeader = cookie.split(";")[0];

    // Ordinary local Web navigation and fetches still authenticate by cookie.
    for (const headers of [
      { cookie: cookieHeader },
      { cookie: cookieHeader, origin: "http://127.0.0.1:3210", "sec-fetch-site": "same-origin" },
      { cookie: cookieHeader, origin: "https://gw.example.com", "sec-fetch-site": "same-origin" },
      // A sibling subdomain console is a legitimate same-site deployment.
      { cookie: cookieHeader, origin: "https://console.example.com", "sec-fetch-site": "same-site" },
      // Clients without Fetch Metadata keep working.
      { cookie: cookieHeader, origin: "http://localhost:3210" },
    ]) {
      const identity = await auth.authenticateHttpRequest({ headers });
      assert.equal(identity?.authSource, "cookie", JSON.stringify(headers));
      assert.equal(identity?.isAdmin, true);
    }

    // An opaque origin (sandboxed iframe, data: URL, some file:// contexts)
    // cannot spend a browser cookie.
    assert.equal(
      await auth.authenticateHttpRequest({
        headers: { cookie: cookieHeader, origin: "null", "sec-fetch-site": "cross-site" },
      }),
      null,
    );
    assert.equal(
      await auth.authenticateHttpRequest({ headers: { cookie: cookieHeader, origin: "null" } }),
      null,
    );
    // A cross-site initiator is refused even without an Origin header.
    assert.equal(
      await auth.authenticateHttpRequest({
        headers: { cookie: cookieHeader, "sec-fetch-site": "cross-site" },
      }),
      null,
    );

    // Bearer and device flows are untouched by the browser-origin rule.
    const pairing = await store.createPairing();
    const { token: deviceToken } = await store.consumePairing({ code: pairing.code, name: "Pixel" });
    const deviceIdentity = await auth.authenticateHttpRequest({
      headers: {
        authorization: `Bearer ${deviceToken}`,
        origin: "null",
        "sec-fetch-site": "cross-site",
      },
    });
    assert.equal(deviceIdentity?.authSource, "bearer");
    assert.equal(deviceIdentity?.isAdmin, false);
    // A bad Bearer never falls back to a valid cookie.
    assert.equal(
      await auth.authenticateHttpRequest({
        headers: { authorization: "Bearer wrong", cookie: cookieHeader },
      }),
      null,
    );
  } finally {
    store.close();
  }
});
