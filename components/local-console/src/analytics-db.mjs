import {DatabaseSync} from 'node:sqlite';
export function analyticsDb(file){const db=new DatabaseSync(file);db.exec(`PRAGMA journal_mode=WAL;PRAGMA journal_size_limit=16777216;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-4096;PRAGMA temp_store=FILE;PRAGMA busy_timeout=1000;
CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,identity TEXT,size INTEGER,mtime REAL,offset INTEGER DEFAULT 0,state TEXT,session TEXT,created INTEGER,skipped INTEGER DEFAULT 0,archived INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS events(key TEXT PRIMARY KEY,kind TEXT,time INTEGER,session TEXT,input INTEGER DEFAULT 0,cached INTEGER DEFAULT 0,output INTEGER DEFAULT 0,reasoning INTEGER DEFAULT 0,tool TEXT,category TEXT);
CREATE INDEX IF NOT EXISTS events_time ON events(time);
CREATE INDEX IF NOT EXISTS events_request_page ON events(time DESC,key DESC) WHERE kind='token';
CREATE INDEX IF NOT EXISTS events_tool_summary ON events(time,tool,category) WHERE kind='tool';
CREATE INDEX IF NOT EXISTS events_skill_summary ON events(time,tool,session) WHERE kind='skill';
CREATE INDEX IF NOT EXISTS events_request_session ON events(session,time DESC,key DESC) WHERE kind='token';
CREATE TABLE IF NOT EXISTS event_revisions(kind TEXT PRIMARY KEY,revision INTEGER NOT NULL);
INSERT OR IGNORE INTO event_revisions VALUES('activity',0),('tool',0),('skill',0),('token',0);
CREATE TRIGGER IF NOT EXISTS events_revision_insert AFTER INSERT ON events BEGIN
  INSERT INTO event_revisions VALUES(NEW.kind,1) ON CONFLICT(kind) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS events_revision_delete AFTER DELETE ON events BEGIN
  INSERT INTO event_revisions VALUES(OLD.kind,1) ON CONFLICT(kind) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS events_revision_update AFTER UPDATE ON events BEGIN
  UPDATE event_revisions SET revision=revision+1 WHERE kind IN (OLD.kind,NEW.kind);
END;
CREATE TABLE IF NOT EXISTS refs(path TEXT,key TEXT,PRIMARY KEY(path,key));CREATE INDEX IF NOT EXISTS refs_key ON refs(key);`);const columns=new Set(db.prepare('PRAGMA table_info(events)').all().map(c=>c.name));for(const [name,type]of [['model','TEXT'],['effort','TEXT'],['tier','TEXT'],['dim_version','INTEGER DEFAULT 0'],['credit_meter','TEXT']])if(!columns.has(name))db.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);db.exec("CREATE INDEX IF NOT EXISTS events_kind_time ON events(kind,time); CREATE INDEX IF NOT EXISTS events_token_summary ON events(kind,time,model,tier,effort,dim_version,session,input,cached,output,reasoning)");return db;}
