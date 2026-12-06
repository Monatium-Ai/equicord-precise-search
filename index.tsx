/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelToolbarButton } from "@api/HeaderBar";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import definePlugin, { OptionType } from "@utils/types";
import { Channel, RenderModalProps } from "@vencord/discord-types";
import { Alerts, ChannelStore, GuildChannelStore, GuildStore, Modal, NavigationRouter, openModal, PermissionsBits, PermissionStore, Popout, React, SelectedChannelStore, useEffect, useMemo, useRef, UserStore, useState, useStateFromStores } from "@webpack/common";

import { Field, Filters, hasAnyFilter, Hit, Matcher, matchRanges, mergeHits, queryMatcher, runSearch } from "./search";
import { cancelFetch, cancelTrim, clearAll, getCache, initKnown, isBusy, knownInfo, loadCache, onMessageDelete, onMessageUpdate, queueProgress, runningChannel, scheduleTrim, SMsg, startFetch, startQueue, subscribe, trimMemory } from "./store";
import managedStyle from "./style.css?managed";

const settings = definePluginSettings({
    autoFetch: {
        type: OptionType.BOOLEAN,
        description: "검색어나 필터를 입력하면 필요한 만큼 자동으로 새 메시지/이전 기록을 수집합니다. (창을 열기만 해서는 수집하지 않음)",
        default: true
    },
    delayMs: {
        type: OptionType.SLIDER,
        description: "요청 간격(ms). 실제 간격은 이 값보다 조금씩 랜덤하게 길어집니다. 낮을수록 빠르지만 디스코드에 요청을 더 자주 보냅니다. (최소 500)",
        markers: [500, 750, 1000, 1500, 2000, 3000],
        default: 1000,
        stickToMarkers: true
    },
    maxPerRun: {
        type: OptionType.NUMBER,
        description: "한 번 수집할 때 최대로 가져올 메시지 수 (0 = 끝까지). 큰 채널에서 조금씩 나눠 받고 싶을 때 사용.",
        default: 20000
    },
    ignoreSpacesDefault: {
        type: OptionType.BOOLEAN,
        description: "'띄어쓰기 무시'를 기본으로 켭니다.",
        default: false
    },
    clearAllCache: {
        type: OptionType.COMPONENT,
        description: "",
        component: () => (
            <button
                className="vc-psearch-btn vc-psearch-danger"
                onClick={() => Alerts.show({
                    title: "캐시 삭제",
                    body: "정밀 검색이 저장한 모든 채널 캐시를 삭제할까요?",
                    confirmText: "삭제",
                    cancelText: "취소",
                    onConfirm: () => void clearAll()
                })}
            >
                모든 채널 캐시 삭제
            </button>
        )
    }
});

/** Re-render on cache changes, but at most once per `ms` (keeps the client smooth while collecting). */
function useCacheTick(ms: number) {
    const [, force] = useState(0);
    useEffect(() => {
        let t: ReturnType<typeof setTimeout> | null = null;
        let last = 0;
        const fire = () => { t = null; last = Date.now(); force(n => n + 1); };
        const unsub = subscribe(() => {
            if (t) return;
            t = setTimeout(fire, Math.max(0, last + ms - Date.now()));
        });
        return () => { unsub(); if (t) clearTimeout(t); };
    }, [ms]);
}

function channelLabel(ch: Channel | undefined) {
    if (!ch) return "알 수 없는 채널";
    if (ch.name) return (ch.guild_id ? "#" : "") + ch.name;
    const rid = (ch as any).recipients?.[0];
    const u = rid ? UserStore.getUser(rid) : null;
    return u ? "@" + (u.globalName || u.username) : "DM";
}

function useDebounced<T>(v: T, ms: number) {
    const [d, setD] = useState(v);
    useEffect(() => {
        const t = setTimeout(() => setD(v), ms);
        return () => clearTimeout(t);
    }, [v, ms]);
    return d;
}

