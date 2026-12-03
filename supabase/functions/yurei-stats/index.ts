import { createClient } from "npm:@supabase/supabase-js@2.110.8";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, "Content-Type": "application/json" },
});
const faceitBase = "https://open.faceit.com/data/v4";
const leetifyBase = "https://api-public.cs-prod.leetify.com";

function firstKey(raw: string | undefined, prefix: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.values(parsed).find((value) => typeof value === "string" && value.startsWith(prefix)) as string | undefined;
  } catch { return raw.startsWith(prefix) ? raw : undefined; }
}

async function upstream(url: string, key: string) {
  const cleanKey = key.trim().replace(/^Bearer\s+/i, "");
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${cleanKey}`,
  };
  if (new URL(url).hostname === new URL(leetifyBase).hostname) {
    // Leetify accepts either Authorization or _leetify_key. Send one credential
    // header so whitespace or a pasted "Bearer " prefix cannot corrupt it.
    delete headers.Authorization;
    headers._leetify_key = cleanKey;
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const raw = await response.text();
  let body: any;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  if (!response.ok) {
    const provider = new URL(url).hostname === "open.faceit.com" ? "FACEIT" : "Leetify";
    let detail = "";
    detail = typeof body?.message === "string" ? body.message :
      Array.isArray(body?.errors) ? body.errors.map((item: { message?: string }) => item?.message).filter(Boolean).join("; ") :
      typeof body?.error === "string" ? body.error : "";
    throw new Error(`${provider} API HTTP ${response.status}${detail ? ` — ${detail.slice(0, 240)}` : ""}`);
  }
  if (body && typeof body === "object" && typeof body.error === "string") {
    throw new Error(body.error.slice(0, 240));
  }
  return body;
}

async function leetifyProfile(steamId64: string, key: string) {
  const cleanId = String(steamId64 || "").trim();
  if (!/^[0-9]{17}$/.test(cleanId)) throw new Error("SteamID64 Leetify manquant ou invalide pour ce joueur.");
  return await leetifyRequest("/v3/profile", cleanId, key);
}

async function leetifyMatches(steamId64: string, key: string) {
  const cleanId = String(steamId64 || "").trim();
  if (!/^[0-9]{17}$/.test(cleanId)) throw new Error("SteamID64 Leetify manquant ou invalide pour ce joueur.");
  return await leetifyRequest("/v3/profile/matches", cleanId, key, { limit: "10" });
}

function matchRows(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const key of ["matches", "recent_matches", "items", "results", "data"]) {
    const rows = value[key];
    if (Array.isArray(rows)) return rows;
    if (rows && typeof rows === "object") {
      const nested = matchRows(rows);
      if (nested.length) return nested;
    }
  }
  return [];
}

async function leetifyRequest(path: string, steamId64: string, key: string, extra: Record<string, string> = {}) {
  const makeUrl = (identifier: string) => `${leetifyBase}${path}?${new URLSearchParams({ ...extra, [identifier]: steamId64 })}`;
  try {
    return await upstream(makeUrl("steam64_id"), key);
  } catch (error) {
    // The current Leetify API accepts both its Steam64 identifier and generic
    // `id`; retry the alias only for the API's explicit missing-identifier error.
    // This avoids masking authentication, privacy, or rate-limit failures.
    if (!(error instanceof Error) || !/at least one identifier must be provided/i.test(error.message)) throw error;
    return await upstream(makeUrl("id"), key);
  }
}

async function checkProfiles(faceitKey: string, leetifyKey: string, nickname: string, steamId64: string) {
  const faceitUrl = `${faceitBase}/players?${new URLSearchParams({ nickname, game: "cs2" })}`;
  const [faceitResult, leetifyResult] = await Promise.allSettled([
    upstream(faceitUrl, faceitKey),
    leetifyProfile(steamId64, leetifyKey),
  ]);
  const failures: string[] = [];
  if (faceitResult.status === "rejected") failures.push(faceitResult.reason instanceof Error ? faceitResult.reason.message : "FACEIT API indisponible");
  if (leetifyResult.status === "rejected") failures.push(leetifyResult.reason instanceof Error ? leetifyResult.reason.message : "Leetify API indisponible");
  if (failures.length) throw new Error(failures.join(" · "));
  const faceit = faceitResult.value;
  const leetify = leetifyResult.value;
  if (!faceit?.player_id) throw new Error("FACEIT ne renvoie aucun profil CS2 pour ce pseudo.");
  if (!leetify || typeof leetify !== "object") throw new Error("Leetify ne renvoie aucun profil pour ce SteamID64.");
  return { faceit, leetify };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Méthode invalide" }, 405);
  const authorization = req.headers.get("Authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Connexion requise" }, 401);

  const url = Deno.env.get("SUPABASE_URL");
  const publishable = firstKey(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS"), "sb_publishable_") || Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = firstKey(Deno.env.get("SUPABASE_SECRET_KEYS"), "sb_secret_") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !publishable || !serviceKey) return json({ error: "Configuration serveur Supabase incomplète" }, 500);

  const caller = createClient(url, publishable, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: userData, error: userError } = await caller.auth.getUser(token);
  if (userError || !userData.user) return json({ error: "Session invalide" }, 401);
  const userId = userData.user.id;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: member, error: memberError } = await admin.from("team_members")
    .select("team_id,player_id,role").eq("user_id", userId).maybeSingle();
  if (memberError || !member) return json({ error: "Compte Yurei non activé" }, 403);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "JSON invalide" }, 400); }
  const action = body.action;
  if (action === "validate-setup" && member.role !== "admin") return json({ error: "Réservé à l’administrateur" }, 403);

  let faceitKey: string;
  let leetifyKey: string;
  if (action === "validate-setup") {
    faceitKey = String(body.faceitApiKey || "").trim();
    leetifyKey = String(body.leetifyApiKey || "").trim();
  } else {
    const { data: keys, error: keyError } = await admin.rpc("edge_get_team_api_keys", { target_team_id: member.team_id });
    if (keyError || !keys?.[0]?.faceit_api_key || !keys?.[0]?.leetify_api_key) {
      return json({ error: "Les clés FACEIT et Leetify de l’équipe ne sont pas configurées." }, 409);
    }
    faceitKey = keys[0].faceit_api_key;
    leetifyKey = keys[0].leetify_api_key;
  }

  try {
    if (action === "validate-setup" || action === "validate-profile") {
      const nickname = String(body.faceitNickname || "").trim();
      const steamId64 = String(body.steamId64 || "").trim();
      if (!nickname || !/^[0-9]{17}$/.test(steamId64)) return json({ error: "Pseudo FACEIT ou SteamID64 invalide." }, 400);
      await checkProfiles(faceitKey, leetifyKey, nickname, steamId64);
      return json({ ok: true });
    }

    if (action === "match") {
      const source = String(body.source || "").toUpperCase();
      const id = String(body.id || "");
      if (!id || id.length > 128 || !["FACEIT", "CS2", "LEETIFY"].includes(source)) return json({ error: "Match invalide" }, 400);
      const safeId = encodeURIComponent(id);
      if (source === "FACEIT") {
        const [details, stats] = await Promise.all([
          upstream(`${faceitBase}/matches/${safeId}`, faceitKey),
          upstream(`${faceitBase}/matches/${safeId}/stats`, faceitKey),
        ]);
        return json({ details, stats });
      }
      let details: any = null;
      let primaryError: unknown = null;
      try {
        details = await upstream(`${leetifyBase}/v2/matches/${safeId}`, leetifyKey);
      } catch (error) {
        primaryError = error;
      }
      const dataSource = String(body.dataSource || "").trim().toLowerCase();
      const dataSourceId = String(body.dataSourceId || "").trim();
      const hasPlayerStats = (value: any) => Array.isArray(value?.stats)
        ? value.stats.length > 0
        : Array.isArray(value?.stats?.players) && value.stats.players.length > 0;
      // Some Leetify history entries carry a source-specific ID instead of the
      // match UUID expected by /v2/matches/{gameId}. Retry via its documented
      // data-source lookup when that UUID lookup fails or has no player rows.
      if (dataSource && dataSourceId && dataSource.length <= 64 && dataSourceId.length <= 128 &&
          /^[a-z0-9_-]+$/.test(dataSource) && (primaryError || !hasPlayerStats(details))) {
        try {
          const bySource = await upstream(`${leetifyBase}/v2/matches/${encodeURIComponent(dataSource)}/${encodeURIComponent(dataSourceId)}`, leetifyKey);
          if (hasPlayerStats(bySource) || !details) details = bySource;
        } catch (error) {
          if (!details) throw error;
        }
      }
      if (!details && primaryError) throw primaryError;
      return json({ details });
    }

    if (action !== "team") return json({ error: "Action inconnue" }, 400);
    const [{ data: profiles, error: profilesError }, { data: roster, error: rosterError }] = await Promise.all([
      admin.from("player_integrations").select("player_id,faceit_nickname,steam_id64").eq("team_id", member.team_id),
      admin.from("team_members").select("player_id,display_name,player_role").eq("team_id", member.team_id),
    ]);
    if (profilesError || rosterError) return json({ error: "Impossible de lire les profils de l’équipe" }, 500);
    const results = await Promise.all((profiles || []).map(async (profile) => {
      const [faceit, leetify] = await Promise.all([
        (async () => {
          try {
            const faceitProfile = await upstream(faceitBase + "/players?" + new URLSearchParams({ nickname: profile.faceit_nickname, game: "cs2" }), faceitKey);
            const faceitId = encodeURIComponent(faceitProfile.player_id);
            const [stats, history] = await Promise.all([
              upstream(faceitBase + "/players/" + faceitId + "/stats/cs2", faceitKey),
              upstream(faceitBase + "/players/" + faceitId + "/history?" + new URLSearchParams({ game: "cs2", limit: "10" }), faceitKey),
            ]);
            // Per-map `segments` are not displayed by the app and make up most of
            // the stats payload; drop them to keep the `team` response small.
            const { segments: _segments, ...slimStats } = (stats && typeof stats === "object") ? stats : {} as any;
            return { profile: faceitProfile, stats: slimStats, history };
          } catch (error) {
            return { error: error instanceof Error ? error.message : "FACEIT API indisponible" };
          }
        })(),
        (async () => {
          // The public v3 API expects steamId. Fetch profile and match history
          // independently so a history error never hides valid profile stats.
          const steamId = profile.steam_id64;
          const [profileResult, matchesResult] = await Promise.allSettled([
            leetifyProfile(steamId, leetifyKey),
            leetifyMatches(steamId, leetifyKey),
          ]);
          if (profileResult.status === "rejected") {
            return { error: profileResult.reason instanceof Error ? profileResult.reason.message : "Leetify API indisponible" };
          }
          const profileData = profileResult.value;
          const matchesPayload = matchesResult.status === "fulfilled" ? matchesResult.value : null;
          // The history endpoint may return an empty list while the profile
          // already contains recent_matches. Prefer the non-empty source.
          const matches = matchRows(matchesPayload);
          const profileMatches = matchRows(profileData?.recent_matches);
          // recent_matches is returned once, as `matches`; the app never reads it
          // from the profile, so do not send the same rows twice.
          const slimProfile = (profileData && typeof profileData === "object")
            ? (({ recent_matches: _recent, ...rest }) => rest)(profileData)
            : profileData;
          return {
            profile: slimProfile,
            matches: matches.length ? matches : profileMatches,
            matchesError: matchesResult.status === "rejected"
              ? matchesResult.reason instanceof Error ? matchesResult.reason.message : "Historique Leetify indisponible"
              : null,
          };
        })(),
      ]);
      return [profile.player_id, { faceit, leetify }];
    }));
    return json({ players: Object.fromEntries(results), roster, fetchedAt: Math.floor(Date.now() / 1000) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "API inaccessible";
    return json({ error: message }, 502);
  }
});

