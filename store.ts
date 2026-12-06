/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { clear, createStore, delMany, get, getMany, keys, set, setMany, update, UseStore } from "@api/DataStore";
import { RestAPI } from "@webpack/common";

/** Slim cached message. Short keys keep IndexedDB small. */
export interface SMsg {
    id: string;
    /** author id */
    a: string;
    /** author display name (global name or username) */
    n: string;
    /** author username */
    u: string;
    /** timestamp (ms) */
    t: number;
    /** content (NFC) */
    c: string;
    /** embed title/description/fields text (NFC) */
    e: string;
    /** attachment filenames joined by \n (NFC) */
    f: string;
    /** has attachment */
    h: boolean;
}

interface Meta {
    chunks: number;
    count: number;
    newestId: string | null;
    oldestId: string | null;
    complete: boolean;
}

interface Patch { d: string[]; u: Record<string, Partial<SMsg>>; }

const CHUNK = 2000;
let db: UseStore | null = null;
const idb = () => (db ??= createStore("PreciseSearchData", "Messages"));

export type JobState = "idle" | "loading" | "fetching" | "waiting" | "done" | "cancelled" | "error";

export interface ChannelCache {
    channelId: string;
    msgs: SMsg[]; // unordered; sorted lazily for display
    ids: Set<string>;
    meta: Meta;
    version: number;
    mut: number;
    state: JobState;
    fetchedThisRun: number;
    error?: string;
    waitUntil?: number;
    lastRunEnd?: number;
    loadFailed?: boolean;
}

interface Job { channelId: string; cancel: boolean; delay: number; }

const caches = new Map<string, ChannelCache>();
const loading = new Map<string, Promise<ChannelCache>>();
export interface KnownInfo { newestId: string | null; count: number; complete: boolean; }
const known = new Map<string, KnownInfo>();
const listeners = new Set<() => void>();
let running: Job | null = null;
let pendingTail: SMsg[] = []; // messages not yet flushed to a chunk (of running channel)
let tailChunkIdx = -1;
let tailCache: SMsg[] = [];

export function subscribe(fn: () => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}
let notifyQueued = false;
function notify() {
    if (notifyQueued) return;
    notifyQueued = true;
    requestAnimationFrame(() => {
        notifyQueued = false;
        listeners.forEach(l => { try { l(); } catch { } });
    });
}

export const runningChannel = () => running?.channelId ?? null;
export const getCache = (id: string) => caches.get(id);
export const knownInfo = (id: string) => known.get(id);

const nfc = (s: string) => (s && s.normalize ? s.normalize("NFC") : s ?? "");

function slim(m: any): SMsg {
    const emb: string[] = [];
    for (const e of m.embeds ?? []) {
        if (e.title) emb.push(e.title);
        if (e.description) emb.push(e.description);
        if (e.author?.name) emb.push(e.author.name);
        if (e.footer?.text) emb.push(e.footer.text);
        for (const f of e.fields ?? []) emb.push(`${f.name ?? ""} ${f.value ?? ""}`);
    }
    const walk = (cs: any[] | undefined) => {
        for (const x of cs ?? []) {
            if (x?.type === 10 && x.content) emb.push(x.content);
            walk(x?.components);
            if (x?.accessory) walk([x.accessory]);
        }
    };
    walk(m.components);
    if (m.poll) emb.push(m.poll.question?.text ?? "", ...(m.poll.answers ?? []).map((a: any) => a.poll_media?.text ?? ""));
    const files = (m.attachments ?? []).map((a: any) => a.filename ?? "").filter(Boolean);
    let content: string = m.content ?? "";
    // forwarded messages: include the snapshot content
    for (const s of m.message_snapshots ?? []) {
        const sm = s?.message;
        if (sm?.content) content += (content ? "\n" : "") + sm.content;
        for (const a of sm?.attachments ?? []) if (a.filename) files.push(a.filename);
    }
    const sticker = (m.sticker_items ?? []).map((s: any) => s.name).filter(Boolean);
    if (sticker.length) emb.push(sticker.join(" "));
    return {
        id: m.id,
        a: m.author?.id ?? "",
        n: m.author?.global_name || m.author?.username || "",
        u: m.author?.username ?? "",
        t: Date.parse(m.timestamp) || 0,
        c: nfc(content),
        e: nfc(emb.filter(Boolean).join("\n")),
        f: nfc(files.join("\n")),
        h: files.length > 0
    };
}

