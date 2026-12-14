"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { BOARDS, type Curriculum } from "./RunClient";

/**
 * Planned runs: ask -> plan -> review -> build scene by scene -> deliver -> refine.
 * Progress arrives live (server-sent events); if that is not possible the page polls.
 */

type Board = Curriculum["board"];
type Subject = Curriculum["subject"];

const ROUTES = [
  ["scene.template", "Template (no code, most reliable)"],
  ["scene.math", "Math / equations"],
  ["scene.graph", "Graph / plot"],
  ["scene.diagram", "Diagram (physics, geometry)"],
  ["scene.code", "Code walkthrough"],
  ["scene.3d", "3D"],
  ["scene.custom", "Custom animation"],
] as const;

const STAGE_LABEL: Record<string, string> = {
  UNDERSTANDING: "Reading your request",
  NEEDS_INPUT: "A question for you",
  PLANNING: "Planning the scenes",
  AWAITING_APPROVAL: "Review the plan",
  BUILDING: "Building scenes",
  DELIVERING: "Putting the video together",
  COMPLETED: "Ready",
  FAILED: "Failed",
  DISCARDED: "Discarded",
  CANCELLED: "Cancelled",
};

const C = {
  border: "#222",
  soft: "#a1a1a1",
  ok: "#22c55e",
  warn: "#f59e0b",
  bad: "#ef4444",
  run: "#a855f7",
};

const card: CSSProperties = { borderRadius: 20, padding: 24 };
const input: CSSProperties = {
  width: "100%", background: "rgba(0,0,0,0.35)", color: "#eee", border: `1px solid ${C.border}`,
  borderRadius: 12, padding: "10px 12px", fontSize: 14, fontFamily: "inherit",
};
const label: CSSProperties = { fontSize: 12, fontWeight: 700, color: C.soft, textTransform: "uppercase", letterSpacing: "0.08em" };

function Button(props: {
  onClick?: () => void; children: ReactNode; kind?: "primary" | "ghost" | "danger"; disabled?: boolean; type?: "submit" | "button";
}) {
  const kind = props.kind ?? "ghost";
  const style: CSSProperties = {
    padding: "10px 18px", borderRadius: 12, fontWeight: 700, fontSize: 14, cursor: props.disabled ? "not-allowed" : "pointer",
    opacity: props.disabled ? 0.5 : 1, border: `1px solid ${kind === "danger" ? "#4a1d1d" : C.border}`,
    background: kind === "primary" ? "#fff" : "rgba(255,255,255,0.03)", color: kind === "primary" ? "#000" : kind === "danger" ? "#f87171" : "#eee",
  };
  return <button type={props.type ?? "button"} style={style} onClick={props.onClick} disabled={props.disabled}>{props.children}</button>;
}

async function post(url: string, body: unknown = {}): Promise<unknown> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data;
}

function words(s: string): number {
  return s.trim() ? s.trim().split(/\s+/).length : 0;
}

// ---- create ---------------------------------------------------------------------------