const timeFmt = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit" });
const snowTime = (id: string) => Number(BigInt(id) >> 22n) + 1420070400000;
const FIELD_LABEL = { c: "", e: "임베드", f: "파일" } as const;
const AUTO_COOLDOWN = 60_000;

/** Raw mention/emoji markup to readable text, for display only. */
const pretty = (s: string) => s
    .replace(/<@!?(\d+)>/g, (_, id: string) => {
        const u = UserStore.getUser(id);
        return "@" + (u ? u.globalName || u.username : "알 수 없음");
    })
    .replace(/<#(\d+)>/g, (_, id: string) => "#" + (ChannelStore.getChannel(id)?.name ?? "알 수 없음"))
    .replace(/<a?(:\w+:)\d+>/g, "$1");

function Snippet({ text, mt, ns, className = "vc-psearch-text" }: { text: string; mt: Matcher | null; ns: boolean; className?: string; }) {
    const ranges = mt ? matchRanges(text, mt, ns) : [];
    const MAXLEN = 260;
    let start = 0;
    if (ranges.length && text.length > MAXLEN) start = Math.max(0, ranges[0][0] - 60);
    const end = Math.min(text.length, start + MAXLEN);
    const parts: React.ReactNode[] = [];
    let cur = start;
    for (const [a, b] of ranges) {
        if (b <= cur) continue;
        if (a >= end) break;
        const aa = Math.max(a, cur);
        if (aa > cur) parts.push(text.slice(cur, aa));
        parts.push(<mark key={aa}>{text.slice(aa, Math.min(b, end))}</mark>);
        cur = Math.min(b, end);
    }
    if (cur < end) parts.push(text.slice(cur, end));
    return <div className={className}>{start > 0 && "…"}{parts}{end < text.length && "…"}</div>;
}

interface AuthorOpt { id: string; n: string; u: string; count: number; }

/** Keeps a popout glued to its target while the modal resizes (the results list animates its height). */
function FollowTarget({ target, update }: { target: React.RefObject<HTMLElement | null>; update(): void; }) {
    const updateRef = useRef(update);
    updateRef.current = update;
    useEffect(() => {
        let raf = 0, last = "";
        const tick = () => {
            const r = target.current?.getBoundingClientRect();
            const k = r ? `${r.left},${r.bottom}` : "";
            if (k !== last) { last = k; updateRef.current(); }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, []);
    return null;
}

interface SuggestProps<T> {
    value: string;
    placeholder: string;
    picked: boolean;
    options: T[];
    open: boolean;
    setOpen(v: boolean): void;
    keyOf(o: T): string;
    renderOption(o: T): React.ReactNode;
    onInput(v: string): void;
    onPick(o: T): void;
}

/** Text input with an IDE-like suggestion list (arrows to move, Tab/Enter to pick, Esc to close). */
function Suggest<T>({ value, placeholder, picked, options, open, setOpen, keyOf, renderOption, onInput, onPick }: SuggestProps<T>) {
    const ref = useRef<HTMLInputElement>(null);
    const [idx, setIdx] = useState(0);
    const shown = open && !picked && options.length > 0;
    const sel = Math.min(idx, options.length - 1);
    const pick = (o: T) => { setOpen(false); onPick(o); };
    return (
        <Popout
            position="bottom"
            align="left"
            spacing={6}
            shouldShow={shown}
            targetElementRef={ref}
            onRequestClose={() => setOpen(false)}
            renderPopout={({ updatePosition }) => (
                <div className="vc-psearch-ac" onMouseDown={e => e.preventDefault()}>
                    <FollowTarget target={ref} update={updatePosition} />
                    <div className="vc-psearch-ac-list">
                        {options.map((o, i) => (
                            <div
                                key={keyOf(o)}
                                ref={i === sel ? el => el?.scrollIntoView({ block: "nearest" }) : undefined}
                                className={"vc-psearch-ac-item" + (i === sel ? " vc-psearch-ac-sel" : "")}
                                onMouseEnter={() => setIdx(i)}
                                onClick={() => pick(o)}
                            >
                                {renderOption(o)}
                            </div>
                        ))}
                    </div>
                    <div className="vc-psearch-ac-hint">↑↓ 이동 · Tab/Enter 선택 · Esc 닫기</div>
                </div>
            )}
        >
            {() => (
                <input
                    ref={ref}
                    className={"vc-psearch-input vc-psearch-small" + (picked ? " vc-psearch-picked" : "")}
                    placeholder={placeholder}
                    value={value}
                    onFocus={() => setOpen(true)}
                    onBlur={() => setOpen(false)}
                    onChange={e => { onInput(e.currentTarget.value); setOpen(true); setIdx(0); }}
                    onKeyDown={e => {
                        if (!shown) {
                            if (e.key === "ArrowDown") { e.preventDefault(); onInput(value); setOpen(true); setIdx(0); }
                            return;
                        }
                        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                            e.preventDefault();
                            const d = e.key === "ArrowDown" ? 1 : -1;
                            setIdx((sel + d + options.length) % options.length);
                        } else if (e.key === "Tab" || e.key === "Enter") {
                            e.preventDefault();
                            pick(options[sel]);
                        } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            setOpen(false);
                        }
                    }}
                />
            )}
        </Popout>
    );
}

interface ItemProps { m: SMsg; ch: string; chLabel: string; field: Field; mt: Matcher | null; ns: boolean; delay: number; onJump(m: SMsg, ch: string): void; }
function ResultItemImpl({ m, ch, chLabel, field, mt, ns, delay, onJump }: ItemProps) {
    const text = field === "c" ? (m.c ? pretty(m.c) : m.f ? "📎 " + m.f.replace(/\n/g, ", ") : m.e) : field === "e" ? m.e : "📎 " + m.f.replace(/\n/g, ", ");
    return (
        <div
            className="vc-psearch-item"
            style={delay ? { animationDelay: delay + "ms" } : undefined}
            onClick={() => onJump(m, ch)}
            onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onJump(m, ch); } }}
            role="button"
            tabIndex={0}
        >
            <div className="vc-psearch-head">
                <span className="vc-psearch-name">{m.n || m.u || "알 수 없음"}</span>
                {chLabel && <span className="vc-psearch-chan">{chLabel}</span>}
                <span className="vc-psearch-time">{timeFmt.format(m.t)}</span>
                {FIELD_LABEL[field] && <span className="vc-psearch-tag">{FIELD_LABEL[field]}</span>}
                {m.h && field !== "f" && <span className="vc-psearch-tag">📎</span>}
            </div>
            <Snippet text={text || "(내용 없음)"} mt={mt} ns={ns} />
        </div>
    );
}
// React (from webpack) isn't available at module load, so memoize lazily on first render.
let MemoItem: React.ComponentType<ItemProps> | null = null;
const getItem = () => (MemoItem ??= React.memo(ResultItemImpl));

