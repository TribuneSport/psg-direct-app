import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const FOOTBALL_DATA_API_KEY = process.env.FOOTBALL_DATA_API_KEY;
const HIGHLIGHTLY_API_KEY = process.env.HIGHLIGHTLY_API_KEY;
const CRON_SECRET = process.env.CRON_SECRET;
const PSG_ID = "524";
const PSG_NAME = /paris|psg/i;

// Types d'événements qui déclenchent une notification. Retirez-en pour réduire le nombre d'alertes.
const NOTIFY_KINDS = ["start", "goal", "red", "yellow", "substitution", "var", "miss", "half-time", "end"];
const MAX_NOTIFICATIONS_PER_RUN = 6;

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

// Écrit directement une valeur dans le cache (mise à jour forcée).
async function writeCache(key: string, value: any, ttlSeconds: number) {
  const fullKey = `psg:cache:${key}`;
  memoryCache.set(fullKey, { expires: Date.now() + ttlSeconds * 1000, value });

  if (REDIS_URL && REDIS_TOKEN) {
    try {
      await redisCommand(["SET", fullKey, JSON.stringify(value), "EX", ttlSeconds]);
    } catch {
      /* ignoré */
    }
  }
}

function getTeamName(team: any) {
  return team?.name || team?.shortName || team?.tla || "Équipe inconnue";
}

function getScore(match: any) {
  const fullTime = match?.score?.fullTime;

  return {
    home: typeof fullTime?.home === "number" ? fullTime.home : 0,
    away: typeof fullTime?.away === "number" ? fullTime.away : 0,
  };
}

function personName(value: any): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  return value?.name || value?.displayName || "";
}

function eventMinute(event: any): string | null {
  const raw = event?.time ?? event?.minute ?? event?.elapsed;
  if (raw === null || raw === undefined || raw === "") return null;
  const text = String(raw);
  return text.includes("'") ? text : `${text}'`;
}

/* ---------------- Commentaires du match ---------------- */

const PSG_TEAM = /paris[\s-]*saint|\bpsg\b|paris sg/i;

function eventSortKey(event: any): number {
  const n = parseInt(String(event?.time ?? "").replace(/[^0-9]/g, ""), 10);
  return Number.isNaN(n) ? 0 : n;
}

// Commentaires écrits à partir des événements : aucune invention possible.
// Chaque ligne a une clé stable (« key ») qui sert à ne notifier qu'une seule fois.
function buildCommentary(rawEvents: any[], match: any) {
  const psgIsHome = String(match?.homeTeam?.id) === PSG_ID;
  const score = getScore(match);
  const half = match?.score?.halfTime;
  const items: Array<{
    key: string;
    sort: number;
    minute: string;
    icon: string;
    kind: string;
    team: "psg" | "opponent" | "none";
    text: string;
  }> = [
    { key: "start", sort: -1, minute: "0'", icon: "🟢", kind: "start", team: "none", text: "Coup d'envoi du match." },
  ];

  const sorted = [...rawEvents].sort((a, b) => eventSortKey(a) - eventSortKey(b));

  let home = 0;
  let away = 0;

  sorted.forEach((event, index) => {
    const type = String(event?.type ?? event?.event ?? "").toLowerCase();
    const teamName = event?.team?.name || "";
    const isPsg = PSG_TEAM.test(teamName);
    const label = isPsg ? "le PSG" : teamName || "l'équipe";
    const side = isPsg === psgIsHome ? "home" : "away";
    const player = personName(event?.player);
    const minute = eventMinute(event) || "";
    const variant = (eventSortKey(event) + index * 2) % 3;

    const add = (kind: string, icon: string, text: string) =>
      items.push({
        key: `${type}|${eventSortKey(event)}|${player}|${personName(event?.substituted)}`,
        sort: eventSortKey(event),
        minute,
        icon,
        kind,
        team: isPsg ? "psg" : "opponent",
        text,
      });

    if (type.includes("sub")) {
      add("substitution", "🔄", `Changement pour ${label} : ${personName(event?.substituted)} remplace ${player}.`);
      return;
    }

    if (type.includes("var")) {
      add(
        "var",
        "📺",
        type.includes("penalt") ? `La VAR intervient : décision de penalty pour ${label}.` : "La VAR intervient."
      );
      return;
    }

    if (type.includes("miss") && type.includes("penalt")) {
      add("miss", "❌", `Penalty manqué par ${player} (${label}) !`);
      return;
    }

    if (type.includes("red")) {
      add(
        "red",
        "🟥",
        type.includes("yellow")
          ? `Deuxième carton jaune, donc rouge pour ${player} (${label}).`
          : `Carton rouge ! ${player} (${label}) est expulsé.`
      );
      return;
    }

    if (type.includes("yellow")) {
      add("yellow", "🟨", `Carton jaune pour ${player} (${label}).`);
      return;
    }

    const isGoal =
      type === "penalty" ||
      (type.includes("goal") && !type.includes("disallow") && !type.includes("cancel") && !type.includes("miss"));

    if (isGoal) {
      const isOwn = type.includes("own");
      const scoringSide = isOwn ? (side === "home" ? "away" : "home") : side;
      if (scoringSide === "home") home++;
      else away++;

      const scoreText = `Score : ${home}-${away}.`;
      const assist = personName(event?.assist);
      let text: string;

      if (isOwn) {
        text = `Contre son camp de ${player} (${label}) ! ${scoreText}`;
      } else if (type === "penalty") {
        text = `Penalty transformé par ${player} (${label}). ${scoreText}`;
      } else {
        text =
          [
            `BUT pour ${label} ! ${player} trouve le chemin des filets.`,
            `${player} marque pour ${label} !`,
            `Le ballon finit au fond : ${player} (${label}) fait mouche.`,
          ][variant] + `${assist ? ` Passe décisive de ${assist}.` : ""} ${scoreText}`;
      }

      add("goal", "⚽", text);
    }
  });

  // La mi-temps reste affichée tout le reste du match.
  if (typeof half?.home === "number" && typeof half?.away === "number") {
    items.push({
      key: "half-time",
      sort: 45.5,
      minute: "MT",
      icon: "⏸",
      kind: "half-time",
      team: "none",
      text: `Mi-temps : ${half.home}-${half.away}.`,
    });
  }

  if (match.status === "FINISHED") {
    items.push({
      key: "end",
      sort: 999,
      minute: "FIN",
      icon: "🏁",
      kind: "end",
      team: "none",
      text: `Fin du match : ${getTeamName(match.homeTeam)} ${score.home}-${score.away} ${getTeamName(match.awayTeam)}.`,
    });
  }

  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.sort - b.item.sort || a.index - b.index)
    .map(({ item }) => {
      const { sort, ...rest } = item;
      return rest;
    });
}


