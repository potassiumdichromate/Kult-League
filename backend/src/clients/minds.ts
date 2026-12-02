import { createHash } from 'node:crypto';
import { AppError, unauthorized, upstreamUnavailable } from '../api/errors';

/**
 * Hello Minds (Animoca Brands): proves who a Minds Connect access token
 * belongs to and lists their Minds.
 *
 * Minds publishes no JWKS, so the token's signature can't be checked here.
 * The token is used instead: GET /v1/users/{sub}/minds succeeds only if
 * Minds accepts it for that `sub`. It is the path Minds' own client library
 * (@animocabrands/minds-client-lib 0.1.7) calls for listMinds() with an
 * access token; it is not in their published OpenAPI spec, so a change on
 * their side shows up here as a failed link.
 *
 * It also asks a player's Mind for a match call over the Builder API's
 * messaging loop (published OpenAPI 1.0.3), with the player's own token:
 *   1. POST /v1/messaging/conversation {alias, mindId}; on 400/409 the alias
 *      exists, so GET it and check its Mind (participants, partyType 0)
 *   2. remember the fingerprints already in the newest history page
 *   3. POST /v1/messaging/message {alias, messageText}
 *   4. poll GET /v1/messaging/histories/{alias} (newest first) until a row
 *      from the Mind (senderType 0 or 2) with an unseen fingerprint arrives
 * The token is held only for the call and never logged.
 */

export interface MindSummary {
  mindId: string;
  name: string | null;
  email: string | null;
  model: string | null;
}

export interface MindsIdentity {
  mindsUserId: string;
  minds: MindSummary[];
}

export interface MindReply {
  text: string;
  fingerprint: string | null;
  /** Milliseconds from sending to seeing the reply. */
  ms: number;
}

export interface MindAsk {
  alias: string;
  mindId: string;
  text: string;
  timeoutMs: number;
  pollMs?: number;
  /** Called once the message is on Hello Minds. */
  onSent?: () => void;
}

export interface MindsGateway {
  identify(accessToken: string): Promise<MindsIdentity>;
  /** Sends one message to the Mind and waits for its reply; null when none came in time. */
  ask?(accessToken: string, q: MindAsk): Promise<MindReply | null>;
}

const ALIAS = /^[a-z0-9_-]{1,64}$/;

/** A conversation alias that is stable and always within the API's 64 characters. */
export function aliasFor(kind: string, ...ids: string[]): string {
  const alias = `${kind}-${createHash('sha256').update(ids.join(':')).digest('hex').slice(0, 32)}`;
  if (!ALIAS.test(alias)) throw new Error('bad alias kind');
  return alias;
}

interface HistoryRow {
  fingerprint?: string;
  messageId?: string;
  senderType?: number;
  messageText?: string;
}