export function StudioCreateForm() {
  const router = useRouter();
  const [request, setRequest] = useState("");
  const [board, setBoard] = useState<Board>("CBSE");
  const [classLevel, setClassLevel] = useState(9);
  const [subject, setSubject] = useState<Subject>("math");
  const [seconds, setSeconds] = useState(90);
  const [voice, setVoice] = useState(true);
  const [language, setLanguage] = useState<"en" | "hi" | "bn">("en");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const classes = useMemo(() => {
    const [lo, hi] = BOARDS.find((b) => b.id === board)!.classes;
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  }, [board]);

  useEffect(() => {
    if (!classes.includes(classLevel)) setClassLevel(classes[0]!);
  }, [classes, classLevel]);

  // Free allowance, then credits (admins: unlimited).
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  useEffect(() => {
    fetch("/api/studio").then((r) => (r.ok ? r.json() : null)).then((d) => setAllowance(d?.allowance ?? null)).catch(() => undefined);
  }, []);
  const outOfVideos = allowance && !allowance.unlimited && allowance.videosUsed >= allowance.videosAllowed;
  const outOfPlans = allowance && !allowance.unlimited && allowance.plansUsed >= allowance.plansAllowed;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const { runId } = (await post("/api/studio", {
        request, seconds, voice, language, curriculum: { board, classLevel, subject },
      })) as { runId: string };
      router.push(`/studio/${runId}`);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      setBusy(false);
    }
  }

  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div style={{ display: "grid", gap: 8 }}>
        <span style={label}>What should the video explain?</span>
        <textarea style={{ ...input, minHeight: 96 }} value={request} onChange={(e) => setRequest(e.target.value)}
          placeholder="e.g. Why the sum of angles in a triangle is 180 degrees, with a paper-folding proof" />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 }}>
        <Field name="Board">
          <select style={input} value={board} onChange={(e) => setBoard(e.target.value as Board)}>
            {BOARDS.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
          </select>
        </Field>
        <Field name="Class">
          <select style={input} value={classLevel} onChange={(e) => setClassLevel(Number(e.target.value))}>
            {classes.map((c) => <option key={c} value={c}>Class {c}</option>)}
          </select>
        </Field>
        <Field name="Subject">
          <select style={input} value={subject} onChange={(e) => setSubject(e.target.value as Subject)}>
            <option value="math">Mathematics</option>
            <option value="physics">Physics</option>
          </select>
        </Field>
        <Field name="Length">
          <select style={input} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))}>
            {[45, 60, 90, 120, 180, 240].map((s) => <option key={s} value={s}>{s < 60 ? `${s} s` : `${s / 60} min`}</option>)}
          </select>
        </Field>
        <Field name="Language">
          <select style={input} value={language} onChange={(e) => setLanguage(e.target.value as "en" | "hi" | "bn")}>
            <option value="en">English</option>
            <option value="hi">हिन्दी (Hindi)</option>
            <option value="bn">বাংলা (Bengali)</option>
          </select>
        </Field>
        <Field name="Voice">
          <select style={input} value={voice ? "on" : "off"} onChange={(e) => setVoice(e.target.value === "on")}>
            <option value="on">Narrated</option>
            <option value="off">Captions only</option>
          </select>
        </Field>
      </div>
      {error && <ErrorText text={error} size={14} />}
      <div>
        <Button kind="primary" disabled={busy || request.trim().length < 3} onClick={submit}>
          {busy ? "Starting..." : "Plan my video"}
        </Button>
        <span style={{ color: C.soft, fontSize: 13, marginLeft: 12 }}>You review the plan before anything is built.</span>
        {allowance && !allowance.unlimited && (
          <div style={{ color: (outOfVideos || outOfPlans) && allowance.credits <= 0 ? C.warn : C.soft, fontSize: 13, marginTop: 10 }}>
            {outOfVideos ? "Free videos used" : `Free videos: ${allowance.videosAllowed - allowance.videosUsed} of ${allowance.videosAllowed} left`}
            {" · "}Credits: {allowance.credits.toLocaleString()}
            {" · "}<a href="/credits" style={{ color: C.run, fontWeight: 700 }}>{allowance.credits > 0 ? "Credits" : "Buy credits"}</a>
          </div>
        )}
      </div>
    </div>
  );
}

interface Allowance { unlimited: boolean; videosUsed: number; videosAllowed: number; plansUsed: number; plansAllowed: number; credits: number }

/** An error message; ones about credits get a link to the Credits page. */
function ErrorText({ text, size = 13 }: { text: string; size?: number }) {
  return (
    <div style={{ color: C.bad, fontSize: size }}>
      {text}
      {/credits/i.test(text) && <> <a href="/credits" style={{ color: C.run, fontWeight: 700 }}>Buy credits</a></>}
    </div>
  );
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return <label style={{ display: "grid", gap: 6 }}><span style={label}>{name}</span>{children}</label>;
}

// ---- list -----------------------------------------------------------------------------

/** "15 Dec 2026, 12:41 am" in the viewer's own time zone. */
function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

interface Summary { runId: string; createdAt: string; videoReadyAt: string | null; stage: string | null; status: string; request: string; title: string | null }

export function StudioRunsList() {
  const [runs, setRuns] = useState<Summary[] | null>(null);
  useEffect(() => {
    fetch("/api/studio").then((r) => r.json()).then((d) => setRuns(d.runs ?? [])).catch(() => setRuns([]));
  }, []);
  if (!runs) return <div style={{ color: C.soft }}>Loading...</div>;
  if (runs.length === 0) return <div style={{ color: C.soft }}>No videos yet.</div>;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {runs.map((r) => (
        <a key={r.runId} href={`/studio/${r.runId}`} className="glass"
          style={{ ...card, padding: 18, textDecoration: "none", color: "inherit", display: "flex", justifyContent: "space-between", gap: 16 }}>
          <div>
            <div style={{ fontWeight: 700 }}>{r.title ?? r.request.slice(0, 90)}</div>
            <div style={{ color: C.soft, fontSize: 12, marginTop: 4 }}>
              {r.videoReadyAt ? <>Video made {when(r.videoReadyAt)} · </> : null}Started {when(r.createdAt)}
            </div>
          </div>
          <StageBadge stage={r.stage} />
        </a>
      ))}
    </div>
  );
}

