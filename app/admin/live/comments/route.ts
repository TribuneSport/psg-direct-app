import { NextRequest, NextResponse } from "next/server";

// Cette route est protégée par le mot de passe du backoffice (middleware : /admin/*).
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const FOOTBALL_DATA_API_KEY = process.env.FOOTBALL_DATA_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const PSG_ID = "524";
const GEMINI_MODELS = ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"];
const MAX_COMMENTS_PER_MATCH = 80;

/* ---------------- Cache partagé (Upstash Redis + mémoire) ----------------
   Évite de dépasser les quotas des API gratuites : un seul appel externe
   sert tous les téléphones pendant la durée indiquée. */

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const memoryCache = new Map<string, { expires: number; value: any }>();

async function redisCommand(command: (string | number)[]) {
  const response = await fetch(REDIS_URL as string, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  const json = await response.json();
  if (json?.error) throw new Error(json.error);
  return json?.result;
}

async function cached<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
  nullTtlSeconds = 60
): Promise<T> {
  const fullKey = `psg:cache:${key}`;
  const now = Date.now();

  const inMemory = memoryCache.get(fullKey);
  if (inMemory && inMemory.expires > now) {
    return inMemory.value as T;
  }

  if (REDIS_URL && REDIS_TOKEN) {
    try {
      const raw = await redisCommand(["GET", fullKey]);
      if (raw) {
        const value = JSON.parse(raw);
        memoryCache.set(fullKey, { expires: now + 10_000, value });
        return value as T;
      }
    } catch {
      /* Redis indisponible : on continue sans cache partagé */
    }
  }

  const value = await loader();
  // Un échec (null) est gardé moins longtemps, pour réessayer sans gaspiller les quotas.
  const ttl = value === null ? Math.min(ttlSeconds, nullTtlSeconds) : ttlSeconds;

  memoryCache.set(fullKey, { expires: now + ttl * 1000, value });

  if (REDIS_URL && REDIS_TOKEN) {
    try {
      await redisCommand(["SET", fullKey, JSON.stringify(value), "EX", ttl]);
    } catch {
      /* ignoré */
    }
  }

  return value;
}

/* ---------------- Match concerné ---------------- */

async function currentMatch() {
  const now = Date.now();
  const from = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
  const to = new Date(now + 7 * 86400000).toISOString().slice(0, 10);

  // Même clé de cache que /api/live-score.
  const data = await cached<any>("fd-psg-matches", 20, async () => {
    const response = await fetch(
      `https://api.football-data.org/v4/teams/${PSG_ID}/matches?dateFrom=${from}&dateTo=${to}&limit=20`,
      { headers: { "X-Auth-Token": FOOTBALL_DATA_API_KEY as string }, cache: "no-store" }
    );

    if (!response.ok) throw new Error(`Football-Data ${response.status}`);
    return response.json();
  });

  const matches: any[] = Array.isArray(data?.matches) ? data.matches : [];

  const live = matches.find((m) => m.status === "IN_PLAY" || m.status === "PAUSED");
  const soon = matches
    .filter(
      (m) =>
        (m.status === "SCHEDULED" || m.status === "TIMED") &&
        new Date(m.utcDate).getTime() - now < 3 * 3600000
    )
    .sort((a, b) => new Date(a.utcDate).getTime() - new Date(b.utcDate).getTime())[0];
  const justFinished = matches
    .filter((m) => m.status === "FINISHED" && now - new Date(m.utcDate).getTime() < 4 * 3600000)
    .sort((a, b) => new Date(b.utcDate).getTime() - new Date(a.utcDate).getTime())[0];

  return live || soon || justFinished || null;
}

/* ---------------- Reformulation par l'IA (sans rien ajouter) ---------------- */

