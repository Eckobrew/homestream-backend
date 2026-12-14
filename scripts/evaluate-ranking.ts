import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { evaluateRanking, type RankingOutcome, type RankingSnapshot } from '../src/recommender/ranking-evaluation';
import { rankingEvaluationDataset } from '../src/recommender/ranking-evaluation-store';

/** Offline, read-only replay. No .env load, model loading, live API access or model mutation. */
export async function main(args: string[]) {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!['--input', '--database', '--output', '--as-of'].includes(args[i]) || !args[i + 1] || options.has(args[i])) throw Error('Usage: ranking-evaluate (--input dataset.json | --database backup.sqlite) --output report.json [--as-of ISO_DATE]');
    options.set(args[i], args[i + 1]);
  }
  if (options.has('--input') === options.has('--database') || !options.has('--output')) throw Error('Provide one input source and an output file');
  const now = options.has('--as-of') ? Date.parse(options.get('--as-of')!) : Date.now();
  if (!Number.isFinite(now)) throw Error('Invalid --as-of date');
  const source = options.get('--input') || options.get('--database')!;
  if (resolve(source) === resolve(options.get('--output')!)) throw Error('Output must not overwrite the evaluation source');
  let dataset: { snapshots: RankingSnapshot[]; outcomes: RankingOutcome[] };
  if (options.has('--database')) {
    const db = new DatabaseSync(source, { readOnly: true });
    try { dataset = rankingEvaluationDataset(db, now); } finally { db.close(); }
  } else {
    dataset = JSON.parse(await readFile(source, 'utf8'));
    if (!Array.isArray(dataset.snapshots) || !Array.isArray(dataset.outcomes)) throw Error('Expected snapshots and outcomes arrays');
  }
  const report = evaluateRanking(dataset.snapshots, dataset.outcomes, now);
  // Exclusive creation prevents accidental replacement of an approval artifact or earlier report.
  await writeFile(options.get('--output')!, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ output: options.get('--output'), status: report.status, evaluated: report.evaluated,
    holdoutTitles: report.holdoutTitles, passed: report.passed, reasons: report.reasons }));
}

if (process.argv[1] && /(?:evaluate-ranking\.(?:ts|js)|ranking-evaluate\.js)$/.test(process.argv[1])) {
  await main(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : 'Evaluation failed'); process.exitCode = 1; });
}
