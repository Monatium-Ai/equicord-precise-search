/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { cmpId, SMsg } from "./store";

export interface Filters {
    query: string;
    ignoreSpaces: boolean;
    regex: boolean;
    author: string;
    from: string; // yyyy-mm-dd
    to: string;
    hasFile: boolean;
    fields: { content: boolean; embeds: boolean; files: boolean; };
}

export type Field = "c" | "e" | "f";
export interface Hit { m: SMsg; field: Field; ch: string; }

export interface Matcher {
    test(s: string): boolean;
    exec(s: string, max?: number): [number, number][];
}

const WS = /\s+/g;
const normQ = (s: string, ignoreSpaces: boolean) => {
    let r = (s ?? "").normalize("NFC").toLowerCase();
    if (ignoreSpaces) r = r.replace(WS, "");
    return r;
};

const CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Turns each initial consonant into its syllable range, so "ㅁㅋ" and "마ㅋ" both match "마크". */
function choSource(q: string): string | null {
    if (!/[ㄱ-ㅎ]/.test(q)) return null;
    let src = "";
    for (const ch of q) {
        const i = CHO.indexOf(ch);
        if (i < 0) { src += reEsc(ch); continue; }
        const a = 0xAC00 + i * 588;
        src += `[${ch}\\u${a.toString(16)}-\\u${(a + 587).toString(16)}]`;
    }
    return src;
}

function buildMatcher(q: string, regex: boolean): Matcher | null {
    let src: string | null;
    if (regex) {
        try { new RegExp(q); } catch { return null; }
        src = q;
    } else src = choSource(q);
    if (src == null) return {
        test: s => s.includes(q),
        exec: (s, max = 20) => {
            const o: [number, number][] = [];
            for (let i = s.indexOf(q); i >= 0 && o.length < max; i = s.indexOf(q, i + q.length)) o.push([i, i + q.length]);
            return o;
        }
    };
    const re = new RegExp(src, regex ? "gi" : "g");
    return {
        test: s => { re.lastIndex = 0; return re.test(s); },
        exec: (s, max = 20) => {
            const o: [number, number][] = [];
            re.lastIndex = 0;
            for (let m: RegExpExecArray | null; o.length < max && (m = re.exec(s));) {
                if (!m[0]) { re.lastIndex++; continue; }
                o.push([m.index, m.index + m[0].length]);
            }
            return o;
        }
    };
}

/** null when there is no query, or the regex is invalid. */
export function queryMatcher(query: string, ignoreSpaces: boolean, regex: boolean) {
    const q = regex ? query.normalize("NFC") : normQ(query, ignoreSpaces);
    return q.trim() ? buildMatcher(q, regex) : null;
}

const lo = (s: string) => { const l = s.toLowerCase(); return l === s ? s : l; };
type LK = Field | "cs" | "es" | "fs";
const lowerCache = new WeakMap<SMsg, Partial<Record<LK, string>>>();
function hay(m: SMsg, k: Field, ns: boolean): string {
    if (!m[k]) return "";
    let l = lowerCache.get(m);
    if (!l) lowerCache.set(m, l = {});
    const base = (l[k] ??= lo(m[k]));
    if (!ns) return base;
    const sk = `${k}s` as const;
    let s = l[sk];
    if (s === undefined) {
        s = base.replace(WS, "");
        l[sk] = s = s === base ? base : s;
    }
    return s;
}

function dayStart(s: string) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : NaN;
}

export function hasAnyFilter(f: Filters) {
    return !!(f.query.trim() || f.author.trim() || f.from || f.to || f.hasFile);
}

const byNewest = (x: Hit, y: Hit) => (y.m.t - x.m.t) || cmpId(y.m.id, x.m.id);

/** Merges two newest-first hit lists. */
export function mergeHits(a: Hit[], b: Hit[]) {
    if (!b.length) return a;
    const out: Hit[] = new Array(a.length + b.length);
    let i = 0, j = 0, k = 0;
    while (i < a.length && j < b.length) out[k++] = byNewest(a[i], b[j]) <= 0 ? a[i++] : b[j++];
    while (i < a.length) out[k++] = a[i++];
    while (j < b.length) out[k++] = b[j++];
    return out;
}

/** Searches msgs[start..] of channel `ch` and returns hits newest first. */
export function runSearch(ch: string, msgs: SMsg[], f: Filters, start = 0): Hit[] {
    if (!hasAnyFilter(f)) return [];
    const mt = queryMatcher(f.query, f.ignoreSpaces, f.regex);
    if (f.query.trim() && !mt) return [];
    const ns = f.ignoreSpaces && !f.regex;
    const author = f.author.trim().toLowerCase();
    const authorIsId = /^\d{15,21}$/.test(author);
    const memo = new Map<string, boolean>();
    const nameOk = (s: string) => {
        let v = memo.get(s);
        if (v === undefined) memo.set(s, v = s.toLowerCase().includes(author));
        return v;
    };
    const from = f.from ? dayStart(f.from) : NaN;
    const to = f.to ? dayStart(f.to) + 86400000 : NaN;
    const order: Field[] = [];
    if (f.fields.content) order.push("c");
    if (f.fields.embeds) order.push("e");
    if (f.fields.files) order.push("f");
    const hits: Hit[] = [];
    for (let i = start; i < msgs.length; i++) {
        const m = msgs[i];
        if (f.hasFile && !m.h) continue;
        if (m.t < from || m.t >= to) continue;
        if (author && !(authorIsId ? m.a === author : nameOk(m.n) || nameOk(m.u))) continue;
        if (!mt) { hits.push({ m, field: "c", ch }); continue; }
        for (const k of order) {
            if (mt.test(hay(m, k, ns))) { hits.push({ m, field: k, ch }); break; }
        }
    }
    return hits.sort(byNewest);
}

/** Returns [start, end) ranges in the original text matching the query. */
export function matchRanges(text: string, mt: Matcher, ignoreSpaces: boolean, max = 20): [number, number][] {
    const lower = text.toLowerCase();
    if (lower.length !== text.length) return []; // rare: case mapping changed length
    if (!ignoreSpaces) return mt.exec(lower, max);
    // build stripped string with index map
    const map: number[] = [];
    const chars: string[] = [];
    for (let i = 0; i < lower.length; i++) {
        if (/\s/.test(lower[i])) continue;
        chars.push(lower[i]);
        map.push(i);
    }
    return mt.exec(chars.join(""), max).map(([a, b]): [number, number] => [map[a], map[b - 1] + 1]);
}