/* ---------------- Highlightly ---------------- */

async function highlightly(path: string) {
  const response = await fetch(`https://sports.highlightly.net${path}`, {
    headers: { "x-rapidapi-key": HIGHLIGHTLY_API_KEY as string },
    cache: "no-store",
  });

  if (!response.ok) throw new Error(`Highlightly ${response.status}`);
  return response.json();
}

function asList(json: any): any[] {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.data)) return json.data;
  return [];
}

function parisDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/Paris" });
}

// Mêmes clés de cache que /api/live-score : aucune requête en double.
async function findHighlightlyMatchId(match: any): Promise<number | null> {
  return cached<number | null>(
    `hl-match-id:${match.id}`,
    6 * 3600,
    async () => {
      try {
        const json = await highlightly(
          `/football/matches?date=${parisDate(match.utcDate)}&timezone=Europe%2FParis` +
            `&leagueName=${encodeURIComponent(match?.competition?.name || "")}&limit=50`
        );

        const found = asList(json).find(
          (m: any) =>
            PSG_NAME.test(String(m?.homeTeam?.name || "")) ||
            PSG_NAME.test(String(m?.awayTeam?.name || ""))
        );

        return found?.id ?? null;
      } catch {
        return null;
      }
    },
    600
  );
}

/* ---------------- Notifications ---------------- */

async function sendPush(title: string, body: string) {
  const tokens: string[] = (await redisCommand(["SMEMBERS", "psg:push-tokens"])) ?? [];

  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);

    const response = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(
        chunk.map((to) => ({ to, title, body, sound: "default", channelId: "default", priority: "high" }))
      ),
    });

    const json = await response.json().catch(() => null);
    const results = Array.isArray(json?.data) ? json.data : [];

    for (let index = 0; index < results.length; index++) {
      if (results[index]?.details?.error === "DeviceNotRegistered") {
        await redisCommand(["SREM", "psg:push-tokens", chunk[index]]).catch(() => null);
      }
    }
  }

  return tokens.length;
}

function notificationTitle(item: { kind: string; team: string }) {
  switch (item.kind) {
    case "start":
      return "🟢 Coup d'envoi";
    case "goal":
      return item.team === "psg" ? "⚽ BUT du PSG !" : "⚽ But adverse";
    case "red":
      return "🟥 Carton rouge";
    case "yellow":
      return "🟨 Carton jaune";
    case "substitution":
      return "🔄 Changement";
    case "var":
      return "📺 VAR";
    case "miss":
      return "❌ Penalty manqué";
    case "half-time":
      return "⏸ Mi-temps";
    default:
      return "🏁 Match terminé";
  }
}

/* ---------------- Route ---------------- */

type State = { total: number; keys: string[] };