const PAGE = 150;
const TEXT_TYPES = [0, 2, 5];

interface SearchState { key: string; msgs: SMsg[]; mut: number; n: number; hits: Hit[]; }

function SearchModal({ modalProps, channel }: { modalProps: RenderModalProps; channel: Channel; }) {
    const channelId = channel.id;
    const guildId = channel.guild_id || null;

    const guildChannels = useMemo(() => {
        if (!guildId) return [];
        const g = GuildChannelStore.getChannels(guildId);
        const out: Channel[] = [];
        for (const x of [...g.SELECTABLE, ...g.VOCAL]) {
            if (!("comparator" in x)) continue;
            const ch = x.channel;
            if (TEXT_TYPES.includes(ch.type) && PermissionStore.can(PermissionsBits.VIEW_CHANNEL, ch) && PermissionStore.can(PermissionsBits.READ_MESSAGE_HISTORY, ch)) out.push(ch);
        }
        return out;
    }, [guildId]);

    const [scope, setScope] = useState<Channel | null>(() => guildChannels.some(ch => ch.id === channelId) ? null : channel);
    const [chText, setChText] = useState("");
    const [chOpen, setChOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [ignoreSpaces, setIgnoreSpaces] = useState(settings.store.ignoreSpacesDefault);
    const [regex, setRegex] = useState(false);
    const [author, setAuthor] = useState("");
    const [authorPick, setAuthorPick] = useState<AuthorOpt | null>(null);
    const [acOpen, setAcOpen] = useState(false);
    const [from, setFrom] = useState("");
    const [to, setTo] = useState("");
    const [hasFile, setHasFile] = useState(false);
    const [fEmb, setFEmb] = useState(true);
    const [fFile, setFFile] = useState(true);
    const [shown, setShown] = useState(PAGE);
    const [, setTick] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const startedRef = useRef<string | null>(null);
    const seenRef = useRef<Map<string, number>>(new Map());
    const searchRef = useRef(new Map<string, SearchState>());
    const keepRef = useRef<string[]>([]);
    const listRef = useRef<HTMLDivElement>(null);
    const innerRef = useRef<HTMLDivElement>(null);

    const allMode = scope == null;
    const targetId = scope?.id ?? channelId;
    const scopeIds = allMode ? guildChannels.filter(ch => ch.id === channelId || knownInfo(ch.id)).map(ch => ch.id) : [targetId];
    keepRef.current = scopeIds;

    const running = runningChannel();
    const qp = queueProgress();
    const busyHere = running != null && (running === targetId || scopeIds.includes(running));
    useCacheTick(busyHere || qp ? 600 : 50);

    const tc = getCache(targetId);
    const runCache = running ? getCache(running) : undefined;
    const cs = scopeIds.flatMap(id => { const c = getCache(id); return c ? [c] : []; });
    const verKey = cs.map(c => c.channelId + ":" + c.version).join(",");

    useEffect(() => {
        cancelTrim();
        const t = setTimeout(() => inputRef.current?.focus(), 60);
        return () => { clearTimeout(t); scheduleTrim(keepRef.current); };
    }, []);

    useEffect(() => {
        if (runCache?.state !== "waiting") return;
        const t = setInterval(() => setTick(n => n + 1), 1000);
        return () => clearInterval(t);
    }, [runCache?.state]);

    const dq = useDebounced(query, 250);
    const da = useDebounced(author, 300);
    const filters: Filters = { query: dq, ignoreSpaces, regex, author: authorPick ? authorPick.id : da, from, to, hasFile, fields: { content: true, embeds: fEmb, files: fFile } };
    const fKey = JSON.stringify(filters);
    const active = hasAnyFilter(filters);

    // Only the target channel is read up front; the rest of the server is loaded once a search needs it.
    useEffect(() => {
        for (const id of active || acOpen ? [targetId, ...scopeIds] : [targetId])
            if (!getCache(id)) void loadCache(id);
    });

    // The list height follows its content (capped), so CSS can animate it as results come in.
    useEffect(() => {
        const list = listRef.current;
        const inner = innerRef.current;
        if (!list) return;
        if (!inner) { list.style.height = "0px"; return; }
        const ro = new ResizeObserver(() => {
            list.style.height = Math.min(inner.offsetHeight, window.innerHeight * 0.55, 480) + "px";
        });
        ro.observe(inner);
        return () => ro.disconnect();
    }, [active]);

    // Collect only once the user actually searches: newer messages first, then older history if not complete.
    useEffect(() => {
        if (!active || startedRef.current === targetId || !settings.store.autoFetch) return;
        if (!tc || tc.state === "loading" || tc.state === "error" || tc.loadFailed || isBusy()) return;
        if (tc.lastRunEnd && Date.now() - tc.lastRunEnd < AUTO_COOLDOWN) return;
        startedRef.current = targetId;
        void startFetch(targetId, settings.store.delayMs, settings.store.maxPerRun);
    }, [active, tc, tc?.state, targetId, running, qp != null]);

    // Per channel: while collecting, only the newly appended messages are searched and merged in.
    const hits = useMemo(() => {
        const prev = searchRef.current;
        const next = new Map<string, SearchState>();
        let all: Hit[] = [];
        for (const c of cs) {
            const p = prev.get(c.channelId);
            const r = p && p.key === fKey && p.msgs === c.msgs && p.mut === c.mut && p.n <= c.msgs.length
                ? (p.n === c.msgs.length ? p.hits : mergeHits(p.hits, runSearch(c.channelId, c.msgs, filters, p.n)))
                : runSearch(c.channelId, c.msgs, filters);
            next.set(c.channelId, { key: fKey, msgs: c.msgs, mut: c.mut, n: c.msgs.length, hits: r });
            all = mergeHits(all, r);
        }
        searchRef.current = next;
        return all;
    }, [verKey, fKey]);
    useEffect(() => { setShown(PAGE); seenRef.current = new Map(); }, [fKey, targetId, allMode]);

    const mt = useMemo(() => queryMatcher(dq, ignoreSpaces, regex), [dq, ignoreSpaces, regex]);
    const badRegex = regex && !!dq.trim() && !mt;

    // Author autocomplete: everyone who appears in the searched caches, best matches first (prefix, then message count).
    const authors = useMemo(() => {
        if (!acOpen) return [];
        const map = new Map<string, AuthorOpt>();
        for (const c of cs) for (const m of c.msgs) {
            const o = map.get(m.a);
            if (o) o.count++;
            else map.set(m.a, { id: m.a, n: m.n, u: m.u, count: 1 });
        }
        return [...map.values()];
    }, [verKey, acOpen]);
    const acMt = useMemo(() => queryMatcher(author, false, false), [author]);
    const authorOptions = useMemo(() => {
        const q = author.trim().toLowerCase();
        const scored: [number, AuthorOpt][] = [];
        for (const o of authors) {
            const n = o.n.toLowerCase(), u = o.u.toLowerCase();
            if (acMt && !acMt.test(n) && !acMt.test(u) && o.id !== q) continue;
            const prefix = acMt && (acMt.exec(n, 1)[0]?.[0] === 0 || acMt.exec(u, 1)[0]?.[0] === 0);
            scored.push([prefix ? 0 : 1, o]);
        }
        return scored.sort((a, b) => a[0] - b[0] || b[1].count - a[1].count).slice(0, 8).map(x => x[1]);
    }, [authors, acMt, author]);

    // Channel picker: "whole server" first, then readable text channels in server order.
    const chMt = useMemo(() => queryMatcher(chText.replace(/^#/, ""), false, false), [chText]);
    const chOptions = useMemo(() => {
        if (!chOpen) return [];
        const list: (Channel | null)[] = guildChannels.filter(ch => !chMt || chMt.test(ch.name.toLowerCase()));
        return chMt ? list : [null, ...list];
    }, [chOpen, chMt, guildChannels]);

    const jump = React.useCallback((m: SMsg, ch: string) => {
        modalProps.onClose();
        NavigationRouter.transitionTo(`/channels/${guildId ?? "@me"}/${ch}/${m.id}`);
    }, [guildId]);

    const busy = isBusy();
    const canMore = !!tc && !busy && active && !tc.meta.complete && tc.state !== "loading";
    const pending = allMode ? guildChannels.filter(ch => !knownInfo(ch.id)?.complete) : [];
    const startAll = () => Alerts.show({
        title: "서버 전체 기록 받기",
        body: `채널 ${guildChannels.length}개를 하나씩 차례로 받습니다. 채널마다 최대 ${settings.store.maxPerRun ? settings.store.maxPerRun.toLocaleString() + "개" : "끝까지"} 받고, 오래 걸리며 디스코드에 요청을 많이 보냅니다. 언제든 중지할 수 있어요.`,
        confirmText: "받기",
        cancelText: "취소",
        onConfirm: () => {
            const ids = guildChannels.map(ch => ch.id).sort((a, b) => (b === channelId ? 1 : 0) - (a === channelId ? 1 : 0));
            void startQueue(ids, settings.store.delayMs, settings.store.maxPerRun);
        }
    });

    let status = "";
    if (running && runCache) {
        const where = allMode || running !== targetId ? channelLabel(ChannelStore.getChannel(running)) + " · " : "";
        status = runCache.state === "waiting"
            ? `${where}요청 간격 조절 중 · ${Math.max(0, Math.ceil(((runCache.waitUntil ?? 0) - Date.now()) / 1000))}초 · ${runCache.msgs.length.toLocaleString()}개 저장됨`
            : `${where}기록 받는 중 · ${runCache.msgs.length.toLocaleString()}개 저장됨`;
    } else if (qp) status = "다음 채널 준비 중";
    if (qp) status += ` · 채널 ${Math.min(qp.done + 1, qp.total)}/${qp.total}`;
    const showProgress = busyHere || !!qp;

    let range = "";
    if (allMode) {
        const total = guildChannels.reduce((s, ch) => s + (knownInfo(ch.id)?.count ?? 0), 0);
        range = `채널 ${scopeIds.length}/${guildChannels.length}개 · 저장 ${total.toLocaleString()}개`;
    } else if (tc?.meta.oldestId && !busyHere) {
        range = `저장 ${tc.msgs.length.toLocaleString()}개 · ${tc.meta.complete ? "처음부터 전부" : dayFmt.format(snowTime(tc.meta.oldestId)) + "부터"}`;
    }

    // light stagger only for items appearing for the first time, capped
    const seen = seenRef.current;
    let newIdx = 0;
    const visible = hits.slice(0, shown);
    const ResultItem = getItem();
    const ns = ignoreSpaces && !regex;
    const items = visible.map(h => {
        let delay = seen.get(h.m.id);
        if (delay === undefined) { delay = Math.min(newIdx++, 10) * 22; seen.set(h.m.id, delay); }
        const chLabel = allMode ? channelLabel(ChannelStore.getChannel(h.ch)) : "";
        return <ResultItem key={h.m.id} m={h.m} ch={h.ch} chLabel={chLabel} field={h.field} mt={mt} ns={ns} delay={delay} onJump={jump} />;
    });

    const closing = modalProps.transitionState >= 2;
    const guildName = guildId ? GuildStore.getGuild(guildId)?.name : null;

    return (
        <Modal {...modalProps} size="lg" title={`정밀 검색 · ${guildName ?? channelLabel(channel)}`}>
            <div className={"vc-psearch-wrap" + (closing ? " vc-psearch-closing" : "")}>
                <input
                    ref={inputRef}
                    className="vc-psearch-input"
                    placeholder={regex ? "정규식 (예: 마크(했|함))" : "검색어 (초성도 가능: ㅁㅋ)"}
                    value={query}
                    onChange={e => setQuery(e.currentTarget.value)}
                    onKeyDown={e => { if (e.key === "Enter" && query === dq && hits[0]) jump(hits[0].m, hits[0].ch); }}
                />
                <div className="vc-psearch-row">
                    {guildId && (
                        <Suggest<Channel | null>
                            value={chText}
                            placeholder="채널 (서버 전체)"
                            picked={!allMode}
                            options={chOptions}
                            open={chOpen}
                            setOpen={v => { setChOpen(v); if (!v && allMode) setChText(""); }}
                            keyOf={ch => ch?.id ?? "all"}
                            onInput={v => { setChText(v); setScope(null); }}
                            onPick={ch => { setScope(ch); setChText(ch ? "#" + ch.name : ""); }}
                            renderOption={ch => {
                                if (!ch) return <span className="vc-psearch-ac-name">🌐 서버 전체</span>;
                                const info = knownInfo(ch.id);
                                const parent = ch.parent_id ? ChannelStore.getChannel(ch.parent_id)?.name : null;
                                return <>
                                    <Snippet className="vc-psearch-ac-name" text={"#" + ch.name} mt={chMt} ns={false} />
                                    <span className="vc-psearch-ac-user">{parent ?? ""}</span>
                                    <span className="vc-psearch-ac-count">{info ? info.count.toLocaleString() + (info.complete ? "" : "+") : "안 받음"}</span>
                                </>;
                            }}
                        />
                    )}
                    <Suggest<AuthorOpt>
                        value={author}
                        placeholder="보낸 사람"
                        picked={!!authorPick}
                        options={authorOptions}
                        open={acOpen}
                        setOpen={setAcOpen}
                        keyOf={o => o.id}
                        onInput={v => { setAuthor(v); setAuthorPick(null); }}
                        onPick={o => { setAuthor(o.n || o.u); setAuthorPick(o); }}
                        renderOption={o => {
                            const avatar = UserStore.getUser(o.id)?.getAvatarURL(undefined, 32);
                            return <>
                                {avatar ? <img className="vc-psearch-ac-avatar" src={avatar} alt="" /> : <span className="vc-psearch-ac-avatar">{(o.n || o.u).slice(0, 1)}</span>}
                                <Snippet className="vc-psearch-ac-name" text={o.n || o.u} mt={acMt} ns={false} />
                                <span className="vc-psearch-ac-user">@{o.u}</span>
                                <span className="vc-psearch-ac-count">{o.count.toLocaleString()}</span>
                            </>;
                        }}
                    />
                    <input type="date" className="vc-psearch-input vc-psearch-date" title="시작 날짜" value={from} onChange={e => setFrom(e.currentTarget.value)} />
                    <span className="vc-psearch-label">~</span>
                    <input type="date" className="vc-psearch-input vc-psearch-date" title="끝 날짜" value={to} onChange={e => setTo(e.currentTarget.value)} />
                    {(from || to) && <button className="vc-psearch-btn vc-psearch-ghost" onClick={() => { setFrom(""); setTo(""); }}>✕</button>}
                </div>
                <div className="vc-psearch-row">
                    <label className="vc-psearch-label"><input type="checkbox" checked={ignoreSpaces} disabled={regex} onChange={e => setIgnoreSpaces(e.currentTarget.checked)} />띄어쓰기 무시</label>
                    <label className="vc-psearch-label"><input type="checkbox" checked={regex} onChange={e => setRegex(e.currentTarget.checked)} />정규식</label>
                    <label className="vc-psearch-label"><input type="checkbox" checked={hasFile} onChange={e => setHasFile(e.currentTarget.checked)} />첨부파일</label>
                    <label className="vc-psearch-label"><input type="checkbox" checked={fEmb} onChange={e => setFEmb(e.currentTarget.checked)} />임베드</label>
                    <label className="vc-psearch-label"><input type="checkbox" checked={fFile} onChange={e => setFFile(e.currentTarget.checked)} />파일 이름</label>
                    <span style={{ flex: 1 }} />
                    {range && <span className="vc-psearch-count">{range}</span>}
                    {allMode && !busy && pending.length > 0 && <button className="vc-psearch-btn vc-psearch-ghost" onClick={startAll}>전체 채널 받기 ({pending.length})</button>}
                    {active && <span className="vc-psearch-count">{hits.length.toLocaleString()}개</span>}
                </div>

                {showProgress && (
                    <div className="vc-psearch-progress">
                        <div className="vc-psearch-status">
                            <span>{status}</span>
                            <span style={{ flex: 1 }} />
                            <button className="vc-psearch-btn vc-psearch-ghost" onClick={cancelFetch}>중지</button>
                        </div>
                        <div className="vc-psearch-bar"><div /></div>
                    </div>
                )}
                {running && !showProgress && active && (
                    <div className="vc-psearch-status">
                        <span>다른 채널({channelLabel(ChannelStore.getChannel(running))}) 수집 중</span>
                        <button className="vc-psearch-btn vc-psearch-ghost" onClick={cancelFetch}>그 수집 중지</button>
                    </div>
                )}
                {tc?.error && <div className="vc-psearch-err">{tc.error}</div>}
                {badRegex && <div className="vc-psearch-err">정규식이 올바르지 않습니다.</div>}

                <div className="vc-psearch-list" ref={listRef}>
                    {active && (
                        <div className="vc-psearch-list-inner" ref={innerRef}>
                            {items}
                            {!hits.length && !showProgress && <div className="vc-psearch-empty">결과 없음</div>}
                            {hits.length > shown && <button className="vc-psearch-btn vc-psearch-more" onClick={() => setShown(s => s + PAGE)}>더 보기 ({(hits.length - shown).toLocaleString()})</button>}
                            {canMore && <button className="vc-psearch-btn vc-psearch-ghost vc-psearch-more" onClick={() => void startFetch(targetId, settings.store.delayMs, settings.store.maxPerRun)}>{allMode ? channelLabel(ChannelStore.getChannel(targetId)) + " " : ""}더 이전 기록 받기</button>}
                        </div>
                    )}
                </div>
            </div>
        </Modal>
    );
}

function SearchIcon(props: any) {
    const { width = 24, height = 24, size: _s, color: _c, colorClass: _cc, ...rest } = props ?? {};
    return (
        <svg viewBox="0 0 24 24" width={width} height={height} fill="none" {...rest}>
            <circle cx="10" cy="10" r="6.5" stroke="currentColor" strokeWidth="2" />
            <path d="M15 15l5.5 5.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
            <path d="M7.5 10h5M10 7.5v5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
    );
}

export function openPreciseSearch(channel: Channel) {
    openModal(props => (
        <ErrorBoundary>
            <SearchModal modalProps={props} channel={channel} />
        </ErrorBoundary>
    ));
}

const ToolbarButton = ErrorBoundary.wrap(() => {
    const channelId = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getChannelId());
    if (!channelId) return null;
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return null;
    return (
        <ChannelToolbarButton
            icon={SearchIcon}
            tooltip="정밀 검색 (부분 일치)"
            aria-label="정밀 검색"
            onClick={() => openPreciseSearch(channel)}
        />
    );
}, { noop: true });

export default definePlugin({
    name: "PreciseSearch",
    description: "정밀 검색: 채널/DM 기록을 천천히 받아 PC에 저장하고, 한국어 부분 일치(예: '마크'로 '마크했음')로 찾아줍니다. 기본 검색은 그대로 둡니다.",
    authors: [{ name: "local", id: 0n }],
    settings,
    managedStyle,

    patches: [
        {
            // append our button as the LAST toolbar item (right before Discord's native search bar)
            find: "Missing channel in Channel.renderHeaderToolbar",
            replacement: {
                match: /return (\i)\};renderMobileToolbar/,
                replace: "return $self.appendButton($1)};renderMobileToolbar"
            }
        }
    ],

    appendButton(items: any[]) {
        try {
            if (Array.isArray(items)) items.push(<ToolbarButton key="vc-precise-search" />);
        } catch { }
        return items;
    },

    flux: {
        MESSAGE_UPDATE({ message }: { message: any; }) {
            onMessageUpdate(message);
        },
        MESSAGE_DELETE({ channelId, id }: { channelId: string; id: string; }) {
            onMessageDelete(channelId, [id]);
        },
        MESSAGE_DELETE_BULK({ channelId, ids }: { channelId: string; ids: string[]; }) {
            onMessageDelete(channelId, ids);
        }
    },

    start() {
        void initKnown();
    },

    stop() {
        cancelFetch();
        cancelTrim();
        trimMemory();
    }
});
