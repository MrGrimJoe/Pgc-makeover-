/**
 * DRY RUN ONLY: lists files in Backblaze B2 that no row in the live database points to. Deletes nothing.
 * Needs B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_ID in the environment and a signed-in wrangler.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface StoredFile { fileName: string; fileId: string; contentLength: number; uploadTimestamp: number }

/** App files only (media_, thumb_), unknown to the database, and over an hour old (an upload stores the file before its row). */
export function findOrphans(files: StoredFile[], known: Set<string>, now: number): StoredFile[] {
  return files.filter((f) => /^(media|thumb)_/.test(f.fileName) && !known.has(f.fileName) && now - f.uploadTimestamp > 3_600_000);
}

async function json(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function listB2(): Promise<StoredFile[]> {
  const { B2_KEY_ID: id, B2_APPLICATION_KEY: key, B2_BUCKET_ID: bucketId } = process.env;
  if (!id || !key || !bucketId) throw new Error('Set B2_KEY_ID, B2_APPLICATION_KEY and B2_BUCKET_ID first.');
  const auth = await json('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', {
    headers: { Authorization: `Basic ${Buffer.from(`${id}:${key}`).toString('base64')}` },
  });
  const files: StoredFile[] = [];
  let startFileName: string | null = null;
  do {
    const page: any = await json(`${auth.apiInfo.storageApi.apiUrl}/b2api/v3/b2_list_file_names`, {
      method: 'POST',
      headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucketId, maxFileCount: 1000, ...(startFileName ? { startFileName } : {}) }),
    });
    files.push(...page.files);
    startFileName = page.nextFileName;
  } while (startFileName);
  return files;
}

function knownKeys(): Set<string> {
  const dbName = /database_name\s*=\s*"([^"]+)"/.exec(readFileSync('wrangler.toml', 'utf8'))?.[1];
  if (!dbName) throw new Error('Could not read database_name from wrangler.toml');
  const wrangler = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
  const sql = 'SELECT object_key AS k FROM media UNION SELECT thumb_object_key FROM media WHERE thumb_object_key IS NOT NULL';
  const run = spawnSync(process.execPath, [wrangler, 'd1', 'execute', dbName, '--remote', '--json', '--command', sql], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`wrangler failed: ${run.stderr || run.stdout}`);
  return new Set<string>(JSON.parse(run.stdout)[0].results.map((r: { k: string }) => r.k));
}

async function main() {
  const files = await listB2(); // storage first, database second: a row added in between still counts
  const known = knownKeys();
  // An empty database next to a non-empty bucket almost certainly means the wrong database
  if (known.size === 0 && files.length > 0) throw new Error('The database returned no media keys. Stopping.');
  const orphans = findOrphans(files, known, Date.now());
  mkdirSync('backups', { recursive: true });
  writeFileSync('backups/orphans.json', JSON.stringify(orphans, null, 2));
  const mb = orphans.reduce((n, f) => n + f.contentLength, 0) / 1e6;
  console.log(`${files.length} files in B2, ${known.size} keys in the database, ${orphans.length} orphans (${mb.toFixed(1)} MB). Nothing was deleted. List: backups/orphans.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
