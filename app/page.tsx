"use client";

import { useCallback, useEffect, useState } from "react";

type Comment = { id: string; minute: string; headline?: string; text: string; polished?: boolean };

const STARTERS = [
  "Tir cadré de",
  "Arrêt de",
  "Occasion pour",
  "Poteau de",
  "Tir non cadré de",
  "Corner pour",
  "Faute de",
  "Hors-jeu de",
];

const PSG_NAME = /paris|psg/i;

export default function LiveAdminPage() {
  const [match, setMatch] = useState<any>(null);
  const [score, setScore] = useState<any>(null);
  const [comments, setComments] = useState<Comment[]>([]);
  const [players, setPlayers] = useState<{ psg: string[]; other: string[] }>({ psg: [], other: [] });
  const [minute, setMinute] = useState("");
  const [text, setText] = useState("");
  const [polish, setPolish] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    try {
      const [scoreRes, commentsRes] = await Promise.all([
        fetch("/api/live-score", { cache: "no-store" }),
        fetch("/admin/live/comments", { cache: "no-store" }),
      ]);

      const scoreJson = await scoreRes.json();
      setScore(scoreJson?.liveScore ?? null);

      const commentsJson = await commentsRes.json();
      setMatch(commentsJson?.match ?? null);
      setComments(Array.isArray(commentsJson?.comments) ? commentsJson.comments : []);
    } catch {
      /* on réessaie au prochain tour */
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(load, 20000);
    return () => clearInterval(timer);
  }, [load]);

  // Joueurs sous forme de boutons (pour écrire plus vite sur téléphone).
  useEffect(() => {
    fetch("/api/match-center", { cache: "no-store" })
      .then((r) => r.json())
      .then((json) => {
        const data = json?.matchCenter;
        if (!data?.lineups) return;

        const names = (side: any) =>
          side
            ? [...(side.starters ?? []), ...(side.substitutes ?? [])].map((p: any) => String(p.name))
            : [];

        const homeIsPsg = PSG_NAME.test(String(data.homeTeam || ""));
        setPlayers({
          psg: names(homeIsPsg ? data.lineups.home : data.lineups.away),
          other: names(homeIsPsg ? data.lineups.away : data.lineups.home),
        });
      })
      .catch(() => {});
  }, []);

  function currentMinute() {
    const digits = String(score?.minute ?? "").match(/\d+/);
    if (digits) setMinute(digits[0]);
  }

  function add(piece: string) {
    setText((previous) => (previous ? `${previous.trimEnd()} ${piece}` : piece));
  }

  async function send() {
    setBusy(true);
    setMessage("");

    try {
      const response = await fetch("/admin/live/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ minute, text, polish }),
      });
      const json = await response.json();

      if (!response.ok) {
        setMessage(json?.error || "Erreur lors de l'envoi.");
      } else {
        setText("");
        setMessage(json?.comment?.polished ? "Publié (reformulé par l'IA)." : "Publié.");
        await load();
      }
    } catch {
      setMessage("Connexion impossible. Réessayez.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!confirm("Supprimer ce commentaire ?")) return;
    await fetch(`/admin/live/comments?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    await load();
  }

  const chip = {
    border: "1px solid #c8cdd8",
    borderRadius: 999,
    padding: "8px 12px",
    background: "#fff",
    fontSize: 14,
    cursor: "pointer",
  } as const;

  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: 16, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 22, marginBottom: 4 }}>Direct du match</h1>

      {match ? (
        <p style={{ marginTop: 0, color: "#444" }}>
          {match.home} - {match.away}
          {score ? ` · ${score.homeScore}-${score.awayScore}` : ""}
          {score?.minute ? ` · ${score.minute}` : ""}
        </p>
      ) : (
        <p style={{ color: "#b00020" }}>Aucun match du PSG en cours ou imminent : la saisie est fermée.</p>
      )}

      <section style={{ border: "1px solid #dde1ea", borderRadius: 12, padding: 12, marginBottom: 20 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
          <label style={{ fontWeight: 700 }}>Minute</label>
          <input
            value={minute}
            onChange={(e) => setMinute(e.target.value)}
            inputMode="numeric"
            placeholder="67 ou 90+2"
            style={{ width: 110, fontSize: 18, padding: 8 }}
          />
          <button type="button" onClick={currentMinute} style={chip}>
            Minute actuelle
          </button>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
          {STARTERS.map((starter) => (
            <button key={starter} type="button" style={chip} onClick={() => add(starter)}>
              {starter}
            </button>
          ))}
        </div>

        {players.psg.length > 0 && (
          <details style={{ marginBottom: 8 }}>
            <summary style={{ fontWeight: 700, cursor: "pointer" }}>Joueurs du PSG</summary>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {players.psg.map((name) => (
                <button key={name} type="button" style={chip} onClick={() => add(name)}>
                  {name}
                </button>
              ))}
            </div>
          </details>
        )}

        {players.other.length > 0 && (
          <details style={{ marginBottom: 10 }}>
            <summary style={{ fontWeight: 700, cursor: "pointer" }}>Joueurs adverses</summary>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {players.other.map((name) => (
                <button key={name} type="button" style={chip} onClick={() => add(name)}>
                  {name}
                </button>
              ))}
            </div>
          </details>
        )}

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          maxLength={400}
          placeholder="Ce que vous voyez : « Tir cadré de Dembélé, arrêt du gardien »"
          style={{ width: "100%", fontSize: 16, padding: 10, boxSizing: "border-box" }}
        />

        <label style={{ display: "flex", gap: 8, alignItems: "center", margin: "10px 0" }}>
          <input type="checkbox" checked={polish} onChange={(e) => setPolish(e.target.checked)} />
          Reformuler avec l'IA (elle n'ajoute aucune information)
        </label>

        <button
          type="button"
          onClick={send}
          disabled={busy || !match || !text.trim() || !minute.trim()}
          style={{
            width: "100%",
            padding: 14,
            fontSize: 17,
            fontWeight: 800,
            color: "#fff",
            background: busy || !match ? "#9aa0a8" : "#E30613",
            border: "none",
            borderRadius: 10,
            cursor: "pointer",
          }}
        >
          {busy ? "Envoi…" : "Publier dans l'appli"}
        </button>

        {message && <p style={{ marginBottom: 0 }}>{message}</p>}
      </section>

      <h2 style={{ fontSize: 18 }}>Commentaires publiés</h2>
      {comments.length === 0 && <p style={{ color: "#666" }}>Aucun commentaire pour ce match.</p>}

      {comments.map((comment) => (
        <div key={comment.id} style={{ borderBottom: "1px solid #e6e8ef", padding: "10px 0" }}>
          <strong>{comment.minute}</strong> {comment.headline ? <strong>— {comment.headline}</strong> : null}
          <div>{comment.text}</div>
          <button
            type="button"
            onClick={() => remove(comment.id)}
            style={{ marginTop: 6, fontSize: 13, color: "#b00020", background: "none", border: "none", cursor: "pointer", padding: 0 }}
          >
            Supprimer
          </button>
        </div>
      ))}
    </main>
  );
}