function StageBadge({ stage }: { stage: string | null }) {
  const color = stage === "COMPLETED" ? C.ok : stage === "FAILED" ? C.bad : stage === "NEEDS_INPUT" || stage === "AWAITING_APPROVAL" ? C.warn
    : stage === "DISCARDED" || stage === "CANCELLED" ? C.soft : C.run;
  return (
    <span style={{ alignSelf: "center", fontSize: 12, fontWeight: 700, color, border: `1px solid ${color}55`, borderRadius: 999, padding: "4px 10px", whiteSpace: "nowrap" }}>
      {STAGE_LABEL[stage ?? ""] ?? stage ?? "-"}
    </span>
  );
}

// ---- run view -------------------------------------------------------------------------

interface SceneCard {
  id: string; title: string; goal: string; route: string; narration: string; visual: string; caption?: string;
}

interface View {
  runId: string;
  createdAt: string;
  videoReadyAt: string | null;
  stage: string | null;
  status: string;
  input: { request: string; seconds: number; curriculum: Curriculum; voice: boolean; language?: "en" | "hi" | "bn" };
  brief: { title?: string } | null;
  questions: { round: number; questions: Array<{ id: string; question: string; options: string[] }> } | null;
  plan: { version: number; plan: { title: string; summary: string; scenes: SceneCard[]; qaFinal: boolean }; estimateUsd: number; source: string; warnings: string[] } | null;
  scenes: Array<{
    sceneId: string; version: number; route: string; title: string; narration: string; status: string; seconds: number | null;
    clipSeconds: number | null; hasThumb: boolean; voice: "tts" | "user" | null; qa: { verdict?: string; findings?: string[] } | null; note: string | null;
    history: Array<{ at: string; version: number; step: string; kind: string; summary: string }>;
    steps: Array<{ id: string; route: string; status: string; attempts: number; error: string | null }>; versions: number;
  }>;
  steps: Array<{ id: string; route: string; status: string; sceneId: string | null; error: string | null }>;
  events: Array<{ seq: string; at: string; kind: string; nodeId: string | null; data: Record<string, unknown> }>;
  usage: { usd: number; inr?: number };
  budgetUsd: number;
  hasVideo: boolean;
  video: { play: string; download: string; expiresAt: string } | null;
  videoRound: number | null;
  share: { token: string; round: number; createdAt: string; views: number } | null;
  review: { score: number; findings: string[] } | null;
  credits: {
    billing: "free" | "credits" | "admin" | null; held: number; charged: number;
    quote: { expected: number; hold: number } | null; refineHold: number; usedSoFar: number;
  };
}

