//! Authentication and route decisions on the gateway's private control pipe.
//! The host publishes a credential snapshot on rotation, never a raw token.
//! No HTTP header can grant an admin role or supply a pre-consumed ticket.
use super::{parse_now, valid_token_hash, WebAuth};
use serde_json::{json, Value};
use std::collections::HashMap;
use subtle::ConstantTimeEq;

#[derive(Default)]
pub(super) struct Credentials {
    revision: String,
    admin: String,
    devices: HashMap<String, String>,
}

impl Credentials {
    pub(super) fn replace(&mut self, input: &Value) -> Option<Value> {
        let revision = input["revision"].as_str().filter(|s| !s.is_empty())?;
        let admin = valid_token_hash(input.get("admin"))?;
        let mut devices = HashMap::new();
        for device in input["devices"].as_array()? {
            let hash = valid_token_hash(device.get("hash"))?;
            let id = device["id"].as_str().filter(|s| !s.is_empty())?;
            devices
                .entry(hash.to_owned())
                .or_insert_with(|| id.to_owned());
        }
        *self = Self {
            revision: revision.to_owned(),
            admin: admin.to_owned(),
            devices,
        };
        Some(Value::Bool(true))
    }

    fn identity(&self, hash: &str, hint: Option<bool>, source: &str) -> Option<Value> {
        let admin = bool::from(hash.as_bytes().ct_eq(self.admin.as_bytes()));
        if hint.is_some_and(|v| v != admin) {
            return None;
        }
        let mut result = json!({"tokenHash":hash,"isAdmin":admin,"authSource":source});
        if !admin {
            result["deviceId"] = json!(self.devices.get(hash)?);
        }
        Some(result)
    }
}

// Route names come from Fastify's registered route, not the incoming URL.
fn guard(route: &str, method: &str) -> &'static str {
    let write = !matches!(method, "GET" | "HEAD");
    if let Some(path) = route.strip_prefix("/api/mobile-management/") {
        // Paired devices can tune message delivery through the mobile settings page.
        if path == "huddle/settings" && method == "POST" {
            return "authenticated";
        }
        if ["channels", "pi/providers", "opencode"]
            .iter()
            .any(|&prefix| {
                path == prefix
                    || path
                        .strip_prefix(prefix)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
        {
            return "local";
        }
        if path == "maintenance/report"
            || write
                && (!path.starts_with("statistics/")
                    || matches!(
                        path,
                        "statistics/subagent-retention"
                            | "statistics/request-retention"
                            | "statistics/quota/auto"
                            | "statistics/index"
                    ))
        {
            return "admin";
        }
    }
    if write && (route == "/api/automations" || route.starts_with("/api/automations/")) {
        return "admin";
    }
    "authenticated"
}

impl WebAuth {
    fn from_grant(&self, grant: &Value, source: &str, now: u64) -> Option<Value> {
        let hash = valid_token_hash(grant.get("tokenHash"))?;
        let mut result =
            self.credentials
                .identity(hash, Some(grant["isAdmin"].as_bool()?), source)?;
        if let Some(id) = grant["sessionId"].as_str() {
            let live = self.sessions.get(id)?;
            if live.expires_at <= now
                || live.token_hash != hash
                || live.is_admin != grant["isAdmin"].as_bool()?
                || Some(live.expires_at) != grant["sessionExpiresAt"].as_u64()
            {
                return None;
            }
            result["sessionId"] = json!(id);
            result["sessionExpiresAt"] = json!(live.expires_at);
        } else if source != "ticket"
            || !grant["sessionId"].is_null()
            || !grant["sessionExpiresAt"].is_null()
        {
            return None;
        }
        Some(result)
    }

    pub(super) fn authorize(&mut self, v: &Value) -> Option<Value> {
        let now = parse_now(v)?;
        let revision = v["revision"].as_str()?;
        if revision.is_empty() || revision != self.credentials.revision {
            return None;
        }
        let channel = v["channel"].as_str()?;
        let mut result = if v.get("bearer").is_some() {
            // A presented but invalid header never falls through to another credential.
            self.credentials
                .identity(valid_token_hash(v.get("bearer"))?, None, "bearer")?
        } else if channel == "ws" && v.get("ticket").is_some() {
            let ticket = v["ticket"].as_str()?;
            let grant = if let Some(native) = v.get("consumed") {
                if native["ticket"].as_str() != Some(ticket) {
                    return None;
                }
                native["grant"].clone()
            } else {
                self.consume(ticket, now)?
            };
            self.from_grant(&grant, "ticket", now)?
        } else {
            let session =
                if channel == "http" && v["opaqueOrigin"] == false && v["crossSite"] == false {
                    v["sessionId"]
                        .as_str()
                        .and_then(|id| self.lookup(id, now))
                        .and_then(|g| self.from_grant(&g, "cookie", now))
                } else {
                    None
                };
            match session {
                Some(id) => id,
                None => {
                    self.credentials
                        .identity(valid_token_hash(v.get("query"))?, None, "query")?
                }
            }
        };
        let proxy = v["proxy"].as_bool()?;
        let local = matches!(
            v["ip"].as_str(),
            Some("127.0.0.1" | "::1" | "::ffff:127.0.0.1")
        ) && !proxy
            && v["forwarded"] == false;
        let admin = result["isAdmin"].as_bool()?;
        let route = v["route"].as_str()?;
        let method = v["method"].as_str()?;
        let required = match channel {
            "http" => guard(route, method),
            "ws" | "desktop" => "authenticated",
            _ => return None,
        };
        let device_access = admin
            || v["targetDevice"]
                .as_str()
                .is_some_and(|id| Some(id) == result["deviceId"].as_str());
        result["access"] = json!({"guard":required,"local":local,"proxy":proxy,"device":device_access,
            "admin":admin&&!proxy,"localAdmin":admin&&local,"allowProxyAdmin":admin});
        Some(result)
    }
}
