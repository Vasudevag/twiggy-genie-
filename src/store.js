import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { normalizeAllergens } from './catalogue.js';

const derive = promisify(scrypt);
const missingSalt = randomBytes(16).toString('hex');
const sessionDigest = token => createHash('sha256').update(token).digest('hex');
const day = 86400000;

export class AppError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, password_hash TEXT,
      profile TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('account','eval','demo'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0, guards TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS cart_items (
      user_id TEXT NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 50),
      PRIMARY KEY (user_id, dish_id)
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cart_revision INTEGER NOT NULL, stage INTEGER NOT NULL CHECK(stage IN (1, 2)), expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS confirmations_owner ON confirmations(user_id);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      snapshot TEXT NOT NULL, placed_at INTEGER NOT NULL, cancelled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS orders_owner ON orders(user_id, placed_at DESC);
    CREATE TABLE IF NOT EXISTS genie_sessions (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, state TEXT NOT NULL
    );
  `);
  const sql = new Map();
  const stmt = query => {
    if (!sql.has(query)) sql.set(query, db.prepare(query));
    return sql.get(query);
  };
  const transaction = action => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const decode = record => record && ({
    id: record.id, name: record.name, email: record.email,
    profile: JSON.parse(record.profile), kind: record.kind,
  });

  function issue(user, ttl) {
    const token = randomBytes(32).toString('base64url');
    stmt('INSERT INTO sessions VALUES (?, ?, ?)').run(sessionDigest(token), user.id, Date.now() + ttl);
    return { token, user };
  }
  function create({ name, email = null, passwordHash = null, kind, profile }, ttl) {
    return transaction(() => {
      const user = {
        id: randomUUID(), name, email, kind,
        profile: { ...profile, allergens: normalizeAllergens(profile.allergens), address: profile.address ?? `${profile.city} city centre` },
      };
      stmt('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?)').run(user.id, name, email, passwordHash, JSON.stringify(user.profile), kind);
      stmt('INSERT INTO carts (user_id) VALUES (?)').run(user.id);
      return issue(user, ttl);
    });
  }
  async function signup({ name, email, password, profile }) {
    const salt = randomBytes(16).toString('hex');
    const key = (await derive(password, salt, 64)).toString('hex');
    try {
      return create({ name, email, passwordHash: `${salt}:${key}`, kind: 'account', profile }, 14 * day);
    } catch (error) {
      if (error.errcode === 2067) throw new AppError('EMAIL_IN_USE', 'An account already uses that email address.', 409);
      throw error;
    }
  }
  async function login({ email, password }) {
    const row = stmt('SELECT * FROM users WHERE email = ?').get(email);
    const [salt, key] = row?.password_hash?.split(':') ?? [missingSalt, '0'.repeat(128)];
    const candidate = await derive(password, salt, 64);
    if (!timingSafeEqual(candidate, Buffer.from(key, 'hex')) || !row) {
      throw new AppError('BAD_LOGIN', 'Email or password did not match.', 401);
    }
    return issue(decode(row), 14 * day);
  }
  function authenticate(token) {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return decode(stmt('SELECT u.* FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.digest = ? AND s.expires_at > ?')
      .get(sessionDigest(token), Date.now()));
  }
  return {
    stmt, transaction, signup, login, authenticate, close: () => db.close(),
    getUser: id => decode(stmt('SELECT * FROM users WHERE id = ?').get(id)),
    revoke: token => stmt('DELETE FROM sessions WHERE digest = ?').run(sessionDigest(token)),
    newDemo: (profile, kind = 'eval') => create({ name: kind === 'demo' ? 'Demo guest' : 'Evaluator', kind, profile }, day),
    getGenie: id => JSON.parse(stmt('SELECT state FROM genie_sessions WHERE user_id = ?').get(id)?.state ?? '{}'),
    saveGenie: (id, state) => stmt('INSERT INTO genie_sessions VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET state = excluded.state')
      .run(id, JSON.stringify(state)),
  };
}
