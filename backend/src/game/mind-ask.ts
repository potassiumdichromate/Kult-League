import type { Decision } from './director';

/**
 * "Ask my Mind" (docs/ARCHITECTURE.md, "Mind directors"): the owner asks
 * their linked Mind for the final call on one match, over Hello Minds
 * messaging. This module writes what the Mind is sent and reads its reply;
 * DirectorService runs the exchange and locks the call through decide(),
 * the same path a Mind's Skill uses, so it lands on the record as
 * `mind:<mindId>`.
 */

export interface AskMatch {
  agencyName: string;
  homeTeam: string;
  awayTeam: string;
  leagueName: string;
  kickoffAt: string | Date;
  squad: ReadonlyArray<{ id: string; name: string; side: 'HOME' | 'AWAY' }>;
  absences: ReadonlyArray<{ name: string; side: 'HOME' | 'AWAY'; type: string | null; reason: string | null }>;
  /** The desk's draft, when the owner ran the analysis. */
  desk: { summary: string; picks: { outcome: string; score: { home: number; away: number }; corners: number; cards: number; scorerName: string | null } } | null;
  lines: { totalCorners: number; totalCards: number };
}

const RATIONALE_MAX = 600;
const MAX_SQUAD_LINES = 40; // per side; the prompt stays readable

const utc = (d: string | Date) => new Date(d).toISOString().slice(0, 16).replace('T', ' ');

export function matchPrompt(m: AskMatch): string {
  const side = (s: 'HOME' | 'AWAY') => m.squad.filter((p) => p.side === s).slice(0, MAX_SQUAD_LINES).map((p) => `${p.id} ${p.name}`).join('; ');
  const out = m.absences.map((a) => `${a.name} (${a.side === 'HOME' ? m.homeTeam : m.awayTeam}${a.type ? `, ${a.type}` : ''}${a.reason ? `: ${a.reason}` : ''})`);
  const d = m.desk;
  return [
    `Kult Sports. You direct the football agency "${m.agencyName}" and make its final call on this match. It is locked the moment you answer and goes on your career record, graded after full time.`,
    '',
    `Match: ${m.homeTeam} (home) vs ${m.awayTeam} (away), ${m.leagueName}, kickoff ${utc(m.kickoffAt)} UTC.`,
    out.length ? `Out: ${out.join('; ')}.` : 'No reported absences.',
    d ? `Your desk's draft: ${d.picks.outcome}, ${d.picks.score.home}-${d.picks.score.away}, ${d.picks.corners} corners, ${d.picks.cards} cards, scorer ${d.picks.scorerName ?? 'none'}. ${d.summary}` : 'Your desk has not analysed this match.',
    '',
    `${m.homeTeam} squad (id name): ${side('HOME') || 'unknown'}`,
    `${m.awayTeam} squad (id name): ${side('AWAY') || 'unknown'}`,
    '',
    `Pick: the outcome (HOME, DRAW or AWAY), the exact score (it must agree with the outcome), total corners and total cards (the record grades them over/under ${m.lines.totalCorners} corners and ${m.lines.totalCards} cards), and one goal scorer by id from the squads, or "none". The scorer's side must score in your score.`,
    'Conviction: low, medium or high.',
    '',
    'Decide from what you know and this data. Do not use your wallet or email for this, and do not message anyone else.',
    'Reply with only one line of JSON:',
    '{"outcome":"HOME|DRAW|AWAY","score":"2-1","corners":10,"cards":4,"scorer":"<id or none>","conviction":"low|medium|high","reason":"one or two sentences"}',
  ].join('\n');
}

/** A rationale fit for the record: one paragraph, no links or addresses, capped. */
export function cleanRationale(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '[link]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[address]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, RATIONALE_MAX);
}

const int = (v: unknown, lo: number, hi: number): number | undefined => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
};

function firstJson(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
    try {
      const o = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, unknown>;
    } catch { /* try a shorter span */ }
  }
  return undefined;
}

export type ParsedCall = { ok: true; decision: Decision } | { ok: false; problem: string };

/**
 * Reads the Mind's call. The Mind's numbers are taken as given; nothing is
 * filled in or corrected. A scorer it names by name (not id) is matched to
 * the squad when exactly one player has that name.
 */
export function parseMatchCall(text: string, squad: AskMatch['squad']): ParsedCall {
  const o = firstJson(text);
  if (!o) return { ok: false, problem: 'its reply has no JSON call' };
  const outcome = String(o.outcome ?? o.result ?? '').toUpperCase().trim();
  if (outcome !== 'HOME' && outcome !== 'DRAW' && outcome !== 'AWAY') return { ok: false, problem: 'no outcome (HOME, DRAW or AWAY)' };

  let home: number | undefined, away: number | undefined;
  if (typeof o.score === 'string') {
    const m = /^\s*(\d{1,2})\s*[-:–]\s*(\d{1,2})\s*$/.exec(o.score);
    if (m) { home = int(Number(m[1]), 0, 15); away = int(Number(m[2]), 0, 15); }
  } else if (o.score && typeof o.score === 'object') {
    const s = o.score as Record<string, unknown>;
    home = int(s.home, 0, 15); away = int(s.away, 0, 15);
  }
  if (home === undefined || away === undefined) return { ok: false, problem: 'no exact score' };
  const corners = int(o.corners, 0, 30);
  const cards = int(o.cards, 0, 20);
  if (corners === undefined || cards === undefined) return { ok: false, problem: 'no total corners or cards' };

  const raw = o.scorer ?? o.scorerId ?? null;
  let scorerId: string | null = null;
  if (raw !== null && raw !== undefined) {
    const v = String(raw).trim();
    if (v && !/^(none|null|no scorer|-)$/i.test(v)) {
      const byId = squad.find((p) => p.id === v);
      const byName = squad.filter((p) => p.name.toLowerCase() === v.toLowerCase());
      scorerId = byId?.id ?? (byName.length === 1 ? byName[0]!.id : null);
      if (!scorerId) return { ok: false, problem: `the scorer "${v.slice(0, 40)}" is not in either squad` };
    }
  }
  const conv = String(o.conviction ?? 'medium').toUpperCase().trim();
  const conviction = conv === 'LOW' || conv === 'HIGH' ? conv : 'MEDIUM';
  const reason = typeof o.reason === 'string' ? o.reason : typeof o.rationale === 'string' ? o.rationale : '';
  const rationale = cleanRationale(reason || text.replace(/\{[\s\S]*\}/, '')) || 'No reason given.';
  return { ok: true, decision: { picks: { outcome, score: { home, away }, corners, cards, scorerId }, conviction, rationale, evidence: [] } };
}
