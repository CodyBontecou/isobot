import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Chip, Empty, rel, Section } from './common';
import { ColumnChart, Tile } from './growth';
import type { Metrics, ReviewMetrics } from './types';

/**
 * Review: how isobot's code review is doing (runner/src/reviewMetrics.ts, docs/review.md). Reviews until a change
 * is settled and how often it merges without you are what the review system is tuned by; bad merges are the
 * guardrail, and the eval is how a change to the reviewer is judged.
 */

const pct = (n: number | null) => n === null ? '–' : `${Math.round(n * 100)}%`;
const num = (n: number | null, digits = 2) => n === null ? '–' : n.toFixed(digits).replace(/\.?0+$/, '');
const hours = (h: number | null) => h === null ? '–' : h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${num(h, 1)} h` : `${num(h / 24, 1)} days`;
const weekLabel = (week: string) => new Date(`${week}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric' });
const KIND: Record<string, string> = { reverted: 'reverted', labelled: 'marked bad', security: 'security finding' };

export function ReviewView() {
  const [review, setReview] = useState<ReviewMetrics | null | undefined>(undefined);
  const [error, setError] = useState('');
  useEffect(() => {
    let stop = false;
    const load = () => fetch('/api/metrics', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(async r => { if (!r.ok) throw new Error(`/api/metrics answered ${r.status}`); return r.json() as Promise<{ metrics: Metrics | null }>; })
      .then(body => { if (!stop) { setReview(body.metrics?.review ?? null); setError(''); } })
      .catch(err => { if (!stop) setError((err as Error).message); });
    void load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 5 * 60_000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  if (error && !review) return <div className="banner bad">{error}</div>;
  if (review === undefined) return <div className="center small"><span className="spinner" /></div>;
  if (review === null) return <div className="empty"><ShieldCheck size={20} /><strong>No review numbers yet</strong><span>The runner sends them with its next push once it runs a version with the Review view.</span></div>;

  const r = review;
  const last = r.eval.last;
  return (
    <>
      <div className="toolbar"><span className="meta" title={new Date(r.at).toLocaleString()}>Last {r.days} days · from {rel(r.at)}</span></div>

      {r.holds.length ? (
        <div className="banner bad">
          {r.holds.map(h => <div key={h.repo}>Automatic merges in <strong>{h.repo}</strong> are paused until {new Date(h.until).toLocaleDateString()}: {h.reason}</div>)}
        </div>
      ) : null}

      <div className="stats growth-stats">
        <Tile label="Reviews to settle" value={num(r.meanReviews)} sub={`mean · ${r.gated} builds`} />
        <Tile label="Settled in one review" value={pct(r.firstPass)} sub={`5+ reviews: ${pct(r.fivePlus)}`} />
        <Tile label="Merged without you" value={pct(r.gated ? r.autoMerged / r.gated : null)} sub={`${r.autoMerged} of ${r.gated}`} />
        <Tile label="Your PRs waited" value={hours(r.ownerWaitHours)} sub="median, left to you → merged" />
        <Tile label="Bad merges" value={String(r.badInWindow)} sub={`of ${r.merged} merged · ${pct(r.merged ? r.badInWindow / r.merged : null)}`} />
        <Tile label="Review eval" value={last ? num(last.score) : '–'} sub={last ? `caught ${last.caught}/${last.bad} · passed ${last.passed}/${last.clean}` : 'no run yet'} />
      </div>

      <div className="grid">
        <Section title="Reviews per build">
          {r.gated
            ? <ColumnChart label="builds" color="var(--series-1)" points={r.reviews.map(b => ({ key: b.label, label: b.label, value: b.n }))} />
            : <Empty title="No builds reached the merge gate yet" />}
        </Section>
        <Section title="Mean reviews per week">
          <ColumnChart label="mean reviews" color="var(--series-2)" format={n => num(n)}
            points={r.weeks.map(w => ({ key: w.week, label: weekLabel(w.week), value: w.meanReviews ?? 0, note: `${w.gated} builds · ${pct(w.firstPass)} in one review · ${w.autoMerged} merged by isobot` }))} />
        </Section>
      </div>

      <Section title="Verification and security">
        <table className="table">
          <tbody>
            <tr><td>Concerns checked by verifiers</td><td>{r.verify.checked}</td><td className="sub">{r.verify.rejected} dropped before they cost a round ({pct(r.verify.checked ? r.verify.rejected / r.verify.checked : null)})</td></tr>
            <tr><td>Security passes on changes that could merge</td><td>{r.security.runs}</td><td className="sub">{r.security.blocking} found something to fix first</td></tr>
          </tbody>
        </table>
      </Section>

      <Section title="Bad merges (90 days)">
        {r.bad.length ? (
          <table className="table">
            <thead><tr><th>PR</th><th>What happened</th><th>Merged by</th><th>Found</th></tr></thead>
            <tbody>
              {r.bad.map(b => (
                <tr key={`${b.owner}/${b.repo}#${b.pr}`}>
                  <td><a href={`https://github.com/${b.owner}/${b.repo}/pull/${b.pr}`} target="_blank" rel="noreferrer">{b.repo}#{b.pr}</a><div className="sub">{b.title}</div></td>
                  <td><Chip tone={b.kind === 'security' ? 'bad' : 'warn'}>{KIND[b.kind] ?? b.kind}</Chip><div className="sub">{b.evidence}</div></td>
                  <td>{b.by === 'isobot' ? 'isobot' : 'you'}</td>
                  <td title={new Date(b.at).toLocaleString()}>{rel(b.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <Empty title="No merged change has gone bad" body="A revert, the isobot:bad-merge label on a PR or its issue, or a high security finding in its files marks one." />}
      </Section>

      {r.eval.runs.length ? (
        <Section title="Review eval runs">
          <ColumnChart label="score" color="var(--series-3)" format={n => num(n)}
            points={r.eval.runs.map(run => ({ key: run.at, label: new Date(run.at).toLocaleDateString([], { month: 'short', day: 'numeric' }), value: run.score, note: `caught ${run.caught}/${run.bad}, passed ${run.passed}/${run.clean}` }))} />
        </Section>
      ) : null}
    </>
  );
}