const cmpId = (x: string, y: string) => x.length !== y.length ? x.length - y.length : x < y ? -1 : x > y ? 1 : 0;

export async function initKnown() {
    const ks = (await keys<string>(idb())).filter(k => k.endsWith(":meta"));
    const metas = await getMany<Meta | undefined>(ks, idb());
    ks.forEach((k, i) => known.set(k.slice(0, -5), { newestId: metas[i]?.newestId ?? null, count: metas[i]?.count ?? 0, complete: !!metas[i]?.complete }));
}

function applyPatch(c: ChannelCache, p: Patch) {
    if (p.d.length) {
        const d = new Set(p.d);
        c.msgs = c.msgs.filter(m => !d.has(m.id));
        d.forEach(id => c.ids.delete(id));
    }
    if (Object.keys(p.u).length) c.msgs = c.msgs.map(m => p.u[m.id] ? { ...m, ...p.u[m.id] } : m);
    c.mut++;
}

export function loadCache(channelId: string): Promise<ChannelCache> {
    const c = caches.get(channelId);
    if (c && c.state !== "loading") return Promise.resolve(c);
    let p = loading.get(channelId);
    if (!p) {
        p = loadCacheImpl(channelId).finally(() => loading.delete(channelId));
        loading.set(channelId, p);
    }
    return p;
}

async function loadCacheImpl(channelId: string): Promise<ChannelCache> {
    const c: ChannelCache = {
        channelId, msgs: [], ids: new Set(), version: 0, mut: 0, state: "loading", fetchedThisRun: 0,
        meta: { chunks: 0, count: 0, newestId: null, oldestId: null, complete: false }
    };
    caches.set(channelId, c);
    notify();
    try {
        const meta = await get<Meta>(`${channelId}:meta`, idb());
        if (meta) {
            c.meta = meta;
            const ks = Array.from({ length: meta.chunks }, (_, i) => `${channelId}:c:${i}`);
            const chunks = ks.length ? await getMany<SMsg[]>(ks, idb()) : [];
            const pool = new Map<string, string>();
            const intern = (s: string) => { const v = pool.get(s); if (v !== undefined) return v; pool.set(s, s); return s; };
            for (const ch of chunks) for (const m of ch ?? []) {
                if (c.ids.has(m.id)) continue;
                m.a = intern(m.a); m.n = intern(m.n); m.u = intern(m.u);
                c.ids.add(m.id);
                c.msgs.push(m);
            }
            const pk = `${channelId}:patch`;
            const patch = await get<Patch>(pk, idb());
            if (patch) applyPatch(c, patch);
            const patchSize = patch ? patch.d.length + Object.keys(patch.u).length : 0;
            // compact many small chunks, and fold a large edit/delete log back into the chunks
            if (meta.chunks > Math.ceil(c.msgs.length / CHUNK) + 8 || patchSize > 500) {
                const writes: [string, SMsg[]][] = [];
                for (let i = 0; i * CHUNK < c.msgs.length; i++) writes.push([`${channelId}:c:${i}`, c.msgs.slice(i * CHUNK, (i + 1) * CHUNK)]);
                const oldN = c.meta.chunks;
                await setMany(writes, idb());
                c.meta.chunks = writes.length;
                await saveMeta(c);
                if (oldN > writes.length) await delMany(Array.from({ length: oldN - writes.length }, (_, i) => `${channelId}:c:${writes.length + i}`), idb());
                if (patch) {
                    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
                    await update<Patch | undefined>(pk, cur => cur && {
                        d: cur.d.slice(patch.d.length),
                        u: Object.fromEntries(Object.entries(cur.u).filter(([id, v]) => !same(v, patch.u[id])))
                    }, idb());
                }
            }
        }
        c.state = "idle";
    } catch {
        c.state = "error";
        c.loadFailed = true;
        c.error = "캐시를 불러오지 못했습니다.";
    }
    c.version++;
    notify();
    return c;
}

