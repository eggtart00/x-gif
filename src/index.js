/**
 * X GIF Downloader — Cloudflare Worker backend
 *
 * Routes:
 *   GET /api/health                       → { ok: true }
 *   GET /api/tweet?url=<tweet url or id>  → normalized tweet + downloadable media list
 *   GET /api/download?u=<media url>&name=<filename>[&inline=1]
 *                                         → streams the media from X's CDN as an attachment
 *
 * No API keys required: tweet data comes from X's public syndication endpoint.
 * The download endpoint is restricted to X's media CDN hosts so it cannot be abused as an open proxy.
 * Pure Web-standard JS, no dependencies — runs on Cloudflare Workers and on Node 18+ (see scripts/dev.mjs).
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const ALLOWED_HOSTS = new Set(["video.twimg.com", "pbs.twimg.com"]);

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range, Content-Type",
  "access-control-expose-headers":
    "Content-Length, Content-Range, Content-Disposition, Accept-Ranges",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function fail(status, error, message, extra) {
  return json({ error, message, ...(extra || {}) }, status);
}

/** Extract a numeric tweet id from a raw id or any x.com / twitter.com status URL. */
export function extractTweetId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^\d{1,25}$/.test(s)) return s;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!/^(?:[\w-]+\.)*(?:x|twitter)\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const i = parts.findIndex((p) => p === "status" || p === "statuses");
  const id = i >= 0 ? parts[i + 1] : null;
  return id && /^\d{1,25}$/.test(id) ? id : null;
}

function normalizeTweet(raw, id) {
  const handle = raw.user.screen_name;
  const items = [];

  for (const m of Array.isArray(raw.mediaDetails) ? raw.mediaDetails : []) {
    const width = m.original_info?.width || m.sizes?.large?.w || null;
    const height = m.original_info?.height || m.sizes?.large?.h || null;

    if (m.type === "animated_gif" || m.type === "video") {
      const variants = (m.video_info?.variants || [])
        .filter((v) => v && v.content_type === "video/mp4" && typeof v.url === "string")
        .map((v) => ({ url: v.url, bitrate: Number(v.bitrate) || 0, contentType: "video/mp4" }))
        .sort((a, b) => b.bitrate - a.bitrate);
      if (!variants.length) continue;
      items.push({
        type: m.type === "animated_gif" ? "gif" : "video",
        thumbnail: m.media_url_https || null,
        width,
        height,
        durationMs: m.video_info?.duration_millis ?? null,
        variants,
      });
    } else if (m.type === "photo" && m.media_url_https) {
      items.push({
        type: "photo",
        thumbnail: m.media_url_https,
        url: `${m.media_url_https}?name=orig`,
        width,
        height,
        variants: [],
      });
    }
  }

  return {
    tweet: {
      id: raw.id_str || id,
      url: `https://x.com/${handle}/status/${raw.id_str || id}`,
      text: raw.text || "",
      createdAt: raw.created_at || null,
      author: {
        name: raw.user.name || handle,
        handle,
        avatar: (raw.user.profile_image_url_https || "").replace("_normal.", "_200x200."),
        verified: !!(raw.user.verified || raw.user.is_blue_verified),
      },
    },
    items,
  };
}

function normalizeFxTweet(tweet, id) {
  const author = tweet.author || {};
  const handle = author.screen_name || "x";
  const mediaAll = Array.isArray(tweet.media?.all)
    ? tweet.media.all
    : [
        ...(Array.isArray(tweet.media?.videos) ? tweet.media.videos : []),
        ...(Array.isArray(tweet.media?.photos) ? tweet.media.photos : []),
      ];

  const items = [];
  for (const m of mediaAll) {
    if (!m) continue;
    const width = Number(m.width) || null;
    const height = Number(m.height) || null;
    if (m.type === "gif" || m.type === "video") {
      const formats = Array.isArray(m.formats)
        ? m.formats
            .filter((f) => f && typeof f.url === "string" && (!f.container || f.container === "mp4"))
            .map((f) => ({
              url: f.url,
              bitrate: Number(f.bitrate) || 0,
              contentType: "video/mp4",
            }))
            .sort((a, b) => b.bitrate - a.bitrate)
        : [];
      const variants = formats.length
        ? formats
        : typeof m.url === "string"
          ? [{ url: m.url, bitrate: 0, contentType: "video/mp4" }]
          : [];
      if (!variants.length) continue;
      items.push({
        type: m.type === "gif" ? "gif" : "video",
        thumbnail: m.thumbnail_url || null,
        width,
        height,
        durationMs: Number.isFinite(m.duration) ? Math.round(m.duration * 1000) : null,
        variants,
      });
    } else if (m.type === "photo" && m.url) {
      items.push({
        type: "photo",
        thumbnail: m.url,
        url: m.url.includes("?") ? m.url : `${m.url}?name=orig`,
        width,
        height,
        variants: [],
      });
    }
  }

  return {
    tweet: {
      id: tweet.id || id,
      url: tweet.url || `https://x.com/${handle}/status/${tweet.id || id}`,
      text: tweet.text || "",
      createdAt: tweet.created_at || null,
      author: {
        name: author.name || handle,
        handle,
        avatar: (author.avatar_url || "").replace("_normal.", "_200x200."),
        verified: !!author.verification?.verified,
      },
    },
    items,
  };
}

