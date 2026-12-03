import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeEnv, seedUser } from './_helpers.ts';
import worker from '../worker/index.ts';
import { createMemoryR2Bucket } from '../worker/db/r2-shim.ts';
import { deleteStoredObjects, drainPendingStorageDeletes, ensureMediaBucket } from '../worker/media.ts';
import type { FileIdBucket, B2DeleteRef } from '../worker/db/b2-bucket.ts';
import type { Env } from '../worker/types.ts';

// ---- the B2 adapter, with fetch replaced so every outbound call can be counted ----

type Handler = (url: string, body: any) => { status: number; json?: unknown; text?: string };

function installFetch(handler: Handler) {
  const calls: Array<{ url: string; body: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, body });
      if (url.endsWith('/b2_authorize_account')) {
        return new Response(JSON.stringify({ authorizationToken: 'tok', apiInfo: { storageApi: { apiUrl: 'https://api.b2.test', downloadUrl: 'https://dl.b2.test' } } }), { status: 200 });
      }
      const r = handler(url, body);
      return new Response(r.json !== undefined ? JSON.stringify(r.json) : r.text ?? '', { status: r.status });
    })
  );
  return calls;
}

async function freshB2() {
  vi.resetModules(); // the adapter caches its sign-in at module level
  const mod = await import('../worker/db/b2-bucket.ts');
  return mod.createB2Bucket({ keyId: 'k', applicationKey: 'a', bucketId: 'bkt', bucketName: 'name' }) as unknown as FileIdBucket;
}

const deleteCalls = (calls: Array<{ url: string; body: any }>) => calls.filter((c) => c.url.endsWith('/b2_delete_file_version'));
const listCalls = (calls: Array<{ url: string; body: any }>) => calls.filter((c) => c.url.endsWith('/b2_list_file_names'));

describe('B2 adapter: deleting files', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a file with a stored id is deleted with ONE call (no lookup)', async () => {
    const calls = installFetch(() => ({ status: 200, json: {} }));
    const b2 = await freshB2();
    const res = await b2.deleteFileVersions([{ key: 'media_a', fileId: 'f1' }, { key: 'thumb_a', fileId: 'f2' }]);
    expect(res).toEqual({ deleted: expect.arrayContaining(['media_a', 'thumb_a']), failed: [] });
    expect(listCalls(calls)).toHaveLength(0);
    expect(deleteCalls(calls)).toHaveLength(2);
    expect(calls.filter((c) => !c.url.endsWith('/b2_authorize_account'))).toHaveLength(2); // 2 files, 2 calls
    expect(deleteCalls(calls)[0]!.body).toEqual({ fileName: expect.any(String), fileId: expect.any(String) });
  });

  it('an older file without an id still works (lookup by the plain key, then delete)', async () => {
    const calls = installFetch((url) =>
      url.endsWith('/b2_list_file_names') ? { status: 200, json: { files: [{ fileName: 'media_old', fileId: 'fid_old' }] } } : { status: 200, json: {} }
    );
    const b2 = await freshB2();
    const res = await b2.deleteFileVersions([{ key: 'media_old', fileId: null }]);
    expect(res.deleted).toEqual(['media_old']);
    expect(listCalls(calls)[0]!.body.startFileName).toBe('media_old'); // not percent-encoded
    expect(deleteCalls(calls)[0]!.body).toEqual({ fileName: 'media_old', fileId: 'fid_old' });
  });

  it('a file that is already gone counts as deleted', async () => {
    installFetch(() => ({ status: 400, json: { code: 'file_not_present', message: 'File not present' } }));
    const b2 = await freshB2();
    expect((await b2.deleteFileVersions([{ key: 'media_x', fileId: 'f' }])).deleted).toEqual(['media_x']);
  });

  it('one refused file is reported as failed and the others are still deleted', async () => {
    installFetch((_u, body) => (body.fileId === 'bad' ? { status: 500, text: 'boom' } : { status: 200, json: {} }));
    const b2 = await freshB2();
    const res = await b2.deleteFileVersions([{ key: 'k1', fileId: 'ok' }, { key: 'k2', fileId: 'bad' }, { key: 'k3', fileId: 'ok' }]);
    expect(res.failed).toEqual(['k2']);
    expect(res.deleted.sort()).toEqual(['k1', 'k3']);
  });

  it('delete(key) now tells the caller when B2 refuses (it used to ignore the answer)', async () => {
    installFetch((url) =>
      url.endsWith('/b2_list_file_names') ? { status: 200, json: { files: [{ fileName: 'media_z', fileId: 'fz' }] } } : { status: 503, text: 'busy' }
    );
    const b2 = await freshB2();
    await expect(b2.delete('media_z')).rejects.toThrow(/B2 delete failed \(503\)/);
  });
});

// ---- the account purge and the queue ----

/** A bucket that behaves like the B2 adapter and counts the outbound calls it would make. */
function fakeB2() {
  const inner = createMemoryR2Bucket();
  const state = { calls: 0, failKeys: new Set<string>(), seen: [] as B2DeleteRef[] };
  const bucket = Object.assign(inner, {
    async deleteFileVersions(refs: B2DeleteRef[]) {
      const out = { deleted: [] as string[], failed: [] as string[] };
      for (const r of refs) {
        state.calls += r.fileId ? 1 : 2;
        state.seen.push(r);
        if (state.failKeys.has(r.key)) out.failed.push(r.key);
        else {
          await inner.delete(r.key);
          out.deleted.push(r.key);
        }
      }
      return out;
    },
  }) as unknown as FileIdBucket;
  return { bucket, state };
}