async function saveMeta(c: ChannelCache) {
    c.meta.count = c.msgs.length;
    await set(`${c.channelId}:meta`, c.meta, idb());
    known.set(c.channelId, { newestId: c.meta.newestId, count: c.meta.count, complete: c.meta.complete });
}

/** Writes pending messages into the current tail chunk (rewrites only that chunk). */
async function flush(c: ChannelCache) {
    const n = pendingTail.length;
    if (!n) return saveMeta(c);
    let idx = tailChunkIdx, tail = tailCache, { chunks } = c.meta;
    let buf = pendingTail.slice(0, n);
    const writes: [string, SMsg[]][] = [];
    while (buf.length) {
        if (idx < 0) { idx = chunks++; tail = []; }
        const room = CHUNK - tail.length;
        tail = tail.concat(buf.slice(0, room));
        buf = buf.slice(room);
        writes.push([`${c.channelId}:c:${idx}`, tail]);
        if (tail.length >= CHUNK) idx = -1;
    }
    await setMany(writes, idb());
    pendingTail = pendingTail.slice(n);
    tailChunkIdx = idx; tailCache = tail; c.meta.chunks = chunks;
    await saveMeta(c);
}

function addBatch(c: ChannelCache, raw: any[]) {
    let added = 0;
    for (const r of raw) {
        if (!r?.id || c.ids.has(r.id)) continue;
        const m = slim(r);
        c.ids.add(m.id);
        c.msgs.push(m);
        pendingTail.push(m);
        added++;
        if (!c.meta.newestId || cmpId(m.id, c.meta.newestId) > 0) c.meta.newestId = m.id;
        if (!c.meta.oldestId || cmpId(m.id, c.meta.oldestId) < 0) c.meta.oldestId = m.id;
    }
    c.fetchedThisRun += added;
    if (added) c.version++;
    return added;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const jitter = (ms: number) => ms + Math.floor(Math.random() * ms * 0.6);

async function sleepCancellable(ms: number, job: Job) {
    const end = Date.now() + ms;
    while (!job.cancel && Date.now() < end) await sleep(Math.min(200, end - Date.now()));
}

async function pause(c: ChannelCache, job: Job, ms: number) {
    c.state = "waiting"; c.waitUntil = Date.now() + ms; notify();
    await sleepCancellable(ms, job);
    c.state = "fetching"; c.waitUntil = undefined; notify();
}

async function fetchPage(c: ChannelCache, job: Job, query: Record<string, any>): Promise<any[] | null> {
    for (let attempt = 0; attempt < 6 && !job.cancel; attempt++) {
        try {
            const res = await RestAPI.get({ url: `/channels/${c.channelId}/messages`, query, retries: 0 } as any);
            return Array.isArray(res?.body) ? res.body : [];
        } catch (e: any) {
            const status = e?.status ?? e?.statusCode;
            if (status === 401 || e?.body?.code === 40002) {
                c.error = "디스코드가 인증을 요구해서 수집을 멈췄습니다.";
                return null;
            }
            if (status === 403 || status === 404) {
                c.error = "이 채널의 메시지 기록을 읽을 권한이 없습니다.";
                return null;
            }
            let wait = 3000 * (attempt + 1);
            if (status === 429) {
                const ra = Number(e?.body?.retry_after ?? e?.headers?.["retry-after"] ?? 5);
                wait = Math.ceil((isFinite(ra) ? ra : 5) * 1000) + 500;
                if (e?.body?.global) wait = Math.max(wait, 60_000);
                job.delay = Math.min(job.delay * 2, 10_000);
            }
            await pause(c, job, wait);
        }
    }
    if (!job.cancel) c.error = "요청이 계속 실패해서 중단했습니다. 잠시 후 다시 시도하세요.";
    return null;
}

/** Fetch newer messages since the cache, then continue backfilling older history. */
export async function startFetch(channelId: string, delayMs: number, maxPerRun: number, fromQueue = false) {
    if (running || (queue && !fromQueue)) return;
    const c = await loadCache(channelId);
    if (running || c.loadFailed) return;
    const job: Job = { channelId, cancel: false, delay: Math.max(500, delayMs) };
    running = job;
    pendingTail = []; tailChunkIdx = -1; tailCache = [];
    c.state = "fetching"; c.error = undefined; c.fetchedThisRun = 0;
    notify();
    let pagesSinceFlush = 0, pages = 0;
    const step = async () => {
        notify();
        if (++pagesSinceFlush >= 10) { pagesSinceFlush = 0; await flush(c); }
        if (++pages % 50 === 0) await pause(c, job, 20_000 + Math.random() * 20_000);
        else await sleepCancellable(jitter(job.delay), job);
    };
    const limitHit = () => maxPerRun > 0 && c.fetchedThisRun >= maxPerRun;
    try {
        // continue the last chunk instead of starting a new one every run
        if (c.meta.chunks > 0) {
            const last = await get<SMsg[]>(`${channelId}:c:${c.meta.chunks - 1}`, idb());
            if (last && last.length < CHUNK) { tailChunkIdx = c.meta.chunks - 1; tailCache = last; }
        }
        // 1) newer messages than what's cached
        if (c.meta.newestId) {
            let after = c.meta.newestId;
            while (!job.cancel && !limitHit()) {
                const page = await fetchPage(c, job, { limit: 100, after });
                if (!page) break;
                addBatch(c, page);
                if (page.length < 100) break;
                after = page.reduce((mx: string, m: any) => cmpId(m.id, mx) > 0 ? m.id : mx, after);
                await step();
            }
            if (!job.cancel && !c.error && !limitHit()) await sleepCancellable(jitter(job.delay), job);
        }
        // 2) older history
        while (!job.cancel && !c.error && !c.meta.complete && !limitHit()) {
            const q: any = { limit: 100 };
            if (c.meta.oldestId) q.before = c.meta.oldestId;
            const page = await fetchPage(c, job, q);
            if (!page) break;
            addBatch(c, page);
            if (page.length < 100) { c.meta.complete = true; break; }
            await step();
        }
        c.state = job.cancel ? "cancelled" : c.error ? "error" : "done";
    } catch {
        c.state = "error";
        c.error = c.error ?? "알 수 없는 오류로 중단했습니다.";
    } finally {
        try { await flush(c); } catch {
            caches.delete(channelId);
            c.state = "error";
            c.error = "저장에 실패해서 캐시를 다시 불러옵니다.";
        }
        pendingTail = []; tailChunkIdx = -1; tailCache = [];
        c.lastRunEnd = Date.now();
        running = null;
        c.version++;
        notify();
    }
}

export function cancelFetch() {
    if (running) running.cancel = true;
    if (queue) queue.cancel = true;
}

let queue: { cancel: boolean; done: number; total: number; } | null = null;
export const queueProgress = () => queue && { done: queue.done, total: queue.total };
export const isBusy = () => !!running || !!queue;

/** Fetches several channels one after another (used for whole-server search). */
export async function startQueue(ids: string[], delayMs: number, maxPerRun: number) {
    if (running || queue) return;
    const q = queue = { cancel: false, done: 0, total: ids.length };
    notify();
    try {
        for (const id of ids) {
            if (q.cancel) break;
            await startFetch(id, delayMs, maxPerRun, true);
            q.done++;
            notify();
            if (!q.cancel && q.done < q.total) await sleep(jitter(3000));
        }
    } finally {
        queue = null;
        notify();
    }
}

const patchQ = new Map<string, Patch>();
let patchTimer: ReturnType<typeof setTimeout> | null = null;

function queuePatch(ch: string, fn: (p: Patch) => void) {
    let p = patchQ.get(ch);
    if (!p) patchQ.set(ch, p = { d: [], u: {} });
    fn(p);
    patchTimer ??= setTimeout(() => void flushPatches(), 3000);
}

async function flushPatches() {
    patchTimer = null;
    const q = [...patchQ];
    patchQ.clear();
    for (const [ch, p] of q) {
        await update<Patch>(`${ch}:patch`, old => {
            const r = old ?? { d: [], u: {} };
            for (const id of p.d) { r.d.push(id); delete r.u[id]; }
            for (const id in p.u) r.u[id] = { ...r.u[id], ...p.u[id] };
            return r;
        }, idb()).catch(() => { });
    }
}

export async function clearAll() {
    cancelFetch();
    while (running || queue) await sleep(100);
    await Promise.allSettled(loading.values());
    if (patchTimer) clearTimeout(patchTimer);
    patchTimer = null;
    patchQ.clear();
    await clear(idb());
    caches.clear();
    known.clear();
    notify();
}

/** Drop in-memory caches (not IndexedDB) of channels other than the given ones to free memory. */
export function trimMemory(keep: string[] = []) {
    for (const id of caches.keys())
        if (!keep.includes(id) && running?.channelId !== id && !loading.has(id)) caches.delete(id);
}

let trimTimer: ReturnType<typeof setTimeout> | undefined;
export function scheduleTrim(keep: string[]) {
    clearTimeout(trimTimer);
    trimMemory(keep);
    trimTimer = setTimeout(() => trimMemory(), 180_000);
}
export const cancelTrim = () => clearTimeout(trimTimer);

/** Only messages inside the cached range matter; newer ones get fetched fresh anyway. */
function inRange(ch: string, id: string) {
    const newest = caches.get(ch)?.meta.newestId ?? known.get(ch)?.newestId;
    return !!newest && cmpId(id, newest) <= 0;
}

/** Live edits: applied in memory and recorded in a patch log so they survive reloads. */
export function onMessageUpdate(m: any) {
    const ch = m?.channel_id;
    if (!ch || !m.id || !inRange(ch, m.id)) return;
    const s = slim({ ...m, author: m.author ?? {}, timestamp: m.timestamp ?? 0 });
    const part: Partial<SMsg> = {};
    if (m.content != null) part.c = s.c;
    if (m.embeds) part.e = s.e;
    if (m.attachments) { part.f = s.f; part.h = s.h; }
    if (!Object.keys(part).length) return;
    queuePatch(ch, p => { p.u[m.id] = { ...p.u[m.id], ...part }; });
    const c = caches.get(ch);
    if (!c?.ids.has(m.id)) return;
    const i = c.msgs.findIndex(x => x.id === m.id);
    if (i < 0) return;
    c.msgs[i] = { ...c.msgs[i], ...part };
    c.mut++;
    c.version++;
    notify();
}

export function onMessageDelete(channelId: string, ids: string[]) {
    const del = ids.filter(id => inRange(channelId, id));
    if (!del.length) return;
    queuePatch(channelId, p => { for (const id of del) { p.d.push(id); delete p.u[id]; } });
    const c = caches.get(channelId);
    if (!c) return;
    const s = new Set(del.filter(id => c.ids.has(id)));
    if (!s.size) return;
    c.msgs = c.msgs.filter(m => !s.has(m.id));
    s.forEach(id => c.ids.delete(id));
    c.mut++;
    c.version++;
    notify();
}

export { cmpId };
