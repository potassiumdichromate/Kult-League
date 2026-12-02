/**
 * A Mind's public football record: each pick it locked, graded against the
 * match result and against the 0G baseline (the most likely outcome under
 * the shared 0G Compute forecast) on the record's markets, plus its career
 * comparison from ai-infrastructure. Read by Kult Sports' match room and
 * Kult World's Agent Passport (GET /v1/minds/:mindId/record).
 */
import type { MatchOutcome, PublicForecast, RecordSubmission } from '../clients/ai-infra';
import { RECORD_LINES } from './rules';

type RecordPicks = RecordSubmission['picks'];
export type RecordMarket = 'result' | 'score' | 'totalCorners' | 'totalCards' | 'scorer';

/** The 0G baseline's picks on the record's markets: the forecast's most likely value in each. */
export function baselinePicks(f: PublicForecast): RecordPicks {
  const r = f.result;
  const result = (['HOME', 'DRAW', 'AWAY'] as const).reduce((best, k) => (r[k] > r[best] ? k : best), 'HOME' as 'HOME' | 'DRAW' | 'AWAY');
  const top = [...(f.correctScore?.scores ?? [])].sort((a, b) => b.p - a.p)[0];
  const scorer = [...(f.scorers ?? [])].sort((a, b) => b.p - a.p)[0];
  return {
    result,
    score: top ? { home: top.home, away: top.away } : { home: 1, away: 1 },
    totalCorners: f.totalCorners.pOver >= 0.5 ? 'OVER' : 'UNDER',
    totalCards: f.totalCards.pOver >= 0.5 ? 'OVER' : 'UNDER',
    scorerId: scorer ? scorer.playerId : null,
  };
}

/** What actually happened on the record's markets, or null before full time. */
export function actualOn(o: MatchOutcome | null): { result: string; score: { home: number; away: number }; totalCorners: string | null; totalCards: string | null; scorers: string[] | null } | null {
  if (!o || o.status !== 'FINISHED' || !o.regulation) return null;
  const { home, away } = o.regulation;
  return {
    result: home > away ? 'HOME' : home < away ? 'AWAY' : 'DRAW',
    score: { home, away },
    totalCorners: o.totalCorners === undefined ? null : o.totalCorners > RECORD_LINES.totalCorners ? 'OVER' : 'UNDER',
    totalCards: o.totalCards === undefined ? null : o.totalCards > RECORD_LINES.totalCards ? 'OVER' : 'UNDER',
    scorers: o.scorers ?? null,
  };
}

export interface MarketGrade {
  market: RecordMarket;
  mind: string;
  mindHit: boolean | null;
  baseline: string | null;
  baselineHit: boolean | null;
  actual: string | null;
}

/** Market by market: the Mind's pick, the baseline's, what happened, and who was right (null = not graded). */
export function gradeAgainstBaseline(
  mind: RecordPicks,
  base: RecordPicks | null,
  o: MatchOutcome | null,
  names: (playerId: string) => string,
): MarketGrade[] {
  const a = actualOn(o);
  const score = (s: { home: number; away: number }) => `${s.home}-${s.away}`;
  const ou = (v: string, line: number) => `${v === 'OVER' ? 'Over' : 'Under'} ${line}`;
  const hit = (pick: string | null | undefined, actual: string | null | undefined) => (a && pick !== null && pick !== undefined && actual !== null && actual !== undefined ? pick === actual : null);
  const scorerHit = (id: string | null) => (a && a.scorers ? id !== null && a.scorers.includes(id) : null);
  return [
    { market: 'result', mind: mind.result, mindHit: hit(mind.result, a?.result), baseline: base?.result ?? null, baselineHit: base ? hit(base.result, a?.result) : null, actual: a?.result ?? null },
    {
      market: 'score', mind: score(mind.score), mindHit: hit(score(mind.score), a ? score(a.score) : null),
      baseline: base ? score(base.score) : null, baselineHit: base ? hit(score(base.score), a ? score(a.score) : null) : null, actual: a ? score(a.score) : null,
    },
    {
      market: 'totalCorners', mind: ou(mind.totalCorners, RECORD_LINES.totalCorners), mindHit: hit(mind.totalCorners, a?.totalCorners),
      baseline: base ? ou(base.totalCorners, RECORD_LINES.totalCorners) : null, baselineHit: base ? hit(base.totalCorners, a?.totalCorners) : null,
      actual: a?.totalCorners ? ou(a.totalCorners, RECORD_LINES.totalCorners) : null,
    },
    {
      market: 'totalCards', mind: ou(mind.totalCards, RECORD_LINES.totalCards), mindHit: hit(mind.totalCards, a?.totalCards),
      baseline: base ? ou(base.totalCards, RECORD_LINES.totalCards) : null, baselineHit: base ? hit(base.totalCards, a?.totalCards) : null,
      actual: a?.totalCards ? ou(a.totalCards, RECORD_LINES.totalCards) : null,
    },
    {
      market: 'scorer', mind: mind.scorerId ? names(mind.scorerId) : 'No scorer', mindHit: mind.scorerId ? scorerHit(mind.scorerId) : null,
      baseline: base?.scorerId ? names(base.scorerId) : null, baselineHit: base?.scorerId ? scorerHit(base.scorerId) : null,
      actual: a?.scorers ? (a.scorers.length ? a.scorers.map(names).join(', ') : 'No goals') : null,
    },
  ];
}

export const tally = (grades: MarketGrade[]) => ({
  mind: grades.filter((g) => g.mindHit === true).length,
  baseline: grades.filter((g) => g.baselineHit === true).length,
  graded: grades.filter((g) => g.mindHit !== null).length,
});