export function StudioRunView({ runId }: { runId: string }) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [live, setLive] = useState<"connecting" | "live" | "polling">("connecting");
  const [isAdmin, setIsAdmin] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/studio/${runId}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setView(data.run);
      setIsAdmin(Boolean(data.viewer?.isAdmin));
      setError(null);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, [runId]);

  // Live updates: the server pushes the whole view after every change.
  useEffect(() => {
    if (typeof EventSource === "undefined") {
      setLive("polling");
      return;
    }
    const es = new EventSource(`/api/studio/${runId}/events`);
    es.addEventListener("view", (e) => {
      setView(JSON.parse((e as MessageEvent).data));
      setError(null);
      setLive("live");
    });
    es.addEventListener("fallback", () => {
      es.close();
      setLive("polling");
    });
    es.onerror = () => {
      // The browser reconnects by itself; if it gave up, poll instead.
      if (es.readyState === EventSource.CLOSED) setLive("polling");
    };
    return () => es.close();
  }, [runId]);

  useEffect(() => {
    if (live !== "live") void load();
  }, [load, tick, live]);

  const waiting = view && ["UNDERSTANDING", "PLANNING", "BUILDING", "DELIVERING"].includes(view.stage ?? "");
  useEffect(() => {
    if (!waiting || live === "live") return;
    const t = setInterval(() => setTick((x) => x + 1), 5000);
    return () => clearInterval(t);
  }, [waiting, live]);

  const act = useCallback(async (action: string, body: unknown = {}) => {
    await post(`/api/studio/${runId}/${action}`, body);
    await load();
  }, [runId, load]);

  if (error && !view) return <div style={{ color: C.bad }}>{error}</div>;
  if (!view) return <div style={{ color: C.soft }}>Loading...</div>;

  const title = view.plan?.plan.title ?? view.brief?.title ?? view.input.request;
  return (
    <div style={{ display: "grid", gap: 24 }}>
      <header className="glass" style={card}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 16, alignItems: "flex-start" }}>
          <div>
            <div style={{ ...label, marginBottom: 8 }}>
              {view.input.curriculum.board} Class {view.input.curriculum.classLevel} · {view.input.curriculum.subject === "math" ? "Mathematics" : "Physics"} · about {view.input.seconds} s
              {view.input.language === "hi" ? " · Hindi" : view.input.language === "bn" ? " · Bengali" : ""}
            </div>
            <div className="brand" style={{ fontSize: "1.8rem", fontWeight: 800 }}>{title}</div>
          </div>
          <StageBadge stage={view.stage} />
        </div>
        <div style={{ color: C.soft, fontSize: 13, marginTop: 12 }}>
          {view.videoReadyAt ? <>Video made {when(view.videoReadyAt)} · </> : <>Started {when(view.createdAt)} · </>}
          <CreditsLine view={view} isAdmin={isAdmin} />
          {waiting && <span> · {live === "live" ? "live" : "updating every few seconds"}</span>}
        </div>
        {error && <div style={{ marginTop: 8 }}><ErrorText text={error} /></div>}
      </header>

      {(view.stage === "UNDERSTANDING" || view.stage === "PLANNING") && (
        <div className="glass" style={{ ...card, color: C.soft }}>
          {view.stage === "UNDERSTANDING" ? "Reading your request..." : "Planning the scenes (about a minute)..."}
        </div>
      )}
      {view.stage === "NEEDS_INPUT" && view.questions && <Questions view={view} act={act} />}
      {view.stage === "AWAITING_APPROVAL" && view.plan && <PlanReview key={view.plan.version} view={view} act={act} isAdmin={isAdmin} />}
      {(view.stage === "BUILDING" || view.stage === "DELIVERING") && (
        <div className="glass" style={{ ...card, padding: 16, color: C.soft, fontSize: 14 }}>
          You can close this tab: the video keeps building, and this page shows where it got to when you come back.
        </div>
      )}
      {view.hasVideo && view.video && <FinalVideo view={view} act={act} />}
      {view.scenes.length > 0 && <SceneGrid view={view} />}
      {view.stage === "COMPLETED" && <Refine act={act} hold={isAdmin ? 0 : view.credits.refineHold} />}
      {(view.stage === "BUILDING" || view.stage === "DELIVERING") && (
        <div><Button kind="danger" onClick={() => { if (confirm("Stop building this video?")) void act("cancel"); }}>Cancel</Button></div>
      )}
      {view.stage === "FAILED" && <Failure view={view} />}
      <Activity view={view} />
    </div>
  );
}

function Questions({ view, act }: { view: View; act: (a: string, b?: unknown) => Promise<void> }) {
  const qs = view.questions!.questions;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  return (
    <section className="glass" style={{ ...card, display: "grid", gap: 18 }}>
      <div className="brand" style={{ fontWeight: 800, fontSize: "1.2rem" }}>Before planning, one thing to check</div>
      {qs.map((q) => (
        <div key={q.id} style={{ display: "grid", gap: 8 }}>
          <div style={{ fontWeight: 600 }}>{q.question}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {q.options.map((o) => (
              <button key={o} type="button" onClick={() => setAnswers((a) => ({ ...a, [q.id]: o }))}
                style={{ ...input, width: "auto", cursor: "pointer", borderColor: answers[q.id] === o ? C.run : C.border }}>{o}</button>
            ))}
          </div>
          <input style={input} placeholder="Or type your answer" value={answers[q.id] ?? ""}
            onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))} />
        </div>
      ))}
      <div style={{ display: "flex", gap: 10 }}>
        <Button kind="primary" disabled={busy} onClick={async () => { setBusy(true); await act("answer", { answers }).finally(() => setBusy(false)); }}>
          Continue
        </Button>
        <Button kind="danger" onClick={() => void act("discard")}>Discard</Button>
      </div>
    </section>
  );
}

/** How the video is paid: credits for users, the raw AI cost too for admins. */
function CreditsLine({ view, isAdmin }: { view: View; isAdmin: boolean }) {
  const c = view.credits;
  const paid = c.billing === "free" ? "Free video" : c.billing === "admin" ? "Admin (no charge)"
    : c.billing === "credits" ? `${c.charged.toLocaleString()} credits charged${c.held ? ` · ${c.held.toLocaleString()} held` : ""}` : "Planning is free";
  return (
    <>
      {paid}
      {c.billing === "free" && c.charged > 0 && <> · {c.charged.toLocaleString()} credits for changes</>}
      {c.billing === "free" && c.held > 0 && <> · {c.held.toLocaleString()} held</>}
      {isAdmin && <> · AI cost ${view.usage.usd.toFixed(2)} = {c.usedSoFar} credits (cap ${view.budgetUsd.toFixed(2)})</>}
    </>
  );
}

