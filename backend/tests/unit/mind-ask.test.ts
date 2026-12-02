import { describe, expect, it } from 'vitest';
import { aliasFor, MindsClient } from '../../src/clients/minds';
import { cleanRationale, matchPrompt, parseMatchCall } from '../../src/game/mind-ask';

const squad = [
  { id: '1001', name: 'Bukayo Test', side: 'HOME' as const },
  { id: '2001', name: 'Cole Test', side: 'AWAY' as const },
  { id: '2002', name: 'Cole Test', side: 'AWAY' as const }, // a namesake: names alone are ambiguous
  { id: '2003', name: 'Enzo Test', side: 'AWAY' as const },
];
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = `${b64({ alg: 'RS256' })}.${b64({ sub: 'mu-1' })}.sig`;

describe('reading a Mind\'s match call', () => {
  it('takes the first JSON object, with a string or object score', () => {
    const a = parseMatchCall('Here it is.\n{"outcome":"away","score":"0-2","corners":8,"cards":"5","scorer":"2003","conviction":"High","reason":"They press."}', squad);
    expect(a).toEqual({ ok: true, decision: { picks: { outcome: 'AWAY', score: { home: 0, away: 2 }, corners: 8, cards: 5, scorerId: '2003' }, conviction: 'HIGH', rationale: 'They press.', evidence: [] } });
    const b = parseMatchCall('{"outcome":"DRAW","score":{"home":1,"away":1},"corners":9,"cards":4,"scorer":"none"}', squad);
    expect(b).toMatchObject({ ok: true, decision: { picks: { score: { home: 1, away: 1 }, scorerId: null }, conviction: 'MEDIUM' } });
  });

  it('matches a scorer by name only when exactly one player has it', () => {
    expect(parseMatchCall('{"outcome":"AWAY","score":"0-1","corners":8,"cards":5,"scorer":"enzo test"}', squad)).toMatchObject({ ok: true, decision: { picks: { scorerId: '2003' } } });
    expect(parseMatchCall('{"outcome":"AWAY","score":"0-1","corners":8,"cards":5,"scorer":"Cole Test"}', squad)).toMatchObject({ ok: false, problem: expect.stringMatching(/not in either squad/) });
  });

  it('fills nothing in: a missing market is a problem, not a default', () => {
    expect(parseMatchCall('Arsenal 2-1, trust me', squad)).toEqual({ ok: false, problem: 'its reply has no JSON call' });
    expect(parseMatchCall('{"outcome":"HOME","corners":8,"cards":5}', squad)).toMatchObject({ ok: false, problem: 'no exact score' });
    expect(parseMatchCall('{"outcome":"HOME","score":"2-1","cards":5}', squad)).toMatchObject({ ok: false, problem: 'no total corners or cards' });
    expect(parseMatchCall('{"outcome":"WIN","score":"2-1","corners":8,"cards":5}', squad)).toMatchObject({ ok: false });
    expect(parseMatchCall('{"outcome":"HOME","score":"22-1","corners":8,"cards":5}', squad)).toMatchObject({ ok: false, problem: 'no exact score' });
  });

  it('keeps the rationale to one clean paragraph without links or addresses', () => {
    expect(cleanRationale('See https://x.io and mail a@b.co\n\nnow')).toBe('See [link] and mail [address] now');
    expect(cleanRationale('x'.repeat(900))).toHaveLength(600);
  });

  it('sends the match, the squads by id, the record lines and the reply format', () => {
    const text = matchPrompt({
      agencyName: 'Pixel FC', homeTeam: 'Arsenal', awayTeam: 'Chelsea', leagueName: 'Premier League', kickoffAt: '2026-10-03T14:00:00Z',
      squad, absences: [{ name: 'Saliba', side: 'HOME', type: 'Injury', reason: 'Knee' }],
      desk: { summary: 'Desk leans home.', picks: { outcome: 'HOME', score: { home: 2, away: 1 }, corners: 10, cards: 4, scorerName: 'Bukayo Test' } },
      lines: { totalCorners: 9.5, totalCards: 4.5 },
    });
    for (const bit of ['"Pixel FC"', 'kickoff 2026-10-03 14:00 UTC', 'Saliba (Arsenal, Injury: Knee)', "Your desk's draft: HOME, 2-1", '1001 Bukayo Test', '2003 Enzo Test', '9.5 corners and 4.5 cards', 'do not message anyone else']) expect(text).toContain(bit);
  });
});

