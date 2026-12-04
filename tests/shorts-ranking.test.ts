import { describe, it, expect } from 'vitest';
import {
  SHORT_TOPICS,
  SHORT_TOPIC_SLUGS,
  interestDelta,
  rankShorts,
  scoreShort,
  tagsForShort,
  unitHash,
  type RankCandidate,
  type RankContext,
} from '../shared/shorts.ts';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const cand = (id: string, o: Partial<RankCandidate> = {}): RankCandidate => ({
  id,
  channel_title: `ch_${id}`,
  tags: ['comedy'],
  published_at: '2026-12-01T00:00:00Z',
  fetched_at: '2026-12-02T00:00:00Z',
  likes_count: 0,
  views_count: 0,
  skips_count: 0,
  ...o,
});
const ctx = (o: Partial<RankContext> = {}): RankContext => ({ nowMs: NOW, interests: new Map(), trends: new Map(), seed: 'u:2026-12-03', ...o });

describe('Shorts topics', () => {
  it('every topic has a unique slug, a label, at least one query and one keyword', () => {
    expect(SHORT_TOPIC_SLUGS.size).toBe(SHORT_TOPICS.length);
    for (const t of SHORT_TOPICS) {
      expect(t.slug).toMatch(/^[a-z0-9-]+$/);
      expect(t.label).toBeTruthy();
      expect(t.queries.length).toBeGreaterThan(0);
      expect(t.keywords.length).toBeGreaterThan(0);
    }
  });

  it('tags come only from the fixed list: the seed first, then whole-word keyword matches, at most 4', () => {
    expect(tagsForShort('Funny cricket moments', 'cricket')).toEqual(['cricket', 'comedy']);
    expect(tagsForShort('Study tips before the exam', 'academics')).toEqual(['academics']);
    expect(tagsForShort('totally unrelated words')).toEqual([]);
    expect(tagsForShort('hack the planet', 'not-a-topic')).toEqual([]);
    // whole words only: "scientist" must not match "science", "ai" must not match "rain"
    expect(tagsForShort('rain and a scientist')).toEqual([]);
    expect(tagsForShort('coding gaming music fashion travel study funny', 'technology').length).toBe(4);
  });
});

describe('scoring and ranking', () => {
  it('prefers topics the person likes over ones they do not', () => {
    const c = ctx({ interests: new Map([['gaming', 6], ['comedy', -4]]) });
    expect(scoreShort(cand('a', { tags: ['gaming'] }), c)).toBeGreaterThan(scoreShort(cand('b', { tags: ['comedy'] }), c));
  });

  it('boosts what is trending, prefers newer uploads, and trusts shorts people liked over ones they skipped', () => {
    const base = ctx();
    expect(scoreShort(cand('a'), ctx({ trends: new Map([['comedy', 1]]) }))).toBeGreaterThan(scoreShort(cand('a'), base));
    expect(scoreShort(cand('a', { published_at: '2026-12-02T00:00:00Z' }), base)).toBeGreaterThan(scoreShort(cand('a', { published_at: '2026-01-01T00:00:00Z' }), base));
    expect(scoreShort(cand('a', { likes_count: 9, views_count: 10 }), base)).toBeGreaterThan(scoreShort(cand('a', { skips_count: 9, views_count: 10 }), base));
  });

  it('one like on one view is not treated as a certain hit (smoothing)', () => {
    const one = scoreShort(cand('a', { likes_count: 1, views_count: 1 }), ctx());
    const many = scoreShort(cand('a', { likes_count: 90, views_count: 100 }), ctx());
    expect(many).toBeGreaterThan(one);
  });

  it('exploration is deterministic for the same person and day, and differs between days', () => {
    expect(unitHash('x')).toBe(unitHash('x'));
    expect(unitHash('x')).toBeGreaterThanOrEqual(0);
    expect(unitHash('x')).toBeLessThan(1);
    const a = scoreShort(cand('a'), ctx({ seed: 'u:2026-12-03' }));
    expect(scoreShort(cand('a'), ctx({ seed: 'u:2026-12-03' }))).toBe(a);
    expect(scoreShort(cand('a'), ctx({ seed: 'u:2026-12-04' }))).not.toBe(a);
  });

  it('exploration never fights a known interest: no bonus for a topic the person already likes', () => {
    const liked = ctx({ interests: new Map([['comedy', 5]]), seed: 'u:1' });
    const noExplore = scoreShort(cand('a'), { ...liked, seed: 'u:1' });
    expect(scoreShort(cand('a'), { ...liked, seed: 'u:2' })).toBe(noExplore);
  });

  it('is stable: the same input always gives the same order, ties broken by id', () => {
    const list = ['c', 'a', 'b'].map((id) => cand(id, { channel_title: id, tags: [`t${id}`] }));
    const one = rankShorts(list, ctx(), 3).map((c) => c.id);
    const two = rankShorts([...list].reverse(), ctx(), 3).map((c) => c.id);
    expect(one).toEqual(two);
  });

  it('keeps variety: at most 2 per channel and 3 per lead topic in a page, then fills the rest', () => {
    const same = Array.from({ length: 6 }, (_, i) => cand(`s${i}`, { channel_title: 'one', likes_count: 50 - i, views_count: 60 }));
    const others = Array.from({ length: 4 }, (_, i) => cand(`o${i}`, { channel_title: `o${i}`, tags: ['gaming'] }));
    const page = rankShorts([...same, ...others], ctx(), 6);
    const fromOne = page.filter((c) => c.channel_title === 'one').length;
    expect(fromOne).toBe(2);
    expect(page).toHaveLength(6);
    // not enough variety to fill 8: the leftovers come back in score order instead of leaving the page short
    expect(rankShorts(same, ctx(), 6)).toHaveLength(6);
  });

  it('never returns more than the limit, and nothing from an empty pool', () => {
    expect(rankShorts([], ctx(), 8)).toEqual([]);
    expect(rankShorts(Array.from({ length: 30 }, (_, i) => cand(`x${i}`, { channel_title: `c${i}` })), ctx(), 8)).toHaveLength(8);
  });
});

describe('what a reaction teaches', () => {
  it('a like teaches a lot, an early skip pushes down, a report pushes down hard', () => {
    expect(interestDelta('like', 0, 30)).toBeGreaterThan(2);
    expect(interestDelta('unlike', 0, 30)).toBeLessThan(0);
    expect(interestDelta('skip', 500, 30)).toBeLessThan(interestDelta('skip', 9000, 30));
    expect(interestDelta('skip', 500, 30)).toBeLessThan(0);
    expect(interestDelta('report', 0, 30)).toBeLessThan(interestDelta('skip', 500, 30));
  });
  it('watching most of a short counts, a glance does not', () => {
    expect(interestDelta('view', 28_000, 30)).toBeGreaterThan(interestDelta('view', 14_000, 30));
    expect(interestDelta('view', 14_000, 30)).toBeGreaterThan(0);
    expect(interestDelta('view', 1_000, 30)).toBe(0);
    expect(interestDelta('view', 5_000, 0)).toBe(0);
    expect(interestDelta('unplayable', 0, 30)).toBe(0);
  });
});