async function polishNote(note: string, minute: string, match: any) {
  if (!GEMINI_API_KEY) return null;

  const prompt = `Tu aides à rédiger un direct de match de football en français.
Un commentateur a noté une action. Reformule-la en un TITRE très court (6 mots maximum, sans emoji, sans point final) et une ou deux phrases claires.

RÈGLES STRICTES :
- N'ajoute AUCUNE information absente de la note : pas de geste, pas de pied, pas de zone du terrain, pas de score, pas de minute, pas de nom qui ne figure pas dans la note.
- Garde les noms exacts et ne change pas le sens.
- Style de direct, vivant mais factuel.

Match : ${match?.homeTeam?.shortName || match?.homeTeam?.name} - ${match?.awayTeam?.shortName || match?.awayTeam?.name}
Minute : ${minute}
Note du commentateur : ${JSON.stringify(note)}

Réponds UNIQUEMENT avec un JSON : {"headline": "...", "text": "..."}`;

  for (const model of GEMINI_MODELS) {
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
          }),
        }
      );

      if (!response.ok) {
        if (response.status === 429) return null;
        continue;
      }

      const json = await response.json();
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const parsed = JSON.parse(text.replace(/```json|```/g, "").trim());

      if (parsed?.headline && parsed?.text) {
        return { headline: String(parsed.headline).trim(), text: String(parsed.text).trim() };
      }
    } catch {
      /* modèle suivant */
    }
  }

  return null;
}

function normalizeMinute(value: unknown): string | null {
  const match = String(value ?? "").trim().match(/^(\d{1,3})(?:\s*\+\s*(\d{1,2}))?['’]?$/);
  if (!match) return null;
  return match[2] ? `${match[1]}+${match[2]}'` : `${match[1]}'`;
}

const listKey = (matchId: number) => `psg:live-comments:${matchId}`;
const cacheKey = (matchId: number) => `psg:cache:manual:${matchId}`;

/* ---------------- Routes ---------------- */

// GET /admin/live/comments : commentaires du match en cours
export async function GET() {
  try {
    const match = await currentMatch();
    if (!match) return NextResponse.json({ match: null, comments: [] });

    const rows: string[] = (await redisCommand(["LRANGE", listKey(match.id), 0, -1])) ?? [];

    return NextResponse.json({
      match: {
        id: match.id,
        home: match.homeTeam?.shortName || match.homeTeam?.name,
        away: match.awayTeam?.shortName || match.awayTeam?.name,
        status: match.status,
      },
      comments: rows.map((r) => JSON.parse(r)).reverse(),
    });
  } catch (error: any) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 });
  }
}

// POST /admin/live/comments  { minute, text, polish }
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const note = String(body?.text ?? "").trim();
    const minute = normalizeMinute(body?.minute);

    if (!note || note.length > 400) {
      return NextResponse.json({ error: "Texte vide ou trop long (400 caractères maximum)." }, { status: 400 });
    }
    if (!minute) {
      return NextResponse.json({ error: "Minute invalide (exemples : 67 ou 90+2)." }, { status: 400 });
    }

    const match = await currentMatch();
    if (!match) {
      return NextResponse.json({ error: "Aucun match du PSG en cours ou imminent." }, { status: 400 });
    }

    const count = Number((await redisCommand(["LLEN", listKey(match.id)])) ?? 0);
    if (count >= MAX_COMMENTS_PER_MATCH) {
      return NextResponse.json({ error: "Limite de commentaires atteinte pour ce match." }, { status: 400 });
    }

    const polished = body?.polish ? await polishNote(note, minute, match) : null;

    const comment = {
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      minute,
      headline: polished?.headline ?? "",
      text: polished?.text ?? note,
      polished: Boolean(polished),
      createdAt: new Date().toISOString(),
    };

    await redisCommand(["RPUSH", listKey(match.id), JSON.stringify(comment)]);
    await redisCommand(["EXPIRE", listKey(match.id), 3 * 86400]);
    await redisCommand(["DEL", cacheKey(match.id)]); // l'appli voit le commentaire tout de suite

    return NextResponse.json({ ok: true, comment });
  } catch (error: any) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 });
  }
}

// DELETE /admin/live/comments?id=...
export async function DELETE(request: NextRequest) {
  try {
    const id = request.nextUrl.searchParams.get("id");
    const match = await currentMatch();

    if (!id || !match) {
      return NextResponse.json({ error: "Identifiant ou match introuvable." }, { status: 400 });
    }

    const rows: string[] = (await redisCommand(["LRANGE", listKey(match.id), 0, -1])) ?? [];
    const target = rows.find((r) => {
      try {
        return JSON.parse(r).id === id;
      } catch {
        return false;
      }
    });

    if (target) {
      await redisCommand(["LREM", listKey(match.id), 1, target]);
      await redisCommand(["DEL", cacheKey(match.id)]);
    }

    return NextResponse.json({ ok: true });
  } catch (error: any) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 });
  }
}
