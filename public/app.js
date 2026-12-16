import { convertVideoToGif } from "./gif.js";

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);

function appendChildren(node, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) appendChildren(node, c);
    else if (c instanceof Node) node.append(c);
    else node.append(document.createTextNode(String(c)));
  }
}

/**
 * Small hyperscript helper.
 * props: class, text, dataset, on<event>, or any HTML attribute (false/null skipped, true → "")
 */
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "dataset") Object.assign(node.dataset, v);
      else if (k.length > 2 && k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  appendChildren(node, children);
  return node;
}

const appBase = new URL("./", import.meta.url).pathname;

function parseTweetRef(input) {
  const s = String(input || "").trim();
  if (!s) return null;
  if (/^\d{1,25}$/.test(s)) return { user: null, id: s };
  let m = s.match(/^\/?@?([A-Za-z0-9_]{1,15})\/(\d{1,25})\/?$/);
  if (m) return { user: m[1], id: m[2] };
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (!/^(?:[\w-]+\.)*(?:x|twitter)\.com$/i.test(u.hostname)) return null;
    const parts = u.pathname.split("/").filter(Boolean);
    const i = parts.findIndex((p) => p === "status" || p === "statuses");
    const id = i > 0 ? parts[i + 1] : null;
    if (id && /^\d{1,25}$/.test(id)) {
      const user = /^[A-Za-z0-9_]{1,15}$/.test(parts[0]) ? parts[0] : null;
      return { user, id };
    }
  } catch {}
  return null;
}

function toTweetInput(ref, raw) {
  if (!ref) return raw;
  if (!ref.user) return ref.id;
  return `https://x.com/${ref.user}/status/${ref.id}`;
}