const INTERNAL_SUBJECT = '#moca#';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reads (does not verify) the `sub` of a Minds access token. */
export function mindsSubject(accessToken: string): string | undefined {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub.length > 0 && payload.sub.length <= 200 ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

export class MindsClient implements MindsGateway {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  async identify(accessToken: string): Promise<MindsIdentity> {
    const sub = mindsSubject(accessToken);
    if (!sub) throw unauthorized('that is not a Minds access token');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/users/${encodeURIComponent(sub)}/minds`, {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        signal: controller.signal,
      });
    } catch {
      throw upstreamUnavailable('Hello Minds is unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 || res.status === 403) throw unauthorized('Hello Minds rejected the sign-in; sign in with Minds again');
    if (!res.ok) throw upstreamUnavailable(`Hello Minds answered ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw upstreamUnavailable('Hello Minds returned an unreadable response');
    }
    const rows = Array.isArray(body) ? body : Array.isArray((body as { items?: unknown })?.items) ? (body as { items: unknown[] }).items : undefined;
    if (!rows) throw new AppError(503, 'upstream_unavailable', 'Hello Minds returned an unexpected response');
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    const minds = rows.flatMap((r) => {
      const o = (r ?? {}) as Record<string, unknown>;
      return typeof o.mindId === 'string' && o.mindId ? [{ mindId: o.mindId, name: str(o.name), email: str(o.email), model: str(o.model) }] : [];
    });
    return { mindsUserId: sub, minds };
  }

  /** One messaging call. A GET retries on network errors, 429 and 502-504; a POST only when refused with 429 (or 409 on send). */
  private async call<T>(accessToken: string, method: 'GET' | 'POST', path: string, body?: unknown, retry409 = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        // A GET is safe to repeat; a POST may have landed, so it is not.
        if (method === 'GET' && attempt < 2) { await sleep(400 * 2 ** attempt); continue; }
        throw upstreamUnavailable('Hello Minds is unreachable');
      }
      if (res.ok) {
        const text = await res.text();
        try {
          return (text ? JSON.parse(text) : {}) as T;
        } catch {
          throw upstreamUnavailable('Hello Minds returned an unreadable response');
        }
      }
      const retryable = res.status === 429 || (method === 'GET' && res.status >= 502 && res.status <= 504) || (retry409 && res.status === 409);
      if (retryable && attempt < 3) {
        const after = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 250 * 2 ** attempt + Math.random() * 100);
        continue;
      }
      if (res.status === 401) throw unauthorized('Hello Minds rejected the sign-in; sign in with Minds again');
      if (res.status === 403) throw new AppError(403, 'forbidden', 'Hello Minds refused: sign in with Minds again and allow messaging');
      if (res.status === 400 || res.status === 404 || res.status === 409) throw new AppError(res.status, 'minds_refused', `Hello Minds answered ${res.status}`);
      throw upstreamUnavailable(`Hello Minds answered ${res.status}`);
    }
  }

  private async ensureConversation(accessToken: string, alias: string, mindId: string): Promise<void> {
    if (!ALIAS.test(alias)) throw new AppError(400, 'bad_request', 'bad conversation alias');
    try {
      await this.call(accessToken, 'POST', '/v1/messaging/conversation', { alias, mindId });
    } catch (first) {
      if (!(first instanceof AppError) || (first.statusCode !== 400 && first.statusCode !== 409)) throw first;
      let conv: { participants?: { partyId?: string; partyType?: number }[]; mindId?: string };
      try {
        conv = await this.call(accessToken, 'GET', `/v1/messaging/conversations/${encodeURIComponent(alias)}`);
      } catch {
        throw first; // the original refusal says more
      }
      const minds = new Set((conv.participants ?? []).filter((p) => p.partyType === 0).map((p) => p.partyId));
      if (typeof conv.mindId === 'string') minds.add(conv.mindId);
      if (minds.size && !minds.has(mindId)) throw new AppError(409, 'conflict', 'that conversation belongs to another Mind');
    }
  }

  private async history(accessToken: string, alias: string, limit: number): Promise<HistoryRow[]> {
    const rows = await this.call<unknown>(accessToken, 'GET', `/v1/messaging/histories/${encodeURIComponent(alias)}?limit=${limit}`);
    return Array.isArray(rows) ? (rows as HistoryRow[]) : [];
  }

  async ask(accessToken: string, q: MindAsk): Promise<MindReply | null> {
    await this.ensureConversation(accessToken, q.alias, q.mindId);
    const seen = new Set((await this.history(accessToken, q.alias, 50)).map((r) => r.fingerprint ?? r.messageId).filter(Boolean));
    const sentAt = Date.now();
    await this.call(accessToken, 'POST', '/v1/messaging/message', { alias: q.alias, messageText: q.text }, true);
    q.onSent?.();
    const deadline = sentAt + q.timeoutMs;
    const sent = q.text.trim();
    while (Date.now() < deadline) {
      await sleep(Math.min(q.pollMs ?? 2_000, Math.max(0, deadline - Date.now())));
      let rows: HistoryRow[];
      try {
        rows = await this.history(accessToken, q.alias, 20);
      } catch (e) {
        if (e instanceof AppError && e.statusCode < 500 && e.statusCode !== 429) throw e;
        continue;
      }
      // Oldest unseen first, so a two-part reply is read from its start.
      for (const row of [...rows].reverse()) {
        const id = row.fingerprint ?? row.messageId;
        const body = (row.messageText ?? '').replace(INTERNAL_SUBJECT, '').trim();
        if (!id || seen.has(id) || !body || body === sent) continue;
        if (row.senderType !== 0 && row.senderType !== 2) { seen.add(id); continue; }
        return { text: body, fingerprint: row.fingerprint ?? null, ms: Date.now() - sentAt };
      }
    }
    return null;
  }
}