async function seedMedia(env: Env, owner: string, n: number, withThumb: boolean) {
  const now = new Date().toISOString();
  for (let i = 0; i < n; i++) {
    const key = `media_${owner}_${i}`;
    const thumb = withThumb ? `thumb_${owner}_${i}` : null;
    await env.MEDIA_BUCKET!.put(key, new Uint8Array([1]));
    if (thumb) await env.MEDIA_BUCKET!.put(thumb, new Uint8Array([2]));
    await env.DB.prepare(
      'INSERT INTO media (id, owner_id, object_key, mime_type, size_bytes, created_at, expires_at, file_id, thumb_object_key, thumb_file_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(`med_${owner}_${i}`, owner, key, 'image/png', 1, now, now, `fid_${key}`, thumb, thumb ? `fid_${thumb}` : null)
      .run();
  }
}

const deleteMe = (env: Env, cookie: string) =>
  worker.fetch(new Request('http://localhost:3000/api/me', { method: 'DELETE', headers: { Cookie: cookie } }), env);

describe('Account purge removes every file, and forgets none', () => {
  let env: Env;
  let cookie: string;
  let b2: ReturnType<typeof fakeB2>;

  beforeEach(async () => {
    b2 = fakeB2();
    env = await makeEnv({ MEDIA_BUCKET: b2.bucket });
    cookie = await seedUser(env, 'usr_alice', 'alice');
  });

  it('thumbnails are deleted too (they used to be left behind)', async () => {
    await seedMedia(env, 'usr_alice', 3, true);
    const res = await deleteMe(env, cookie);
    expect(res.status).toBe(200);
    for (let i = 0; i < 3; i++) {
      expect(await env.MEDIA_BUCKET!.get(`media_usr_alice_${i}`)).toBeNull();
      expect(await env.MEDIA_BUCKET!.get(`thumb_usr_alice_${i}`)).toBeNull();
    }
    expect(b2.state.calls).toBe(6); // 6 files, one call each (it was 12)
  });

  it('a person with more files than one run can delete: the rest is queued, then the hourly job finishes it', async () => {
    await seedMedia(env, 'usr_alice', 30, true); // 60 files, more than the 35-call budget
    const res = await deleteMe(env, cookie);
    expect(res.status).toBe(200);
    expect(b2.state.calls).toBeLessThanOrEqual(35);

    const queued = (await env.DB.prepare('SELECT COUNT(*) AS n FROM pending_storage_deletes').first<{ n: number }>())!.n;
    expect(queued).toBeGreaterThan(0);
    expect(queued + b2.state.calls).toBe(60); // nothing lost between "deleted now" and "queued"
    expect(((await env.DB.prepare('SELECT COUNT(*) AS n FROM media WHERE owner_id = ?').bind('usr_alice').first<{ n: number }>())!.n)).toBe(0);

    for (let run = 0; run < 5; run++) await drainPendingStorageDeletes(env);
    expect(((await env.DB.prepare('SELECT COUNT(*) AS n FROM pending_storage_deletes').first<{ n: number }>())!.n)).toBe(0);
    expect(await env.MEDIA_BUCKET!.get('media_usr_alice_29')).toBeNull();
    expect(await env.MEDIA_BUCKET!.get('thumb_usr_alice_29')).toBeNull();
  });

  it('a file B2 refuses is queued and retried, not forgotten', async () => {
    await seedMedia(env, 'usr_alice', 2, false);
    b2.state.failKeys.add('media_usr_alice_1');
    expect((await deleteMe(env, cookie)).status).toBe(200);
    const row = await env.DB.prepare('SELECT object_key, file_id FROM pending_storage_deletes').first<{ object_key: string; file_id: string }>();
    expect(row).toEqual({ object_key: 'media_usr_alice_1', file_id: 'fid_media_usr_alice_1' });

    b2.state.failKeys.clear();
    expect(await drainPendingStorageDeletes(env)).toBe(1);
    expect(await env.MEDIA_BUCKET!.get('media_usr_alice_1')).toBeNull();
  });
});

describe('deleteStoredObjects budget', () => {
  it('stops at the call budget and returns the rest as deferred', async () => {
    const b2 = fakeB2();
    const env = await makeEnv({ MEDIA_BUCKET: b2.bucket });
    const refs = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, fileId: `f${i}` }));
    const out = await deleteStoredObjects(env, refs, 4);
    expect(out.deleted).toHaveLength(4);
    expect(out.deferred).toHaveLength(6);
    expect(b2.state.calls).toBe(4);
  });
});

describe('the hourly job has a storage bucket', () => {
  it('ensureMediaBucket builds the B2 bucket from the secrets (cron has no fetch to do it)', async () => {
    const env = await makeEnv({ B2_KEY_ID: 'k', B2_APPLICATION_KEY: 'a', B2_BUCKET_ID: 'b', B2_BUCKET_NAME: 'n' });
    delete env.MEDIA_BUCKET;
    ensureMediaBucket(env);
    expect(env.MEDIA_BUCKET).toBeTruthy();
    expect(typeof (env.MEDIA_BUCKET as unknown as FileIdBucket).deleteFileVersions).toBe('function');
  });

  it('scheduled() builds it before the expiry job runs', async () => {
    const env = await makeEnv({ B2_KEY_ID: 'k', B2_APPLICATION_KEY: 'a', B2_BUCKET_ID: 'b' });
    delete env.MEDIA_BUCKET;
    await worker.scheduled({} as ScheduledController, env, {} as ExecutionContext);
    expect(env.MEDIA_BUCKET).toBeTruthy();
  });
});
