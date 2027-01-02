// Managed API tokens stored hashed (SHA-256) in <dataDir>/api-tokens.json.
// Allows agents and CLI tools to authenticate via Authorization: Bearer <token> in both token and WorkOS modes.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReporter } from "../cli/report.ts";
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

function isStoredToken(entry: unknown): entry is StoredToken {
  if (typeof entry !== "object" || entry === null) return false;
  const token = entry as Record<string, unknown>;
  return typeof token.id === "string"
    && typeof token.name === "string"
    && typeof token.prefix === "string"
    && typeof token.hash === "string"
    && typeof token.createdAt === "string"
    && (typeof token.lastUsedAt === "string" || token.lastUsedAt === null);
}

export function createTokenStore(dataDir: string, now: () => number = Date.now): TokenStore {
  const path = join(dataDir, FILE_NAME);
  let tokens: StoredToken[] = load();
  const lastWrite = new Map<string, number>();

  function load(): StoredToken[] {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
      throw new Error(`Could not read ${FILE_NAME}.`, { cause: error });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${FILE_NAME} is not valid JSON.`);
    }
    const file = parsed as { version?: unknown; tokens?: unknown } | null;
    if (file?.version !== 1 || !Array.isArray(file.tokens) || !file.tokens.every(isStoredToken)) {
      throw new Error(`${FILE_NAME} has an invalid or unsupported token format.`);
    }
    return file.tokens;
  }

  function save(next: StoredToken[]): void {
    const tmp = `${path}.tmp-${randomUUID()}`;
    const payload: TokenFile = { version: 1, tokens: next };
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        createReporter().fail("could not clean up the temporary API token file");
      }
      throw new TokenStoreError(503, "Could not save API tokens. Try again after checking storage.");
    }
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
      const next = [record, ...tokens];
      save(next);
      tokens = next;
      return { token, record: toView(record) };
    },

    revoke(id: string): boolean {
      const next = tokens.filter((t) => t.id !== id);
      if (next.length === tokens.length) return false;
      save(next);
      tokens = next;
      lastWrite.delete(id);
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
      const prev = lastWrite.get(matched.id);
      if (prev === undefined || ts - prev >= LAST_USED_FLUSH_MS) {
        matched.lastUsedAt = isoUtc(ts);
        lastWrite.set(matched.id, ts);
        try {
          save(tokens);
        } catch {
          createReporter().fail("could not save API token usage metadata");
        }
      }
      return true;
    },
  };
}