function PlanReview({ view, act, isAdmin }: { view: View; act: (a: string, b?: unknown) => Promise<void>; isAdmin: boolean }) {
  const plan = view.plan!;
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  useEffect(() => {
    fetch("/api/studio").then((r) => (r.ok ? r.json() : null)).then((d) => setAllowance(d?.allowance ?? null)).catch(() => undefined);
  }, []);
  const [title, setTitle] = useState(plan.plan.title);
  const [scenes, setScenes] = useState<SceneCard[]>(plan.plan.scenes);
  const [dirty, setDirty] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>(plan.warnings);
  const [err, setErr] = useState<string | null>(null);
  const wpm = 150;
  const totalSeconds = scenes.reduce((t, s) => t + (words(s.narration) / wpm) * 60 + 1.2, 0);

  const update = (i: number, patch: Partial<SceneCard>) => {
    setScenes((xs) => xs.map((s, j) => (j === i ? { ...s, ...patch } : s)));
    setDirty(true);
  };
  const move = (i: number, d: number) => {
    setScenes((xs) => {
      const j = i + d;
      if (j < 0 || j >= xs.length) return xs;
      const copy = [...xs];
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    });
    setDirty(true);
  };
  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(null);
    }
  };
  const save = async () => {
    const r = (await post(`/api/studio/${view.runId}/plan`, { title, scenes })) as { warnings: string[] };
    setWarnings(r.warnings);
    setDirty(false);
  };

  return (
    <section style={{ display: "grid", gap: 16 }}>
      <div className="glass" style={{ ...card, display: "grid", gap: 12 }}>
        <div className="brand" style={{ fontWeight: 800, fontSize: "1.2rem" }}>The plan · {scenes.length} scenes · about {Math.round(totalSeconds)} s</div>
        <div style={{ color: C.soft, fontSize: 14 }}>{plan.plan.summary}</div>
        <Field name="Video title"><input style={input} value={title} onChange={(e) => { setTitle(e.target.value); setDirty(true); }} /></Field>
        <div style={{ color: C.soft, fontSize: 13 }}>
          {isAdmin && <>Estimated AI cost to build: about ${plan.estimateUsd.toFixed(2)}. </>}
          {allowance && !allowance.unlimited && view.credits.quote && (
            allowance.videosUsed < allowance.videosAllowed
              ? <>This video is free ({allowance.videosAllowed - allowance.videosUsed} free {allowance.videosAllowed - allowance.videosUsed === 1 ? "video" : "videos"} left).</>
              : <>
                  This video costs about <b>{view.credits.quote.expected} credits</b>. Approving holds {view.credits.quote.hold}; you pay the
                  real cost when it is ready and the rest comes back (all of it if the video fails). You have {allowance.credits.toLocaleString()}.
                  {allowance.credits < view.credits.quote.hold && <> <a href="/credits" style={{ color: C.run, fontWeight: 700 }}>Buy credits</a></>}
                </>
          )}
        </div>
        {warnings.length > 0 && (
          <div style={{ color: C.warn, fontSize: 13 }}>
            {warnings.map((w) => <div key={w}>⚠ {w}</div>)}
          </div>
        )}
      </div>
      {scenes.map((s, i) => (
        <div key={`${s.id}-${i}`} className="glass" style={{ ...card, display: "grid", gap: 10 }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <span style={{ ...label, minWidth: 64 }}>Scene {i + 1}</span>
            <input style={{ ...input, fontWeight: 700 }} value={s.title} onChange={(e) => update(i, { title: e.target.value })} />
            <select style={{ ...input, width: 230 }} value={s.route} onChange={(e) => update(i, { route: e.target.value })}>
              {ROUTES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <Button onClick={() => move(i, -1)} disabled={i === 0}>↑</Button>
            <Button onClick={() => move(i, 1)} disabled={i === scenes.length - 1}>↓</Button>
            <Button kind="danger" disabled={scenes.length <= 2} onClick={() => { setScenes((xs) => xs.filter((_, j) => j !== i)); setDirty(true); }}>✕</Button>
          </div>
          <Field name="Goal"><input style={input} value={s.goal} onChange={(e) => update(i, { goal: e.target.value })} /></Field>
          <Field name={`Narration · ${words(s.narration)} words · about ${Math.round((words(s.narration) / wpm) * 60 + 1.2)} s`}>
            <textarea style={{ ...input, minHeight: 70 }} value={s.narration} onChange={(e) => update(i, { narration: e.target.value })} />
          </Field>
          <Field name="On screen"><textarea style={{ ...input, minHeight: 54 }} value={s.visual} onChange={(e) => update(i, { visual: e.target.value })} /></Field>
        </div>
      ))}
      <div className="glass" style={{ ...card, display: "grid", gap: 12 }}>
        {err && <ErrorText text={err} />}
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Button kind="primary" disabled={!!busy} onClick={() => run("approve", async () => { if (dirty) await save(); await act("approve"); })}>
            {busy === "approve" ? "Starting..." : dirty ? "Save and build" : "Approve and build"}
          </Button>
          <Button disabled={!!busy || !dirty} onClick={() => run("save", save)}>{busy === "save" ? "Saving..." : "Save edits"}</Button>
          <Button kind="danger" disabled={!!busy} onClick={() => run("discard", () => act("discard"))}>Discard</Button>
        </div>
        <Field name="Or ask for a different plan">
          <textarea style={{ ...input, minHeight: 54 }} value={feedback} onChange={(e) => setFeedback(e.target.value)}
            placeholder="e.g. Use a cricket example and add a scene on common mistakes" />
        </Field>
        <div>
          <Button disabled={!!busy || feedback.trim().length < 3} onClick={() => run("regenerate", () => act("regenerate", { text: feedback }))}>
            {busy === "regenerate" ? "Asking..." : "Regenerate plan"}
          </Button>
        </div>
      </div>
    </section>
  );
}

const STEP_COLOR: Record<string, string> = {
  succeeded: C.ok, running: C.run, ready: "#6366f1", pending: "#333", failed: C.bad, skipped: "#555", superseded: "#2a2a2a", cancelled: "#2a2a2a", idle: "#333",
};

function SceneGrid({ view }: { view: View }) {
  return (
    <section style={{ display: "grid", gap: 12 }}>
      <div className="brand" style={{ fontWeight: 800, fontSize: "1.2rem" }}>Scenes</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 14 }}>
        {view.scenes.map((s, i) => {
          const statusColor = s.status === "ready" ? C.ok : s.status === "degraded" ? C.warn : s.status === "failed" ? C.bad : C.run;
          return (
            <div key={s.sceneId} className="glass" style={{ borderRadius: 16, overflow: "hidden" }}>
              <div style={{ aspectRatio: "16 / 9", background: "#050505", display: "grid", placeItems: "center" }}>
                {s.hasThumb
                  ? <img src={`/api/studio/${view.runId}/thumb/${s.sceneId}?v=${s.version}`} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                  : <span style={{ color: "#444", fontSize: 13 }}>{s.status === "planned" ? "waiting" : "building..."}</span>}
              </div>
              <div style={{ padding: 14, display: "grid", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{i + 1}. {s.title}</div>
                  <span style={{ fontSize: 11, color: statusColor, fontWeight: 700 }}>{s.status}</span>
                </div>
                <div style={{ fontSize: 12, color: C.soft }}>
                  {s.route.replace("scene.", "")}{s.versions > 1 ? ` · v${s.version}` : ""}{s.clipSeconds ? ` · ${s.clipSeconds.toFixed(1)} s` : ""}
                  {s.qa?.verdict ? ` · check: ${s.qa.verdict}` : ""}
                  {s.voice === "user" ? " · your voice" : ""}
                </div>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {s.steps.filter((x) => x.status !== "superseded").map((x) => (
                    <span key={x.id} title={`${x.id}: ${x.status}${x.error ? `\n${x.error}` : ""}`}
                      style={{ fontSize: 10, padding: "2px 6px", borderRadius: 6, background: `${STEP_COLOR[x.status] ?? "#333"}33`,
                        color: STEP_COLOR[x.status] ?? "#888", border: `1px solid ${STEP_COLOR[x.status] ?? "#333"}66` }}>
                      {x.route}
                    </span>
                  ))}
                </div>
                {s.note && <div style={{ fontSize: 12, color: C.warn }}>{s.note}</div>}
                {s.history.length > 0 && (
                  <details style={{ fontSize: 12, color: C.soft }}>
                    <summary style={{ cursor: "pointer" }}>History</summary>
                    {s.history.map((h, k) => <div key={k} style={{ marginTop: 4 }}>v{h.version} · {h.kind}: {h.summary.slice(0, 200)}</div>)}
                  </details>
                )}
                {view.stage === "COMPLETED" && (s.status === "ready" || s.status === "degraded") && (
                  <VoiceRecorder runId={view.runId} sceneId={s.sceneId} narration={s.narration} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * "Record my voice" for one delivered scene: record in the browser (or pick a file),
 * listen back, then use it. Only that scene is re-timed and rendered again.
 */
function VoiceRecorder({ runId, sceneId, narration }: { runId: string; sceneId: string; narration: string }) {
  const [open, setOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [clip, setClip] = useState<{ blob: Blob; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearInterval(timer.current);
    recorder.current?.stream.getTracks().forEach((t) => t.stop());
  }, []);
  useEffect(() => () => { if (clip) URL.revokeObjectURL(clip.url); }, [clip]);

  const stop = () => {
    if (timer.current) clearInterval(timer.current);
    recorder.current?.stop();
    setRecording(false);
  };

  async function start() {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const type = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        setClip({ blob, url: URL.createObjectURL(blob) });
      };
      recorder.current = rec;
      rec.start(250);
      setClip(null);
      setElapsed(0);
      setRecording(true);
      const began = Date.now();
      timer.current = setInterval(() => {
        const s = (Date.now() - began) / 1000;
        setElapsed(s);
        if (s >= 60) stop();
      }, 200);
    } catch {
      setError("Could not use the microphone. Allow microphone access, or upload an audio file instead.");
    }
  }

  async function upload() {
    if (!clip) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("audio", clip.blob, "recording");
      const res = await fetch(`/api/studio/${runId}/voice/${sceneId}`, { method: "POST", body: form });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
      setOpen(false);
      setClip(null);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return <div><Button onClick={() => setOpen(true)}>Record my voice</Button></div>;
  }
  return (
    <div style={{ display: "grid", gap: 8, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
      <div style={{ fontSize: 12, color: C.soft }}>Read this aloud (up to 60 s):</div>
      <div style={{ fontSize: 14, lineHeight: 1.5 }}>{narration}</div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {recording
          ? <Button kind="danger" onClick={stop}>Stop ({elapsed.toFixed(0)} s)</Button>
          : <Button onClick={() => void start()}>{clip ? "Record again" : "Start recording"}</Button>}
        <label style={{ fontSize: 12, color: C.soft, cursor: "pointer" }}>
          or upload a file
          <input type="file" accept="audio/*" style={{ display: "none" }} onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) setClip({ blob: f, url: URL.createObjectURL(f) });
          }} />
        </label>
        <Button onClick={() => { stop(); setOpen(false); setClip(null); }}>Close</Button>
      </div>
      {clip && !recording && (
        <div style={{ display: "grid", gap: 8 }}>
          <audio controls src={clip.url} style={{ width: "100%" }} />
          <div>
            <Button kind="primary" disabled={busy} onClick={() => void upload()}>
              {busy ? "Uploading..." : "Use this recording"}
            </Button>
          </div>
        </div>
      )}
      {error && <div style={{ color: C.bad, fontSize: 12 }}>{error}</div>}
    </div>
  );
}

function FinalVideo({ view, act }: { view: View; act: (a: string, b?: unknown) => Promise<void> }) {
  // Signed links change with every update; keep the player's source until the video
  // itself changes (a refinement) or its link stops working.
  const [src, setSrc] = useState(view.video!.play);
  const [round, setRound] = useState(view.videoRound);
  useEffect(() => {
    if (view.videoRound !== round) {
      setRound(view.videoRound);
      setSrc(view.video!.play);
    }
  }, [view.videoRound, view.video, round]);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const shareUrl = view.share && typeof window !== "undefined" ? `${window.location.origin}/s/${view.share.token}` : null;
  const outdated = view.share && view.videoRound !== null && view.share.round !== view.videoRound;
  const run = async (action: string) => {
    setBusy(true);
    try {
      await act(action);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="glass" style={{ ...card, display: "grid", gap: 12 }}>
      <div className="brand" style={{ fontWeight: 800, fontSize: "1.2rem" }}>Your video</div>
      <video key={round ?? 0} controls style={{ width: "100%", borderRadius: 12, background: "#000" }} src={src}
        onError={() => { if (view.video && view.video.play !== src) setSrc(view.video.play); }} />
      <div style={{ display: "flex", gap: 16, alignItems: "center", flexWrap: "wrap" }}>
        <a href={view.video!.download} style={{ color: "#fff", fontSize: 14, fontWeight: 700 }}>Download MP4</a>
        {view.review && <span style={{ color: C.soft, fontSize: 13 }}>Final review {view.review.score}/5{view.review.findings.length ? `: ${view.review.findings.slice(0, 2).join("; ")}` : ""}</span>}
      </div>
      <div style={{ display: "grid", gap: 8, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
        <span style={label}>Share</span>
        {shareUrl ? (
          <>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input readOnly style={{ ...input, flex: 1, minWidth: 260 }} value={shareUrl} onFocus={(e) => e.target.select()} />
              <Button onClick={async () => { await navigator.clipboard.writeText(shareUrl); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
                {copied ? "Copied" : "Copy"}
              </Button>
              <Button kind="danger" disabled={busy} onClick={() => void run("unshare")}>Turn off link</Button>
            </div>
            <div style={{ color: C.soft, fontSize: 12 }}>
              Anyone with the link can watch (no sign-in). Viewed {view.share!.views} time{view.share!.views === 1 ? "" : "s"}.
              {outdated && <> The link shows an earlier version. <a href="#" onClick={(e) => { e.preventDefault(); void run("share"); }} style={{ color: "#fff" }}>Share the latest</a></>}
            </div>
          </>
        ) : (
          <div><Button disabled={busy} onClick={() => void run("share")}>{busy ? "Creating..." : "Create share link"}</Button></div>
        )}
      </div>
    </section>
  );
}

function Refine({ act, hold }: { act: (a: string, b?: unknown) => Promise<void>; hold: number }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <section className="glass" style={{ ...card, display: "grid", gap: 10 }}>
      <div className="brand" style={{ fontWeight: 800, fontSize: "1.2rem" }}>Change something</div>
      <div style={{ color: C.soft, fontSize: 13 }}>
        Only the scenes your change touches are rebuilt.
        {hold > 0 && <> A change holds {hold} credits; you pay its real cost when it is ready and the rest comes back.</>}
      </div>
      <textarea style={{ ...input, minHeight: 64 }} value={text} onChange={(e) => setText(e.target.value)}
        placeholder="e.g. Scene 3 is too fast; and add a final scene with a practice question" />
      {err && <ErrorText text={err} />}
      <div>
        <Button kind="primary" disabled={busy || text.trim().length < 3} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await act("refine", { text });
            setText("");
          } catch (e) {
            setErr(String(e instanceof Error ? e.message : e));
          } finally {
            setBusy(false);
          }
        }}>{busy ? "Sending..." : "Apply change"}</Button>
      </div>
    </section>
  );
}

function Failure({ view }: { view: View }) {
  const failed = view.steps.filter((s) => s.status === "failed" && s.error);
  return (
    <section className="glass" style={{ ...card, color: C.bad, fontSize: 13, display: "grid", gap: 6 }}>
      <div style={{ fontWeight: 700 }}>The run stopped.</div>
      {failed.map((s) => <div key={s.id}>{s.id}: {s.error}</div>)}
    </section>
  );
}

const EVENT_TEXT: Record<string, (e: View["events"][number]) => string> = {
  questions_asked: () => "Asked a question",
  plan_ready: (e) => `Plan ready: ${e.data.scenes} scenes, about ${e.data.seconds} s`,
  supervisor_decision: (e) => `Recovery for ${e.data.scene}: ${(e.data.actions as Array<{ type: string }>).map((a) => a.type.replace("_", " ")).join(", ")}. ${e.data.reason ?? ""}`,
  scene_dropped: (e) => `Scene ${e.data.scene} left out`,
  assembled: (e) => `Video assembled: ${Number(e.data.seconds).toFixed(0)} s`,
  delivered: () => "Delivered",
  refine_planned: (e) => `Change planned: ${e.data.summary}`,
  refine_noop: (e) => `No change made: ${e.data.summary}`,
  stage_changed: (e) => `Stage: ${STAGE_LABEL[String(e.data.stage)] ?? e.data.stage}`,
};

function Activity({ view }: { view: View }) {
  const items = view.events.filter((e) => EVENT_TEXT[e.kind]).slice(-25).reverse();
  if (items.length === 0) return null;
  return (
    <details className="glass" style={{ ...card, fontSize: 13 }}>
      <summary style={{ cursor: "pointer", fontWeight: 700 }}>Activity</summary>
      <div style={{ display: "grid", gap: 6, marginTop: 12, color: C.soft }}>
        {items.map((e) => (
          <div key={e.seq}><span style={{ color: "#555" }}>{new Date(e.at).toLocaleTimeString()}</span> {EVENT_TEXT[e.kind]!(e)}</div>
        ))}
      </div>
    </details>
  );
}
