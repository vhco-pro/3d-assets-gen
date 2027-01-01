// Managed API tokens stored hashed (SHA-256) in <dataDir>/api-tokens.json.
// Allows agents and CLI tools to authenticate via Authorization: Bearer <token> in both token and WorkOS modes.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sameSecret } from "./auth.ts";

const FILE_NAME = "api-tokens.json";
const MAX_TOKENS = 50;
const MAX_NAME_CHARS = 60;
const LAST_USED_FLUSH_MS = 60_000;

export interface ApiTokenView {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface StoredToken extends ApiTokenView {
  hash: string;
}

interface TokenFile {
  version: 1;
  tokens: StoredToken[];
}

export interface TokenStore {
  list(): ApiTokenView[];
  create(name: string): { token: string; record: ApiTokenView };
  revoke(id: string): boolean;
  verify(secret: string): boolean;
}

export class TokenStoreError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isoUtc(ms: number): string {
  return new Date(ms).toISOString();
}

function toView(row: StoredToken): ApiTokenView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

export function createTokenStore(dataDir: string, now: () => number = Date.now): TokenStore {
  const path = join(dataDir, FILE_NAME);
  let tokens: StoredToken[] = load();
  const lastWrite = new Map<string, number>();

  function load(): StoredToken[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed !== "object" || parsed === null) return [];
      const rawTokens = (parsed as { tokens?: unknown }).tokens;
      if (!Array.isArray(rawTokens)) return [];
      return rawTokens.filter((entry): entry is StoredToken => {
        if (typeof entry !== "object" || entry === null) return false;
        const t = entry as Record<string, unknown>;
        return (
          typeof t.id === "string" &&
          typeof t.name === "string" &&
          typeof t.prefix === "string" &&
          typeof t.hash === "string" &&
          typeof t.createdAt === "string" &&
          (typeof t.lastUsedAt === "string" || t.lastUsedAt === null)
        );
      });
    } catch {
      return [];
    }
  }

  function save(): void {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
    const payload: TokenFile = { version: 1, tokens };
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  }

  return {
    list(): ApiTokenView[] {
      return tokens.map(toView);
    },

    create(rawName: string): { token: string; record: ApiTokenView } {
      const name = rawName.trim();
      if (name.length === 0 || name.length > MAX_NAME_CHARS) {
        throw new TokenStoreError(422, `name must be between 1 and ${String(MAX_NAME_CHARS)} characters.`);
      }
      if (tokens.length >= MAX_TOKENS) {
        throw new TokenStoreError(409, `At most ${String(MAX_TOKENS)} API tokens can exist at once. Revoke an unused token first.`);
      }
      const token = `ast_${randomBytes(32).toString("base64url")}`;
      const record: StoredToken = {
        id: randomUUID(),
        name,
        prefix: token.slice(0, 12),
        hash: sha256Hex(token),
        createdAt: isoUtc(now()),
        lastUsedAt: null,
      };
      tokens = [record, ...tokens];
      save();
      return { token, record: toView(record) };
    },

    revoke(id: string): boolean {
      const next = tokens.filter((t) => t.id !== id);
      if (next.length === tokens.length) return false;
      tokens = next;
      lastWrite.delete(id);
      save();
      return true;
    },

    verify(secret: string): boolean {
      if (tokens.length === 0) return false;
      const digest = sha256Hex(secret);
      let matched: StoredToken | null = null;
      for (const row of tokens) {
        if (sameSecret(digest, row.hash)) matched = row;
      }
      if (!matched) return false;
      const ts = now();
      const prev = lastWrite.get(matched.id) ?? 0;
      if (matched.lastUsedAt === null || ts - prev >= LAST_USED_FLUSH_MS) {
        matched.lastUsedAt = isoUtc(ts);
        lastWrite.set(matched.id, ts);
        try {
          save();
        } catch {
          // Non-fatal on read-only or transient disk error; auth still succeeded.
        }
      }
      return true;
    },
  };
}
