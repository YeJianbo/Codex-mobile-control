use std::collections::{BTreeSet, HashMap};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Value};
#[path = "gateway_access.rs"]
mod gateway_access;

const DEFAULT_SESSION_TTL_MS: u64 = 86_400_000;
const DEFAULT_TICKET_TTL_MS: u64 = 60_000;
const KIND_SESSION: u8 = 0;
const KIND_TICKET: u8 = 1;

#[derive(Default)]
pub struct WebAuth {
    credentials: gateway_access::Credentials,
    sessions: HashMap<String, Session>,
    tickets: HashMap<String, Ticket>,
    // Ordered by expiry so cleanup never scans the live maps.
    expiries: BTreeSet<(u64, u8, String)>,
    // Session-to-ticket index so logout only touches the revoked session's tickets.
    session_tickets: HashMap<String, BTreeSet<String>>,
}

struct Session {
    token_hash: String,
    is_admin: bool,
    expires_at: u64,
}

struct Ticket {
    token_hash: String,
    is_admin: bool,
    session_id: Option<String>,
    expires_at: u64,
}

impl WebAuth {
    pub fn handle(&mut self, input: &Value) -> Value {
        let Some(op) = input.get("op").and_then(Value::as_str) else {
            return Value::Null;
        };
        match op {
            "credentials" => self.credentials.replace(input).unwrap_or(Value::Null),
            "authorize" => self.authorize(input).unwrap_or(Value::Null),
            "createSession" => self.create_session(input).unwrap_or(Value::Null),
            "resolveSession" => input
                .get("sessionId")
                .and_then(Value::as_str)
                .and_then(|id| self.lookup(id, parse_now(input)?))
                .unwrap_or(Value::Null),
            "issueTicket" => self.issue_ticket(input).unwrap_or(Value::Null),
            "consumeTicket" => self.consume_ticket(input).unwrap_or(Value::Null),
            "revokeSession" => Value::Bool(self.revoke_session(input)),
            _ => Value::Null,
        }
    }

    fn create_session(&mut self, input: &Value) -> Option<Value> {
        let now = parse_now(input)?;
        let ttl_ms = parse_ttl(input, DEFAULT_SESSION_TTL_MS)?;
        let token_hash = valid_token_hash(input.get("tokenHash"))?;
        let is_admin = input.get("isAdmin").and_then(Value::as_bool)?;
        let session_id = random_token()?;
        let expires_at = now.saturating_add(ttl_ms);
        self.purge_expired(now);
        self.expiries
            .insert((expires_at, KIND_SESSION, session_id.clone()));
        self.sessions.insert(
            session_id.clone(),
            Session {
                token_hash: token_hash.to_owned(),
                is_admin,
                expires_at,
            },
        );
        Some(json!({"sessionId": session_id, "expiresAt": expires_at}))
    }

    // HTTP workers only access one entry. Expiry maintenance runs on the control thread.
    pub(super) fn browser_session(&self, id: &str) -> Option<Value> {
        self.lookup(id, system_now_ms())
    }

    fn lookup(&self, session_id: &str, now: u64) -> Option<Value> {
        let session = self.sessions.get(session_id)?;
        if session.expires_at <= now {
            return None;
        }
        Some(json!({
            "tokenHash": session.token_hash,
            "isAdmin": session.is_admin,
            "sessionId": session_id,
            "sessionExpiresAt": session.expires_at,
        }))
    }

    fn issue_ticket(&mut self, input: &Value) -> Option<Value> {
        let now = parse_now(input)?;
        let ttl_ms = parse_ttl(input, DEFAULT_TICKET_TTL_MS)?;
        let token_hash = valid_token_hash(input.get("tokenHash"))?;
        let is_admin = input.get("isAdmin").and_then(Value::as_bool)?;
        let session_id = optional_session_id(input)?;
        self.purge_expired(now);
        if let Some(session_id) = session_id {
            let session = self.sessions.get(session_id)?;
            if session.expires_at <= now
                || session.token_hash != token_hash
                || session.is_admin != is_admin
            {
                return None;
            }
        }
        let ticket = random_token()?;
        let expires_at = now.saturating_add(ttl_ms);
        self.expiries
            .insert((expires_at, KIND_TICKET, ticket.clone()));
        if let Some(session_id) = session_id {
            self.session_tickets
                .entry(session_id.to_owned())
                .or_default()
                .insert(ticket.clone());
        }
        self.tickets.insert(
            ticket.clone(),
            Ticket {
                token_hash: token_hash.to_owned(),
                is_admin,
                session_id: session_id.map(str::to_owned),
                expires_at,
            },
        );
        Some(json!({"ticket": ticket, "expiresAt": expires_at}))
    }