// GET /api/cron/check-score?secret=...   (appelé toutes les minutes par cron-job.org)
export async function GET(request: NextRequest) {
  const secret =
    request.nextUrl.searchParams.get("secret") ||
    request.headers.get("authorization")?.replace("Bearer ", "");

  if (!CRON_SECRET || secret !== CRON_SECRET) {
    return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
  }

  if (!FOOTBALL_DATA_API_KEY) {
    return NextResponse.json({ error: "FOOTBALL_DATA_API_KEY manquante" }, { status: 500 });
  }

  try {
    const now = Date.now();
    const from = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
    const to = new Date(now + 7 * 86400000).toISOString().slice(0, 10);

    // Même clé et même adresse que /api/live-score : un seul appel Football-Data pour tout.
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
    const justFinished = matches
      .filter((m) => m.status === "FINISHED" && now - new Date(m.utcDate).getTime() < 4 * 3600000)
      .sort((a, b) => new Date(b.utcDate).getTime() - new Date(a.utcDate).getTime())[0];

    const match = live || justFinished;

    // Aucun match en cours : rien à surveiller, aucune requête Highlightly.
    if (!match) {
      return NextResponse.json({ ok: true, idle: true });
    }

    const isLive = match.status === "IN_PLAY" || match.status === "PAUSED";
    const stateKey = `psg:push-state:${match.id}`;
    const raw = await redisCommand(["GET", stateKey]);
    const state: State | null = raw ? JSON.parse(raw) : null;

    const score = getScore(match);
    const total = score.home + score.away;

    /* 1) Événements Highlightly (partagés avec /api/live-score) */
    let events: any[] = [];
    let hasEvents = false;

    if (HIGHLIGHTLY_API_KEY) {
      const id = await findHighlightlyMatchId(match);

      if (id) {
        // Football-Data signale un but avant Highlightly : on force la mise à jour des événements.
        if (state && total > state.total) {
          try {
            await writeCache(`hl-events:${id}`, await highlightly(`/football/events/${id}`), 90);
          } catch {
            /* on réessaiera à la minute suivante */
          }
        }

        const json = await cached<any>(
          `hl-events:${id}`,
          isLive ? (match.status === "PAUSED" ? 300 : 90) : 86400,
          async () => {
            try {
              return await highlightly(`/football/events/${id}`);
            } catch {
              return null;
            }
          },
          300
        );

        if (json) {
          events = asList(json);
          hasEvents = true;
        }
      }
    }

    const items = buildCommentary(events, match);
    const known = new Set(state?.keys ?? []);
    let toNotify = items.filter((item) => !known.has(item.key));
    const sent: string[] = [];

    /* 2) Première exécution pour ce match : on ne rejoue pas le passé */
    const kickoffAgeMinutes = (now - new Date(match.utcDate).getTime()) / 60000;
    if (!state && (kickoffAgeMinutes > 4 || !isLive)) {
      toNotify = [];
    }

    /* 3) Repli : sans événements, on prévient au moins des buts d'après Football-Data */
    if (!hasEvents && state && total > state.total) {
      await sendPush("⚽ BUT !", `${getTeamName(match.homeTeam)} ${score.home}-${score.away} ${getTeamName(match.awayTeam)}`);
      sent.push("goal (score seul)");
    }

    for (const item of toNotify
      .filter((i) => NOTIFY_KINDS.includes(i.kind) && (hasEvents || i.kind === "start" || i.kind === "half-time" || i.kind === "end"))
      .slice(0, MAX_NOTIFICATIONS_PER_RUN)) {
      const body =
        item.kind === "start"
          ? `${getTeamName(match.homeTeam)} - ${getTeamName(match.awayTeam)}`
          : `${item.minute} ${item.text}`;

      await sendPush(notificationTitle(item), body);
      sent.push(`${item.kind} ${item.minute}`);
    }

    await redisCommand([
      "SET",
      stateKey,
      JSON.stringify({ total, keys: items.map((i) => i.key) } as State),
      "EX",
      172800,
    ]);

    /* 4) Mi-temps et fin de match : prépare les statistiques et les « temps forts » (mis en cache) */
    const justOver = match.status === "FINISHED" && now - new Date(match.utcDate).getTime() < 3 * 3600000;

    if (match.status === "PAUSED" || justOver) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        await fetch(new URL("/api/match-center", request.nextUrl.origin), { signal: controller.signal });
        clearTimeout(timer);
      } catch {
        /* sans importance : l'appli relancera la demande */
      }
    }

    return NextResponse.json({
      ok: true,
      status: match.status,
      score: `${score.home}-${score.away}`,
      events: hasEvents,
      sent,
    });
  } catch (error: any) {
    console.error("Check score error:", error);
    return NextResponse.json({ ok: false, error: String(error?.message || error) }, { status: 500 });
  }
}