function routeFromPath() {
  let p;
  try {
    p = decodeURIComponent(location.pathname);
  } catch {
    return null;
  }
  if (!p.startsWith(appBase)) return null;
  const m = p.slice(appBase.length).match(/^([A-Za-z0-9_]{1,15})\/(\d{1,25})\/?$/);
  return m ? { user: m[1], id: m[2] } : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const store = {
  get(key) {
    try {
      return localStorage.getItem(key) || "";
    } catch {
      return "";
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  },
};

/* ------------------------------------------------------------------ */
/* API base resolution (same-origin Worker vs. static hosting)         */
/* ------------------------------------------------------------------ */

const metaApi = ($('meta[name="xgif-api"]')?.getAttribute("content") || "").trim().replace(/\/+$/, "");
let apiBase = (store.get("xgif-api") || metaApi).replace(/\/+$/, "");

const apiUrl = (path) => `${apiBase}${path}`;
const absUrl = (path) => new URL(apiUrl(path), location.href).href;

function downloadPath(u, name, inline) {
  return `/api/download?u=${encodeURIComponent(u)}&name=${encodeURIComponent(name)}${inline ? "&inline=1" : ""}`;
}

/* ------------------------------------------------------------------ */
/* formatting                                                          */
/* ------------------------------------------------------------------ */

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const s = ms / 1000;
  if (s >= 60) return `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
  return `${(Math.round(s * 10) / 10).toFixed(1).replace(/\.0$/, "")} 秒`;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return "原始画质";
  return `${(bps / 1e6).toFixed(2)} Mbps`;
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

/* ------------------------------------------------------------------ */
/* DOM refs                                                            */
/* ------------------------------------------------------------------ */

const els = {
  form: $("#form"),
  input: $("#urlInput"),
  clearBtn: $("#clearBtn"),
  submit: $("#submitBtn"),
  banner: $("#apiBanner"),
  bannerInput: $("#apiBaseInput"),
  bannerSave: $("#apiSaveBtn"),
  bannerMsg: $("#apiBannerMsg"),
  status: $("#status"),
  result: $("#result"),
};

/* ------------------------------------------------------------------ */
/* status & banner                                                     */
/* ------------------------------------------------------------------ */

function setStatus(kind, text) {
  const box = els.status;
  if (kind === "idle") {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.className = `status ${kind}`;
  box.replaceChildren();
  if (kind === "loading") box.append(el("span", { class: "spinner", "aria-hidden": "true" }));
  box.append(el("span", { text }));
}

function showBanner(message) {
  els.banner.hidden = false;
  if (els.bannerInput.value.trim() === "") els.bannerInput.value = apiBase || "";
  if (message) {
    els.bannerMsg.hidden = false;
    els.bannerMsg.textContent = message;
  } else {
    els.bannerMsg.hidden = true;
    els.bannerMsg.textContent = "";
  }
}

function hideBanner() {
  els.banner.hidden = true;
  els.bannerMsg.hidden = true;
}

function syncClear() {
  if (els.clearBtn) els.clearBtn.hidden = !els.input.value;
}

const isStaticHost =
  location.protocol === "file:" ||
  /\.(github|gitlab)\.io$/i.test(location.hostname) ||
  /\.(pages\.dev|netlify\.app|vercel\.app|surge\.sh)$/i.test(location.hostname);

async function pingHealth() {
  if (!apiBase && isStaticHost) return false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(apiUrl("/api/health"), { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = await res.json();
    return data && data.ok === true;
  } catch {
    return false;
  }
}

async function saveApiBase() {
  let v = els.bannerInput.value.trim().replace(/\/+$/, "");
  if (!v) {
    showBanner("请先填写 Worker 地址");
    return;
  }
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  try {
    const u = new URL(v);
    if (!u.hostname) throw new Error("bad host");
    v = u.origin + (u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, ""));
  } catch {
    showBanner("地址格式不正确，例如 https://x-gif.xxx.workers.dev");
    return;
  }
  apiBase = v;
  store.set("xgif-api", v);

  els.bannerSave.disabled = true;
  const ok = await pingHealth();
  els.bannerSave.disabled = false;

  if (!ok) {
    showBanner("连接失败：请确认 Worker 已部署、地址可以访问（不要带 /api 等路径）");
    return;
  }
  hideBanner();
  const pending = els.input.value.trim();
  if (pending) analyze(pending);
}

/* ------------------------------------------------------------------ */
/* downloading / copying                                               */
/* ------------------------------------------------------------------ */

function triggerDownload(href, name) {
  const a = el("a", { href, download: name, rel: "noopener" });
  a.style.display = "none";
  document.body.append(a);
  a.click();
  setTimeout(() => a.remove(), 1500);
}

function flash(btn, text) {
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  btn.textContent = text;
  btn.classList.add("done");
  clearTimeout(Number(btn.dataset.timer || 0));
  const timer = setTimeout(() => {
    btn.textContent = btn.dataset.label;
    btn.classList.remove("done");
  }, 1600);
  btn.dataset.timer = String(timer);
}

async function copyText(text, btn) {
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  if (!ok) {
    const ta = el("textarea", { readonly: true });
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
  }
  flash(btn, ok ? "已复制 ✓" : "复制失败");
}

/* ------------------------------------------------------------------ */
/* file naming                                                         */
/* ------------------------------------------------------------------ */

function mediaBase(tweet, idx, multi) {
  const handle = String(tweet.author.handle || "x").replace(/[^a-zA-Z0-9_]/g, "_");
  return multi ? `x-${handle}-${tweet.id}-${idx + 1}` : `x-${handle}-${tweet.id}`;
}

function nameFor(item, base, variantIdx) {
  const v = item.variants[variantIdx || 0];
  if (item.type === "gif") return `${base}.mp4`;
  const kbps = Math.round((v?.bitrate || 0) / 1000);
  return `${base}-${kbps}kbps.mp4`;
}

async function downloadAll(items, tweet) {
  const multi = items.length > 1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const base = mediaBase(tweet, i, multi);
    let u;
    let name;
    if (item.type === "photo") {
      u = item.url;
      name = `${base}.jpg`;
    } else {
      u = item.variants[0].url;
      name = nameFor(item, base, 0);
    }
    triggerDownload(apiUrl(downloadPath(u, name, false)), name);
    await sleep(420);
  }
}

/* ------------------------------------------------------------------ */
/* gif conversion panel                                                */
/* ------------------------------------------------------------------ */

function buildGifPanel({ item, base, getVariant }) {
  const panel = el("div", { class: "gif-panel", hidden: true });

  const fpsSel = el("select", { class: "select small", "aria-label": "GIF 帧率" });
  for (const [v, label] of [
    ["12", "12 fps（推荐）"],
    ["10", "10 fps"],
    ["15", "15 fps"],
    ["20", "20 fps（更流畅）"],
  ]) {
    fpsSel.append(el("option", { value: v }, label));
  }

  const origW = Number(item.width) || 480;
  const candidates = [...new Set([480, 360, 240, origW])].filter((w) => w >= 16 && w <= Math.max(origW, 480));
  candidates.sort((a, b) => b - a);
  const widthSel = el("select", { class: "select small", "aria-label": "GIF 宽度" });
  for (const w of candidates) {
    widthSel.append(el("option", { value: String(w) }, `${w}px${w === origW ? "（原始）" : ""}`));
  }
  const defaultW = origW <= 480 ? origW : 480;
  widthSel.value = String(candidates.includes(defaultW) ? defaultW : candidates[candidates.length - 1]);

  const startBtn = el("button", { class: "btn primary small", type: "button", text: "开始转换" });
  const cancelBtn = el("button", { class: "btn ghost small", type: "button", text: "取消", hidden: true });

  const form = el("div", { class: "gif-form" });
  form.append(
    el("label", { class: "gif-field" }, el("span", { class: "gif-label", text: "帧率" }), fpsSel),
    el("label", { class: "gif-field" }, el("span", { class: "gif-label", text: "宽度" }), widthSel),
    el("div", { class: "gif-actions" }, startBtn, cancelBtn)
  );
  panel.append(form);

  const statusEl = el("div", { class: "gif-status", text: "在浏览器内转换，最多 15 秒。" });
  const progress = el("div", { class: "progress", hidden: true });
  const bar = el("div", { class: "progress-inner" });
  progress.append(bar);
  const resultBox = el("div", { class: "gif-result", hidden: true });
  panel.append(statusEl, progress, resultBox);

  let controller = null;
  let resultUrl = "";
  let running = false;
  let everDone = false;

  function setBar(ratio, text, isError) {
    progress.hidden = false;
    bar.style.width = `${Math.max(0, Math.min(100, ratio * 100)).toFixed(1)}%`;
    statusEl.textContent = text;
    statusEl.classList.toggle("error", !!isError);
  }

  function setRunning(v) {
    running = v;
    startBtn.disabled = v;
    fpsSel.disabled = v;
    widthSel.disabled = v;
    cancelBtn.hidden = !v;
    startBtn.textContent = v ? "转换中…" : everDone ? "重新转换" : "开始转换";
  }

  cancelBtn.addEventListener("click", () => {
    if (controller) controller.abort();
  });

  startBtn.addEventListener("click", async () => {
    if (running) return;
    controller = new AbortController();
    if (resultUrl) {
      URL.revokeObjectURL(resultUrl);
      resultUrl = "";
    }
    resultBox.hidden = true;
    resultBox.replaceChildren();
    statusEl.classList.remove("error");
    setRunning(true);
    setBar(0.02, "正在获取视频…");

    const fps = Number(fpsSel.value);
    const width = Number(widthSel.value);
    const variant = getVariant();
    const src = apiUrl(downloadPath(variant.url, `${base}.mp4`, true));

    try {
      const result = await convertVideoToGif({
        src,
        fps,
        width,
        maxDuration: 15,
        maxFrames: 240,
        signal: controller.signal,
        onProgress: (p) => {
          if (p.phase === "download") {
            setBar(0.03, p.done >= p.total ? "视频已获取，准备解码…" : "正在获取视频…");
          } else if (p.phase === "frames") {
            const ratio = p.total ? p.done / p.total : 0;
            setBar(0.04 + ratio * 0.92, `正在生成 GIF… 第 ${p.done} / ${p.total} 帧`);
          }
        },
      });
      everDone = true;
      resultUrl = URL.createObjectURL(result.blob);

      setBar(
        1,
        `完成：${result.width}×${result.height} · ${result.frames} 帧 · ${formatSize(result.blob.size)}${result.truncated ? " · 仅前 15 秒" : ""}`
      );

      const save = el("a", {
        class: "btn primary small",
        href: resultUrl,
        download: `${base}.gif`,
        text: `保存 GIF（${formatSize(result.blob.size)}）`,
      });
      const img = el("img", { src: resultUrl, alt: "GIF 预览" });
      const row = el("div", { class: "gif-result-row" });
      row.append(save);
      resultBox.append(img, row);
      resultBox.hidden = false;
    } catch (err) {
      if (err && err.name === "AbortError") {
        setBar(0, "已取消");
        statusEl.classList.remove("error");
      } else {
        progress.hidden = true;
        statusEl.textContent = `转换失败：${(err && err.message) || err}`;
        statusEl.classList.add("error");
      }
    } finally {
      controller = null;
      setRunning(false);
    }
  });

  return panel;
}

/* ------------------------------------------------------------------ */
/* media card                                                          */
/* ------------------------------------------------------------------ */

function buildMediaCard(item, tweet, idx, multi) {
  const base = mediaBase(tweet, idx, multi);
  const card = el("article", { class: `media-card type-${item.type}` });

  const preview = el("div", { class: "media-preview" });
  let video = null;

  if (item.type === "photo") {
    preview.append(
      el("img", { src: item.thumbnail, alt: "推文图片", loading: "lazy", referrerpolicy: "no-referrer" }),
      el("span", { class: "pill", text: "图片" })
    );
  } else {
    video = document.createElement("video");
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;
    video.controls = true;
    video.preload = "metadata";
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    if (item.thumbnail) video.poster = item.thumbnail;
    video.src = apiUrl(downloadPath(item.variants[0].url, `${base}.mp4`, true));
    preview.append(video, el("span", { class: `pill ${item.type === "gif" ? "pill-gif" : ""}`, text: item.type === "gif" ? "GIF" : "视频" }));
  }

  const body = el("div", { class: "media-body" });

  const meta = el("div", { class: "media-meta" });
  meta.append(el("strong", { text: item.type === "gif" ? "GIF 动图" : item.type === "video" ? "视频" : "图片" }));
  if (item.width && item.height) {
    meta.append(el("span", { class: "dot", text: "·" }), el("span", { text: `${item.width}×${item.height}` }));
  }
  const dur = formatDuration(item.durationMs);
  if (dur) meta.append(el("span", { class: "dot", text: "·" }), el("span", { text: dur }));
  body.append(meta);

  if (item.type === "photo") {
    const name = `${base}.jpg`;
    const dl = el("button", { class: "btn primary small", type: "button", text: "下载图片" });
    dl.addEventListener("click", () => triggerDownload(apiUrl(downloadPath(item.url, name, false)), name));
    const copy = el("button", { class: "btn ghost small", type: "button", text: "复制直链" });
    copy.addEventListener("click", () => copyText(absUrl(downloadPath(item.url, name, false)), copy));
    body.append(el("div", { class: "controls" }, dl, copy));
  } else {
    let qualitySelect = null;
    const getVariant = () => (qualitySelect ? item.variants[Number(qualitySelect.value)] : item.variants[0]);

    if (item.variants.length > 1) {
      qualitySelect = el("select", { class: "select small", "aria-label": "选择画质" });
      item.variants.forEach((v, i) => {
        qualitySelect.append(el("option", { value: String(i) }, `${formatBitrate(v.bitrate)}${i === 0 ? "（最高）" : ""}`));
      });
      qualitySelect.addEventListener("change", () => {
        if (!video) return;
        video.src = apiUrl(downloadPath(getVariant().url, `${base}.mp4`, true));
        video.play().catch(() => {});
      });
      body.append(el("div", { class: "controls" }, qualitySelect));
    }

    const dl = el("button", { class: "btn primary small", type: "button", text: "下载 MP4" });
    dl.addEventListener("click", () => {
      const vi = qualitySelect ? Number(qualitySelect.value) : 0;
      const name = nameFor(item, base, vi);
      triggerDownload(apiUrl(downloadPath(item.variants[vi].url, name, false)), name);
    });

    const copy = el("button", { class: "btn ghost small", type: "button", text: "复制直链" });
    copy.addEventListener("click", () => {
      const vi = qualitySelect ? Number(qualitySelect.value) : 0;
      const name = nameFor(item, base, vi);
      copyText(absUrl(downloadPath(item.variants[vi].url, name, false)), copy);
    });

    const gifBtn = el("button", { class: "btn small", type: "button", text: "转为 GIF" });
    const gifPanel = buildGifPanel({ item, base, getVariant });
    gifBtn.addEventListener("click", () => {
      const open = gifPanel.hidden;
      gifPanel.hidden = !open;
      gifBtn.textContent = open ? "收起 GIF 转换" : "转为 GIF";
      if (open) gifPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    body.append(el("div", { class: "controls" }, dl, gifBtn, copy), gifPanel);
  }

  card.append(preview, body);
  return card;
}

/* ------------------------------------------------------------------ */
/* tweet card                                                          */
/* ------------------------------------------------------------------ */

function buildTweetCard(tweet, items) {
  const card = el("article", { class: "tweet" });

  const head = el("div", { class: "tweet-head" });
  const avatar = el("img", { class: "avatar", alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
  if (tweet.author.avatar) {
    avatar.src = tweet.author.avatar;
    avatar.addEventListener("error", () => avatar.classList.add("avatar-fallback"));
  } else {
    avatar.classList.add("avatar-fallback");
  }

  const nameRow = el("div", { class: "name-row" });
  nameRow.append(el("span", { class: "name", text: tweet.author.name || tweet.author.handle }));
  if (tweet.author.verified) {
    const badge = el("span", { class: "verified", title: "已认证", "aria-label": "已认证" });
    badge.innerHTML =
      '<svg viewBox="0 0 22 22" aria-hidden="true"><path fill="#1d9bf0" d="M20.396 11c-.018-.646-.215-1.275-.57-1.816-.354-.54-.852-.972-1.438-1.246.223-.607.27-1.264.14-1.897-.131-.634-.437-1.218-.882-1.687-.47-.445-1.053-.75-1.687-.882-.633-.13-1.29-.083-1.897.14-.273-.587-.704-1.086-1.245-1.44S11.647 1.62 11 1.604c-.646.017-1.273.213-1.813.568s-.969.854-1.24 1.44c-.608-.223-1.267-.272-1.902-.14-.635.13-1.22.436-1.69.882-.445.47-.749 1.055-.878 1.688-.13.633-.08 1.29.144 1.896-.587.274-1.087.705-1.443 1.245-.356.54-.555 1.17-.574 1.817.02.647.218 1.276.574 1.817.356.54.856.972 1.443 1.245-.224.606-.274 1.263-.144 1.896.13.634.433 1.218.877 1.688.47.443 1.054.747 1.687.878.633.132 1.29.084 1.897-.136.274.586.705 1.084 1.246 1.439.54.354 1.17.551 1.816.569.647-.016 1.276-.213 1.817-.567s.972-.854 1.245-1.44c.604.239 1.266.296 1.903.164.636-.132 1.22-.447 1.68-.907.46-.46.776-1.044.908-1.681s.075-1.299-.165-1.903c.586-.274 1.084-.705 1.439-1.246.354-.54.551-1.17.569-1.816zM9.662 14.85l-3.429-3.428 1.293-1.302 2.072 2.072 4.4-4.794 1.347 1.246z"/></svg>';
    nameRow.append(badge);
  }
  const who = el("div", { class: "who" });
  who.append(nameRow, el("span", { class: "handle", text: `@${tweet.author.handle}` }));

  const meta = el("div", { class: "tweet-meta" });
  meta.append(
    el("span", { text: formatDate(tweet.createdAt) }),
    el("a", { class: "link", href: tweet.url, target: "_blank", rel: "noopener noreferrer", text: "查看原推文 ↗" })
  );
  head.append(avatar, who, meta);
  card.append(head);

  if (tweet.text) card.append(el("p", { class: "tweet-text", text: tweet.text }));

  const multi = items.length > 1;
  if (multi) {
    const bulk = el("div", { class: "bulk" });
    const all = el("button", { class: "btn small", type: "button", text: "下载全部文件" });
    all.addEventListener("click", () => downloadAll(items, tweet));
    bulk.append(all);
    card.append(bulk);
  }

  const list = el("div", { class: multi ? "media-list multi" : "media-list" });
  items.forEach((item, idx) => list.append(buildMediaCard(item, tweet, idx, multi)));
  card.append(list);
  return card;
}

/* ------------------------------------------------------------------ */
/* analyze flow                                                        */
/* ------------------------------------------------------------------ */

const ERROR_MESSAGES = {
  invalid_url: "链接格式不对：请粘贴 x.com 或 twitter.com 的推文链接",
  tweet_not_found: "找不到这条推文，可能已被删除、设为私密或包含敏感内容",
  upstream_error: "X 接口暂时不可用，请稍后重试",
  host_not_allowed: "仅支持下载 X 媒体 CDN 上的文件",
};

let analyzing = false;

async function analyze(raw) {
  const input = String(raw || "").trim();
  if (!input) {
    els.input.focus();
    return;
  }
  if (analyzing) return;

  const ref = parseTweetRef(input);
  const tweetInput = toTweetInput(ref, input);

  if (!els.banner.hidden) {
    setStatus("error", "请先在上方填写后端（Worker）地址并保存");
    els.banner.scrollIntoView({ behavior: "smooth", block: "center" });
    els.bannerInput.focus({ preventScroll: true });
    return;
  }

  els.input.value = tweetInput;
  syncClear();
  analyzing = true;
  els.submit.disabled = true;
  els.result.hidden = true;
  els.result.replaceChildren();
  setStatus("loading", "正在解析推文…");
  requestAnimationFrame(() => {
    try {
      els.status.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch {}
  });

  try {
    const res = await fetch(apiUrl(`/api/tweet?url=${encodeURIComponent(tweetInput)}`), {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const code = data && data.error;
      throw new Error(ERROR_MESSAGES[code] || (data && data.message) || `解析失败（HTTP ${res.status}）`);
    }
    if (!data || !Array.isArray(data.items) || !data.items.length) {
      setStatus("error", "这条推文里没有可下载的图片、GIF 或视频（可能是纯文字或投票）");
      return;
    }

    setStatus("idle");
    els.result.replaceChildren(buildTweetCard(data.tweet, data.items));
    els.result.hidden = false;
    els.result.scrollIntoView({ behavior: "smooth", block: "nearest" });

    const sharePath = `${appBase}${encodeURIComponent(data.tweet.author.handle)}/${data.tweet.id}`;
    history.replaceState(null, "", sharePath);
  } catch (err) {
    const msg =
      err && err.name === "TypeError"
        ? "无法连接到后端服务，请检查网络或 API 地址"
        : (err && err.message) || "解析失败，请稍后重试";
    setStatus("error", msg);
  } finally {
    analyzing = false;
    els.submit.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  els.form.addEventListener("submit", (e) => {
    e.preventDefault();
    analyze(els.input.value);
  });

  els.input.addEventListener("input", syncClear);
  if (els.clearBtn) {
    els.clearBtn.addEventListener("click", () => {
      els.input.value = "";
      syncClear();
      els.input.focus();
    });
  }
  els.input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && els.input.value) {
      els.input.value = "";
      syncClear();
    }
  });
  syncClear();

  els.bannerSave.addEventListener("click", saveApiBase);
  els.bannerInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveApiBase();
    }
  });
  els.bannerInput.value = apiBase || "";

  const params = new URLSearchParams(location.search);
  let q = params.get("url") || "";
  if (!q) {
    const ref = routeFromPath();
    if (ref) q = toTweetInput(ref, "");
  } else {
    const ref = parseTweetRef(q);
    if (ref) q = toTweetInput(ref, q);
  }
  if (q) els.input.value = q;
  syncClear();

  const healthy = await pingHealth();
  if (!healthy) {
    showBanner();
  } else {
    hideBanner();
    if (q) analyze(q);
  }
  if (window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
    try {
      els.input.focus({ preventScroll: true });
    } catch {}
  }
}

init();