describe('Minds messaging loop', () => {
  it('reuses its conversation, skips what it had seen and its own words, and returns the Mind\'s reply', async () => {
    const calls: string[] = [];
    let polls = 0;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const fetchImpl = (async (u: string, init: RequestInit) => {
      const path = new URL(u).pathname;
      calls.push(`${init.method} ${path}`);
      expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`);
      if (path === '/v1/messaging/conversation') return json(409, { error: { type: 'ALIAS_EXISTS' } });
      if (path.startsWith('/v1/messaging/conversations/')) return json(200, { participants: [{ partyId: 'm1', partyType: 0 }, { partyId: 'mu-1', partyType: 1 }] });
      if (path === '/v1/messaging/message') return json(200, { messageId: 'x' });
      if (path.startsWith('/v1/messaging/histories/')) {
        const old = { fingerprint: 'f0', senderType: 0, messageText: 'an old answer' };
        if (polls++ === 0) return json(200, [old]);
        if (polls === 2) return json(200, [{ fingerprint: 'f1', senderType: 1, messageText: 'the prompt' }, old]);
        return json(200, [{ fingerprint: 'f2', senderType: 0, messageText: '#moca#{"outcome":"HOME"}' }, { fingerprint: 'f1', senderType: 1, messageText: 'the prompt' }, old]);
      }
      return json(404, {});
    }) as unknown as typeof fetch;
    let sent = false;
    const reply = await new MindsClient('https://m.test', fetchImpl).ask(token, { alias: aliasFor('kultsports', 'a', 'm1'), mindId: 'm1', text: 'the prompt', timeoutMs: 2_000, pollMs: 1, onSent: () => { sent = true; } });
    expect(reply).toMatchObject({ text: '{"outcome":"HOME"}', fingerprint: 'f2' });
    expect(sent).toBe(true);
    expect(calls.slice(0, 4)).toEqual(['POST /v1/messaging/conversation', `GET /v1/messaging/conversations/${aliasFor('kultsports', 'a', 'm1')}`, `GET /v1/messaging/histories/${aliasFor('kultsports', 'a', 'm1')}`, 'POST /v1/messaging/message']);
  });

  it('refuses a conversation that belongs to another Mind, and gives up quietly when no reply comes', async () => {
    const other = (async (u: string) => {
      const path = new URL(u).pathname;
      if (path === '/v1/messaging/conversation') return new Response('{}', { status: 400 });
      return new Response(JSON.stringify({ participants: [{ partyId: 'someone-else', partyType: 0 }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(new MindsClient('https://m.test', other).ask(token, { alias: 'kultsports-x', mindId: 'm1', text: 't', timeoutMs: 50 })).rejects.toMatchObject({ statusCode: 409 });

    const silent = (async (u: string) => new Response(new URL(u).pathname.startsWith('/v1/messaging/histories/') ? '[]' : '{}', { status: 200 })) as unknown as typeof fetch;
    expect(await new MindsClient('https://m.test', silent).ask(token, { alias: 'kultsports-y', mindId: 'm1', text: 't', timeoutMs: 30, pollMs: 5 })).toBeNull();
  });

  it('makes aliases the API accepts', () => {
    expect(aliasFor('kultsports', 'agency', 'mind')).toMatch(/^kultsports-[0-9a-f]{32}$/);
    expect(aliasFor('kultsports', 'agency', 'mind')).toBe(aliasFor('kultsports', 'agency', 'mind'));
  });
});