    fn consume_ticket(&mut self, input: &Value) -> Option<Value> {
        let now = parse_now(input)?;
        let ticket = input.get("ticket").and_then(Value::as_str)?;
        self.consume(ticket, now)
    }

    pub(super) fn take_ticket(&mut self, ticket: &str) -> Option<Value> {
        self.consume(ticket, system_now_ms())
    }

    fn consume(&mut self, ticket: &str, now: u64) -> Option<Value> {
        // Single use: the ticket leaves the store before any validity check.
        let entry = self.remove_ticket(ticket)?;
        if entry.expires_at <= now {
            return None;
        }
        if let Some(session_id) = entry.session_id.as_deref() {
            let session = self.sessions.get(session_id)?;
            if session.expires_at <= now
                || session.token_hash != entry.token_hash
                || session.is_admin != entry.is_admin
            {
                return None;
            }
            return Some(json!({
                "tokenHash": entry.token_hash,
                "isAdmin": entry.is_admin,
                "sessionId": session_id,
                "sessionExpiresAt": session.expires_at,
            }));
        }
        Some(json!({
            "tokenHash": entry.token_hash,
            "isAdmin": entry.is_admin,
        }))
    }

    fn revoke_session(&mut self, input: &Value) -> bool {
        let Some(session_id) = input.get("sessionId").and_then(Value::as_str) else {
            return false;
        };
        let Some(entry) = self.sessions.remove(session_id) else {
            return false;
        };
        self.expiries
            .remove(&(entry.expires_at, KIND_SESSION, session_id.to_owned()));
        self.remove_session_tickets(session_id);
        true
    }

    fn purge_expired(&mut self, now: u64) {
        loop {
            let Some((expires_at, _, _)) = self.expiries.first() else {
                break;
            };
            if *expires_at > now {
                break;
            }
            let Some((expires_at, kind, id)) = self.expiries.pop_first() else {
                break;
            };
            match kind {
                KIND_SESSION => {
                    if self
                        .sessions
                        .get(&id)
                        .map_or(false, |session| session.expires_at == expires_at)
                    {
                        self.sessions.remove(&id);
                        self.remove_session_tickets(&id);
                    }
                }
                KIND_TICKET => {
                    if self
                        .tickets
                        .get(&id)
                        .map_or(false, |ticket| ticket.expires_at == expires_at)
                    {
                        if let Some(ticket) = self.tickets.remove(&id) {
                            if let Some(session_id) = ticket.session_id.as_deref() {
                                self.detach_ticket_from_session(&id, session_id);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn remove_ticket(&mut self, ticket: &str) -> Option<Ticket> {
        let entry = self.tickets.remove(ticket)?;
        self.expiries
            .remove(&(entry.expires_at, KIND_TICKET, ticket.to_owned()));
        if let Some(session_id) = entry.session_id.as_deref() {
            self.detach_ticket_from_session(ticket, session_id);
        }
        Some(entry)
    }

    fn remove_session_tickets(&mut self, session_id: &str) {
        let Some(ticket_ids) = self.session_tickets.remove(session_id) else {
            return;
        };
        for ticket_id in ticket_ids {
            if let Some(ticket) = self.tickets.remove(&ticket_id) {
                self.expiries
                    .remove(&(ticket.expires_at, KIND_TICKET, ticket_id));
            }
        }
    }

    fn detach_ticket_from_session(&mut self, ticket: &str, session_id: &str) {
        let empty = match self.session_tickets.get_mut(session_id) {
            Some(ticket_ids) => {
                ticket_ids.remove(ticket);
                ticket_ids.is_empty()
            }
            None => false,
        };
        if empty {
            self.session_tickets.remove(session_id);
        }
    }
}

fn parse_now(input: &Value) -> Option<u64> {
    match input.get("now") {
        None | Some(Value::Null) => Some(system_now_ms()),
        Some(value) => value.as_u64(),
    }
}

fn parse_ttl(input: &Value, default: u64) -> Option<u64> {
    match input.get("ttlMs") {
        None | Some(Value::Null) => Some(default),
        Some(value) => value.as_u64(),
    }
}

fn optional_session_id(input: &Value) -> Option<Option<&str>> {
    match input.get("sessionId") {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(session_id)) => Some(Some(session_id.as_str())),
        Some(_) => None,
    }
}

fn valid_token_hash(value: Option<&Value>) -> Option<&str> {
    let hash = value?.as_str()?;
    (hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .then_some(hash)
}

fn random_token() -> Option<String> {
    let mut bytes = [0u8; 32];
    SystemRandom::new().fill(&mut bytes).ok()?;
    Some(URL_SAFE_NO_PAD.encode(bytes))
}

fn system_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}