async function fetchFxTweet(id) {
  const res = await fetch(`https://api.fxtwitter.com/status/${id}`, {
    headers: {
      "user-agent": UA,
      accept: "application/json",
    },
  });
  if (res.status === 404) return { notFound: true };
  if (!res.ok) return { error: `fxtwitter 返回 ${res.status}` };
  const data = await res.json();
  if (!data || data.code === 404 || !data.tweet) return { notFound: true };
  return { data: normalizeFxTweet(data.tweet, id) };
}

async function handleTweet(url) {
  const raw = url.searchParams.get("url") || url.searchParams.get("id") || "";
  const id = extractTweetId(raw);
  if (!id) return fail(400, "invalid_url", "无法从链接中解析出推文 ID");

  const endpoint = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=a`;
  let syndicationErr = null;
  try {
    const upstream = await fetch(endpoint, {
      headers: {
        "user-agent": UA,
        accept: "application/json",
        referer: "https://platform.twitter.com/",
      },
    });
    if (upstream.status === 404) return fail(404, "tweet_not_found", "推文不存在或已被删除");
    if (upstream.ok) {
      const data = await upstream.json();
      if (!data || data.__typename === "TweetTombstone" || !data.user || !data.id_str) {
        return fail(404, "tweet_not_found", "推文不存在、已删除或受保护");
      }
      return json(normalizeTweet(data, id), 200);
    }
    syndicationErr = `X 接口返回 ${upstream.status}`;
  } catch {
    syndicationErr = "请求 X 接口失败，请稍后重试";
  }

  // Fallback to fxtwitter when X's syndication endpoint is unavailable or returns 403.
  try {
    const fx = await fetchFxTweet(id);
    if (fx.notFound) return fail(404, "tweet_not_found", "推文不存在、已删除或受保护");
    if (fx.data) return json(fx.data, 200);
  } catch {}

  return fail(502, "upstream_error", syndicationErr || "请求 X 接口失败，请稍后重试");
}

function sanitizeFilename(name) {
  let n = String(name || "")
    .replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  if (!n) n = "download";
  if (n.length > 120) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 8 ? n.slice(dot) : "";
    n = n.slice(0, 120 - ext.length) + ext;
  }
  return n;
}

function defaultFilename(target) {
  const base = target.pathname.split("/").filter(Boolean).pop() || "download";
  return sanitizeFilename(decodeURIComponent(base));
}

async function handleDownload(request, url) {
  const target = url.searchParams.get("u");
  if (!target) return fail(400, "missing_url", "缺少 u 参数");

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return fail(400, "bad_url", "u 参数不是有效的链接");
  }
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
    return fail(403, "host_not_allowed", "仅支持下载 X 媒体 CDN（video.twimg.com / pbs.twimg.com）上的文件");
  }

  const filename = sanitizeFilename(url.searchParams.get("name") || defaultFilename(parsed));
  const inline = url.searchParams.get("inline") === "1";

  const headers = {
    "user-agent": UA,
    referer: "https://x.com/",
    accept: "*/*",
  };
  const range = request.headers.get("range");
  if (range) headers.range = range;

  let upstream;
  try {
    upstream = await fetch(parsed.toString(), { method: "GET", headers });
  } catch {
    return fail(502, "upstream_error", "下载源文件失败，请稍后重试");
  }

  if (upstream.status === 416) {
    return new Response(null, {
      status: 416,
      headers: { ...CORS_HEADERS, "content-range": upstream.headers.get("content-range") || "bytes */0" },
    });
  }
  if (!upstream.ok) {
    return fail(502, "upstream_error", `源站返回 ${upstream.status}`);
  }

  const out = new Headers(CORS_HEADERS);
  out.set("content-type", upstream.headers.get("content-type") || "application/octet-stream");
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_");
  out.set(
    "content-disposition",
    `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  out.set("cache-control", "public, max-age=86400");
  out.set("accept-ranges", upstream.headers.get("accept-ranges") || "bytes");
  const len = upstream.headers.get("content-length");
  if (len) out.set("content-length", len);
  const rangeOut = upstream.headers.get("content-range");
  if (rangeOut) out.set("content-range", rangeOut);

  const body = request.method === "HEAD" ? null : upstream.body;
  return new Response(body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return fail(405, "method_not_allowed", "仅支持 GET 请求");
    }

    try {
      if (url.pathname === "/api/health") return json({ ok: true });
      if (url.pathname === "/api/tweet") return await handleTweet(url);
      if (url.pathname === "/api/download") return await handleDownload(request, url);
    } catch (err) {
      return fail(500, "internal_error", String(err?.message || err));
    }

    // Clean share URLs (/username/tweetid) fall back to the single-page app.
    if (env && env.ASSETS && !url.pathname.startsWith("/api/")) {
      const last = url.pathname.split("/").pop() || "";
      if (!last.includes(".")) {
        const indexUrl = new URL("/", url);
        return env.ASSETS.fetch(new Request(indexUrl, { method: request.method, headers: request.headers }));
      }
    }

    return fail(404, "not_found", "接口不存在");
  },
};
