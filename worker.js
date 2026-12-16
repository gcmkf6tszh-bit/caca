const CHANNEL_ID = "-1001683046425";
const MAX_AUTH_AGE_SECONDS = 24 * 60 * 60;
const FUTURE_CLOCK_TOLERANCE_SECONDS = 60;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "vary": "Origin"
    }
  });
}

async function hmacSha256(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyTelegramInitData(initData, botToken) {
  if (!initData || initData.length > 8192) {
    return { ok: false, reason: "missing_or_oversized_init_data" };
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
    return { ok: false, reason: "invalid_hash" };
  }

  params.delete("hash");
  const entries = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([key, value]) => key + "=" + value).join("\n");

  const encoder = new TextEncoder();
  const secretKey = await hmacSha256(encoder.encode("WebAppData"), encoder.encode(botToken));
  const calculatedHash = toHex(await hmacSha256(secretKey, encoder.encode(dataCheckString)));
  if (!safeEqual(calculatedHash, receivedHash.toLowerCase())) {
    return { ok: false, reason: "signature_mismatch" };
  }

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(authDate) || authDate > now + FUTURE_CLOCK_TOLERANCE_SECONDS ||
      now - authDate > MAX_AUTH_AGE_SECONDS) {
    return { ok: false, reason: "auth_date_expired" };
  }

  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch {
    return { ok: false, reason: "invalid_user" };
  }
  if (!user || !Number.isSafeInteger(user.id)) {
    return { ok: false, reason: "invalid_user" };
  }
  return { ok: true, user, authDate };
}

async function checkChannelMembership(userId, botToken) {
  const url = "https://api.telegram.org/bot" + botToken + "/getChatMember";
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHANNEL_ID, user_id: userId })
  });
  let result;
  try { result = await response.json(); } catch {
    throw new Error("telegram_invalid_response_http_" + response.status);
  }
  if (!response.ok) throw new Error("telegram_http_" + response.status);
  if (!result.ok || !result.result) {
    const code = Number.isInteger(result.error_code) ? result.error_code : "unknown";
    throw new Error("telegram_api_" + code);
  }

  const member = result.result;
  const isMember = ["creator", "administrator", "member"].includes(member.status) ||
    (member.status === "restricted" && member.is_member === true);
  return { isMember, status: member.status };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
        "vary": "Origin"
      }
    });
  }
  if (url.pathname === "/api/health" && request.method === "GET") {
    return json({ ok: true, service: "cabot-api", stage: "telegram-auth" });
  }
  if (url.pathname !== "/api/auth") return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!env.BOT_TOKEN) return json({ error: "server_not_configured", diagnostic: "server_not_configured" }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
  let verified;
  try {
    verified = await verifyTelegramInitData(body?.initData, env.BOT_TOKEN);
  } catch {
    return json({ error: "auth_verification_failed", diagnostic: "telegram_auth_verification_failed" }, 500);
  }
  if (!verified.ok) return json({ error: "unauthorized", reason: verified.reason }, 401);

  try {
    const membership = await checkChannelMembership(verified.user.id, env.BOT_TOKEN);
    if (!membership.isMember) return json({ error: "channel_subscription_required" }, 403);
    return json({
      ok: true,
      user: {
        id: verified.user.id,
        first_name: verified.user.first_name || "",
        last_name: verified.user.last_name || "",
        username: verified.user.username || null,
        photo_url: verified.user.photo_url || null
      }
    });
  } catch (error) {
    const diagnostic = typeof error?.message === "string" &&
      /^telegram_(?:http_\d+|api_\d+|invalid_response_http_\d+)$/.test(error.message)
      ? error.message
      : "telegram_request_failed";
    return json({ error: "membership_check_unavailable", diagnostic }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  }
};
