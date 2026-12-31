import { api, cacheGet, cacheRemove, cacheSet, clearAllCacheData, dropLikedCover, fail, id, hasSession, report, requireAccount, resetSession, verify } from "./client.js";
import * as model from "./models.js";
import { t } from "./i18n.js";

const PAGE = 50;
const COMMENT_PAGE = 20;
const DAILY_PLAYLIST = /^daily-recommendations-\d{4}-\d{2}-\d{2}$/;
// 宿主按歌单 ID 缓存详情；按网易云的日期换 ID，避免刷新首页后仍打开昨天的列表。
const dailyPlaylistId = () => `daily-recommendations-${new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)}`;
const LIKED_TTL = 30000;
const LIKED_PAGE_TTL = 5 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));
const currentId = () => host.storage.get("account")?.id || "";
const sessionKey = (userId) => `${userId}:${host.storage.get("sessionEpoch") || 0}`;
// A late response must belong to the same account, session and cache generation.
const likedKey = (userId) => sessionKey(userId) + "/" + (host.storage.get("likedCoverEpoch") || 0);
const attachAdded = (track, added) => (track && added ? { ...track, added } : track);
// 「我喜欢的音乐」固定是 specialType 5；自己的歌单列表里 creator 就是本人，接口偶尔不返回 creator。
const isLikedPlaylist = (x, userId) => Number(x?.specialType) === 5 && (!userId || !x?.creator?.userId || String(x.creator.userId) === String(userId));
let loginSequence = 0;
let likedPlaylistCache = null;
let likedCache = null;

export async function account() {
  if (!hasSession()) return null;
  try { return await verify(); }
  catch (e) {
    // 网络错误保留会话，只有确实过期时才清掉。
    if (e.code !== "signIn") throw e;
    resetSession();
    return null;
  }
}

function parsePhoneInput(raw) {
  const cleaned = String(raw || "").trim().replace(/[\s-]+/g, "");
  const m = cleaned.match(/^\+(\d{1,4})(\d{6,15})$/);
  if (m) return { ctcode: m[1], phone: m[2] };
  return { ctcode: "86", phone: cleaned.replace(/^\+/, "") };
}

function parseCookieInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return {};
  const jar = {};
  if (text.includes("=")) {
    for (const part of text.split(/[;\r\n]+/)) {
      const i = part.indexOf("=");
      if (i > 0) {
        const k = part.slice(0, i).trim();
        const v = part.slice(i + 1).trim();
        if (k && v) jar[k] = v;
      }
    }
  } else {
    jar.MUSIC_U = text;
  }
  return jar;
}

function neteaseAuthError(result, fallback) {
  const code = Number(result?.code || 0);
  if (code === 8821 || code === -462 || code === 8810 || code === 8820) {
    return t("需要进行安全验证，请改用「网页」或「扫码」登录");
  }
  const msg = String(result?.message || result?.msg || "").trim();
  return msg || t(fallback);
}

export async function signIn() {
  // 生成新二维码或切换方式时保留原会话；用户取消或网络失败不会登出已有账号。
  const original = host.storage.get("cookies");
  const originalAccount = host.storage.get("account");
  const epoch = host.storage.get("sessionEpoch") || 0;
  const sequence = ++loginSequence;
  const deadline = Date.now() + 8 * 60 * 1000;
  let succeeded = false;
  function current() {
    if (sequence !== loginSequence || (host.storage.get("sessionEpoch") || 0) !== epoch) {
      fail("signIn", "扫码登录已取消，请重新点击登录");
    }
    if (Date.now() >= deadline) fail("signIn", "扫码登录超时，请重新点击登录");
  }
  const interactive = typeof host.signInWait === "function";
  const tabs = interactive ? [
    { id: "qr", label: t("扫码") },
    { id: "sms", label: t("验证码") },
    { id: "password", label: t("密码") },
    { id: "web", label: t("网页") },
    { id: "cookie", label: "Cookie" },
  ] : undefined;

  let activeTab = "qr";
  let smsCooldownUntil = 0;

  function prompt(spec = {}) {
    if (!interactive) {
      host.signInPrompt({ qr: spec.qr || "", text: spec.text || "" });
      return;
    }
    host.signInPrompt({ tabs, activeTab, ...spec });
  }

  async function waitNext(timeoutMs = 0) {
    if (!interactive) {
      await sleep(timeoutMs || 1800);
      return null;
    }
    return await host.signInWait(timeoutMs);
  }

  // 取新码或检查状态的短暂网络失败不能直接结束整个登录流程。
  async function request(path, data, options, qr = "") {
    for (let retry = 0; ; retry++) {
      current();
      try {
        const result = await api(path, data, options);
        current();
        return result;
      } catch (e) {
        current();
        if (!e.retryable || retry >= 2) throw e;
        prompt({ qr, text: t("网络暂时不稳定，正在重试…") });
        const ev = await waitNext(1500 * (retry + 1));
        if (ev) return { __event: ev };
      }
    }
  }

  function smsPrompt({ text = "", error = "", busy = false } = {}) {
    prompt({
      text: text || t("使用手机号和短信验证码登录网易云音乐"),
      error,
      busy,
      submitText: t("登录"),
      fields: [
        { key: "phone", label: t("手机号"), placeholder: t("请输入手机号（海外可加区号如 +852...）") },
        {
          key: "captcha",
          label: t("验证码"),
          placeholder: t("请输入短信验证码"),
          action: { id: "sendCode", label: t("获取验证码"), cooldownUntil: smsCooldownUntil },
        },
      ],
    });
  }

  function passwordPrompt({ text = "", error = "", busy = false } = {}) {
    prompt({
      text: text || t("支持手机号或网易邮箱（163 / 126）密码登录"),
      error,
      busy,
      submitText: t("登录"),
      fields: [
        { key: "account", label: t("手机号或邮箱"), placeholder: t("请输入手机号或网易邮箱") },
        { key: "password", label: t("密码"), placeholder: t("请输入登录密码"), type: "password" },
      ],
    });
  }

  function webPrompt({ text = "", error = "", busy = false } = {}) {
    prompt({
      text: text || t("打开网易云音乐官方登录页面，支持微信、QQ、微博、Apple ID 等全部官方登录方式，登录完成后自动同步账号。"),
      error,
      busy,
      submitText: t("打开官方登录页"),
    });
  }

  function cookiePrompt({ text = "", error = "", busy = false } = {}) {
    prompt({
      text: text || t("从浏览器登录 music.163.com 后复制 Cookie 或 MUSIC_U 粘贴到此处"),
      error,
      busy,
      submitText: t("验证并登录"),
      fields: [
        { key: "cookie", label: t("Cookie 或 MUSIC_U"), placeholder: t("粘贴完整 Cookie 或 MUSIC_U 值"), type: "multiline" },
      ],
    });
  }

  try {
    while (Date.now() < deadline) {
      current();

      if (activeTab === "qr") {
        prompt({ text: t("正在获取新的登录二维码…") });
        const keyResult = await request("/api/login/qrcode/unikey", { type: 3 }, { cookies: {}, persist: false });
        if (keyResult?.__event) {
          if (keyResult.__event.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
          if (keyResult.__event.type === "tab" && keyResult.__event.id) activeTab = keyResult.__event.id;
          continue;
        }
        const key = keyResult.unikey;
        if (!key) fail("failed", "网易云未返回登录二维码，请稍后重试");
        const qr = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
        const created = Date.now();
        prompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
        let switched = false;
        // 即使服务端一直返回等待状态，也提前轮换，避免展示已失效的旧码。
        // 次数限制还可应对系统时间被用户向后调整的情况。
        for (let poll = 0; poll < 60 && Date.now() - created < 120000; poll++) {
          const ev = await waitNext(1800);
          if (ev) {
            if (ev.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
            if (ev.type === "tab" && ev.id && ev.id !== activeTab) {
              activeTab = ev.id;
              switched = true;
              break;
            }
            continue;
          }
          current();
          if (Date.now() - created >= 120000) break;
          const polled = await request("/api/login/qrcode/client/login", { key, type: 3 }, {
            cookies: {}, raw: true, persist: false, withCookies: true,
          }, qr);
          if (polled?.__event) {
            if (polled.__event.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
            if (polled.__event.type === "tab" && polled.__event.id) {
              activeTab = polled.__event.id;
              switched = true;
              break;
            }
            continue;
          }
          const { result, cookies } = polled;
          switch (Number(result.code)) {
            case 800:
              prompt({ text: t("二维码已过期，正在刷新…") });
              poll = 60;
              break;
            case 801:
              prompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
              break;
            case 802:
              prompt({ qr, text: t("已扫码，请在手机上确认登录") });
              break;
            case 803: {
              const verified = await verify(cookies, current);
              current();
              succeeded = true;
              return verified;
            }
            default:
              fail("failed", "网易云暂时无法完成扫码登录，请先在官方客户端完成安全验证后重试");
          }
        }
        if (switched) continue;
        continue;
      }

      if (activeTab === "sms") {
        smsPrompt();
        while (Date.now() < deadline && activeTab === "sms") {
          const ev = await waitNext(0);
          if (!ev || ev.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
          if (ev.type === "tab" && ev.id) { activeTab = ev.id; break; }
          const vals = ev.values || {};
          if (ev.type === "action" && ev.id === "sendCode") {
            const { phone, ctcode } = parsePhoneInput(vals.phone);
            if (!/^\d{6,15}$/.test(phone)) {
              smsPrompt({ error: t("请输入正确的手机号") });
              continue;
            }
            smsPrompt({ busy: true, text: t("正在发送短信验证码…") });
            try {
              const res = await api("/api/sms/captcha/sent", { cellphone: phone, ctcode }, { cookies: {}, raw: true, persist: false });
              if (Number(res?.code) === 200) {
                smsCooldownUntil = Date.now() + 60000;
                smsPrompt({ text: t("验证码已发送，请查收短信") });
              } else {
                smsPrompt({ error: neteaseAuthError(res, "短信验证码发送失败，请稍后重试") });
              }
            } catch (e) {
              smsPrompt({ error: String(e?.message || e) });
            }
            continue;
          }
          if (ev.type === "submit") {
            const { phone, ctcode } = parsePhoneInput(vals.phone);
            const captcha = String(vals.captcha || "").trim();
            if (!/^\d{6,15}$/.test(phone)) { smsPrompt({ error: t("请输入正确的手机号") }); continue; }
            if (!captcha) { smsPrompt({ error: t("请输入短信验证码") }); continue; }
            smsPrompt({ busy: true });
            try {
              const { result, cookies } = await api("/api/login/cellphone", {
                phone, countrycode: ctcode, captcha, rememberLogin: "true",
              }, { cookies: {}, raw: true, persist: false, withCookies: true });
              if (Number(result?.code) !== 200) {
                smsPrompt({ error: neteaseAuthError(result, "验证码登录失败，请检查验证码后重试") });
                continue;
              }
              const merged = { ...parseCookieInput(result?.cookie), ...cookies };
              if (!merged.MUSIC_U) {
                smsPrompt({ error: neteaseAuthError(result, "网易云未返回有效登录凭据，请改用网页登录或扫码登录") });
                continue;
              }
              const verified = await verify(merged, current);
              current();
              succeeded = true;
              return verified;
            } catch (e) {
              smsPrompt({ error: String(e?.message || e) });
            }
          }
        }
        continue;
      }

      if (activeTab === "password") {
        passwordPrompt();
        while (Date.now() < deadline && activeTab === "password") {
          const ev = await waitNext(0);
          if (!ev || ev.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
          if (ev.type === "tab" && ev.id) { activeTab = ev.id; break; }
          if (ev.type === "submit") {
            const vals = ev.values || {};
            const account = String(vals.account || "").trim();
            const password = String(vals.password || "");
            if (!account) { passwordPrompt({ error: t("请输入手机号或邮箱") }); continue; }
            if (!password) { passwordPrompt({ error: t("请输入登录密码") }); continue; }
            passwordPrompt({ busy: true });
            try {
              const md5Pwd = host.crypto.md5(password);
              const isEmail = account.includes("@");
              const endpoint = isEmail ? "/api/login" : "/api/login/cellphone";
              const payload = isEmail
                ? { username: account, password: md5Pwd, rememberLogin: "true" }
                : (() => {
                    const { phone, ctcode } = parsePhoneInput(account);
                    return { phone, countrycode: ctcode, password: md5Pwd, rememberLogin: "true" };
                  })();
              const { result, cookies } = await api(endpoint, payload, {
                cookies: {}, raw: true, persist: false, withCookies: true,
              });
              if (Number(result?.code) !== 200) {
                passwordPrompt({ error: neteaseAuthError(result, "账号或密码错误，或触发了安全验证") });
                continue;
              }
              const merged = { ...parseCookieInput(result?.cookie), ...cookies };
              if (!merged.MUSIC_U) {
                passwordPrompt({ error: neteaseAuthError(result, "网易云未返回有效登录凭据，请改用网页登录或扫码登录") });
                continue;
              }
              const verified = await verify(merged, current);
              current();
              succeeded = true;
              return verified;
            } catch (e) {
              passwordPrompt({ error: String(e?.message || e) });
            }
          }
        }
        continue;
      }

      if (activeTab === "web") {
        webPrompt();
        while (Date.now() < deadline && activeTab === "web") {
          const ev = await waitNext(0);
          if (!ev || ev.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
          if (ev.type === "tab" && ev.id) { activeTab = ev.id; break; }
          if (ev.type === "submit") {
            if (typeof host.webSignIn !== "function") {
              webPrompt({ error: t("当前宿主环境不支持内置网页登录") });
              continue;
            }
            webPrompt({ busy: true, text: t("请在弹出的官方页面中完成登录…") });
            try {
              const res = await host.webSignIn({
                url: "https://music.163.com/#/login",
                cookiesOf: "https://music.163.com/",
                until: ["MUSIC_U"],
                keepSignIn: true,
              });
              const jar = parseCookieInput(res?.cookie);
              if (!jar.MUSIC_U) {
                webPrompt({ error: t("未检测到登录凭据，请重试") });
                continue;
              }
              const verified = await verify(jar, current);
              current();
              succeeded = true;
              return verified;
            } catch (e) {
              const msg = String(e?.message || e || "");
              if (/closed/i.test(msg)) {
                webPrompt();
              } else {
                webPrompt({ error: msg || t("网页登录失败，请改用其他登录方式") });
              }
            }
          }
        }
        continue;
      }

      if (activeTab === "cookie") {
        cookiePrompt();
        while (Date.now() < deadline && activeTab === "cookie") {
          const ev = await waitNext(0);
          if (!ev || ev.type === "cancel") fail("signIn", "扫码登录已取消，请重新点击登录");
          if (ev.type === "tab" && ev.id) { activeTab = ev.id; break; }
          if (ev.type === "submit") {
            const vals = ev.values || {};
            const jar = parseCookieInput(vals.cookie);
            if (!jar.MUSIC_U) {
              cookiePrompt({ error: t("未识别到 MUSIC_U，请检查粘贴的内容") });
              continue;
            }
            cookiePrompt({ busy: true });
            try {
              const verified = await verify(jar, current);
              current();
              succeeded = true;
              return verified;
            } catch (e) {
              cookiePrompt({ error: String(e?.message || e) });
            }
          }
        }
        continue;
      }

      activeTab = "qr";
    }
    fail("signIn", "扫码登录超时，请重新点击登录");
  } finally {
    // 重新点登录后，旧调用的结果不能清掉新调用的二维码或覆盖其会话。
    if (sequence === loginSequence) host.signInPrompt();
    if (!succeeded && sequence === loginSequence && (host.storage.get("sessionEpoch") || 0) === epoch) {
      host.storage.set("cookies", original ?? null);
      host.storage.set("account", originalAccount ?? null);
    }
  }
}

export function signOut() {
  // 仅退出本插件，避免使用户官方客户端的登录失效。
  loginSequence++;
  likedPlaylistCache = null;
  likedCache = null;
  resetSession();
}

export async function search({ query = "", kind = "tracks", offset = 0, deadline, signal }) {
  if (!query.trim()) return { [kind]: [], more: false };
  const types = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };
  const names = { tracks: "songs", albums: "albums", artists: "artists", playlists: "playlists" };
  const counts = { tracks: "songCount", albums: "albumCount", artists: "artistCount", playlists: "playlistCount" };
  const mappers = { tracks: model.track, albums: model.album, artists: model.artist, playlists: (x) => model.playlist(x, currentId()) };
  if (!types[kind]) fail("unsupported", "不支持这种搜索类型");
  const start = offsetOf(offset);
  const timeoutMs = Number.isFinite(deadline) ? Math.min(20000, deadline - Date.now()) : undefined;
  if (timeoutMs <= 0) throw new Error("deadline exceeded");
  const j = await api("/api/cloudsearch/pc", { s: query.trim(), type: types[kind], limit: PAGE, offset: start, total: true }, { timeoutMs, signal });
  const r = j.result || {};
  const items = r[names[kind]] || [];
  // 不把 Array.map 的序号误传成 track 的 privilege 参数。
  const mapped = items.map((x) => mappers[kind](x));
  const total = r[counts[kind]];
  return { [kind]: mapped, nextOffset: start + items.length, more: typeof total === "number" ? start + items.length < total : Boolean(r.hasMore), ...(typeof total === "number" ? { total } : {}) };
}

export async function suggest({ query = "" }) {
  if (!query.trim()) return [];
  const j = await api("/api/search/suggest/web", { s: query.trim() });
  return [...new Set([
    ...(j.result?.songs || []).map((x) => x.name),
    ...(j.result?.artists || []).map((x) => x.name),
    ...(j.result?.albums || []).map((x) => x.name),
  ].filter(Boolean))].slice(0, 10);
}

async function details(ids) {
  if (!ids.length) return [];
  const result = [];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500).map(id);
    const j = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) });
    const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
    const songs = new Map((j.songs || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
    for (const value of batch) {
      result.push(songs.get(value) || { id: value, name: t("歌曲暂不可用"), unavailable: true });
    }
  }
  return result;
}

export async function album({ id: value, signal }) {
  const albumId = id(value);
  const key = sessionKey(currentId());
  const catalog = api(`/api/v1/album/${albumId}`, {}, { signal });
  // 收藏状态是账号数据，不在曲库详情中。旁路读取失败不能挡住曲目加载。
  const status = !signal && hasSession()
    ? api("/api/album/detail/dynamic", { id: albumId }, { timeoutMs: 2500, persist: false }).catch(() => null)
    : null;
  const [j, dynamic] = await Promise.all([catalog, status]);
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const album = model.album(j.album);
  if (hasSession() && sessionKey(currentId()) === key && typeof dynamic?.isSub === "boolean") {
    album.saved = dynamic.isSub;
  }
  return {
    album,
    tracks: (j.songs || []).map((x) => ({ ...model.track(x, privileges.get(String(x.id))), album })),
  };
}

export async function artist({ id: value }) {
  const artistId = id(value);
  const [j, firstAlbums, simi] = await Promise.all([
    api(`/api/v1/artist/${artistId}`),
    api(`/api/artist/albums/${artistId}`, { limit: 100, offset: 0, total: true }),
    api("/api/discovery/simiArtist", { artistid: artistId }, { timeoutMs: 5000 }).catch(() => ({})),
  ]);
  const albums = (firstAlbums.hotAlbums || []).map(model.album);
  let more = Boolean(firstAlbums.more) && albums.length > 0;
  const seen = new Set(albums.map((a) => a.id));
  for (let offset = 100; more && offset < 500; offset += 100) {
    try {
      const next = await api(`/api/artist/albums/${artistId}`, { limit: 100, offset, total: true });
      const items = (next.hotAlbums || []).map(model.album);
      if (!items.length) break;
      for (const a of items) {
        if (a.id && !seen.has(a.id)) {
          seen.add(a.id);
          albums.push(a);
        }
      }
      more = Boolean(next.more);
    } catch (_) {
      break;
    }
  }
  return {
    artist: withImages(model.artist(j.artist)),
    tracks: (j.hotSongs || []).map((x) => model.track(x)),
    albums,
    related: (simi.artists || []).map(model.artist),
  };
}

export async function artistSongs({ id: value, sort = "hot", offset = 0, limit = 50 }) {
  const artistId = id(value);
  const order = sort === "time" || sort === "new" ? "time" : "hot";
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 50));
  const j = await api("/api/v1/artist/songs", {
    id: artistId,
    order,
    offset: offsetOf(offset),
    limit: pageSize,
    private_cloud: "true",
    work_type: 1,
  });
  const tracks = (j.songs || []).map((x) => model.track(x));
  return { tracks, total: Number(j.total) || tracks.length, more: Boolean(j.more) && tracks.length > 0 };
}

async function dailyTracks() {
  const j = await api("/api/v3/discovery/recommend/songs", {});
  return (j.data?.dailySongs || []).map((x) => model.track(x));
}

export async function playlist({ id: value }) {
  // 日推是插件内的只读列表，不是网易云歌单，不能传给普通歌单接口。
  if (typeof value === "string" && DAILY_PLAYLIST.test(value)) {
    requireAccount();
    const tracks = await dailyTracks();
    return {
      id: value, name: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"),
      imageUrl: tracks.find((track) => track.album?.imageUrl)?.album.imageUrl || "",
      fixed: true, mine: false, trackCount: tracks.length, tracks,
    };
  }
  const j = await api("/api/v6/playlist/detail", { id: id(value), n: 1000, s: 0 });
  if (!j.playlist) fail("unavailable", "歌单不存在，或没有访问权限");
  const p = j.playlist;
  const entries = (p.trackIds || []).map((x) => ({ id: String(x.id), added: model.timestamp(x.at) }));
  if (entries.length > 10000) fail("unsupported", "该歌单超过一万首，暂不支持一次载入，请拆分后再打开");
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const known = new Map((p.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
  const missing = [...new Set(entries.map((x) => x.id).filter((x) => !known.has(x)))];
  for (const track of await details(missing)) known.set(track.id, track);
  const tracks = entries.length
    ? entries.map(({ id: trackId, added }) => attachAdded(known.get(trackId), added))
    : [...known.values()];
  return { ...model.playlist(p, currentId()), station: HEARTBEAT, tracks, trackCount: p.trackCount ?? tracks.length };
}

export async function removeFromPlaylist({ id: value, trackIds = [] }) {
  requireAccount();
  const playlistId = id(value);
  const tracks = [...new Set(trackIds.map(id))];
  if (!tracks.length) return;
  await api("/api/playlist/manipulate/tracks", {
    op: "del",
    pid: playlistId,
    trackIds: JSON.stringify(tracks),
    imme: "true",
  });
}

export async function playlists() {
  const user = requireAccount();
  const key = likedKey(user.id);
  const result = [];
  // API 最多 1000 条一页；按 more 取完，不能静默丢失后面的歌单。
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    for (const x of items) {
      const mapped = model.playlist(x, user.id);
      if (mapped.fixed && mapped.id && likedKey(currentId()) === key) {
        likedPlaylistCache = { key, id: mapped.id };
      }
      result.push(mapped);
    }
    if (!j.more || !items.length) return result;
  }
  fail("unsupported", "账号歌单数量超过插件当前支持范围");
}

export async function createPlaylist({ name } = {}) {
  const user = requireAccount();
  const title = String(name || "").trim();
  if (!title) fail("unavailable", "歌单名称不能为空");
  const r = await api("/api/playlist/create", { name: title, privacy: 0, type: "NORMAL" });
  if (!r.playlist) fail("unavailable", "歌单创建失败，请稍后重试");
  return { ...model.playlist(r.playlist, user.id), mine: true, saved: false, fixed: false };
}

export async function renamePlaylist({ id: value, name }) {
  requireAccount();
  const title = String(name || "").trim();
  if (!title) fail("unavailable", "歌单名称不能为空");
  await api("/api/playlist/update/name", { id: id(value), name: title });
}

export async function updatePlaylist({ id: value, name, description, tags } = {}) {
  requireAccount();
  const playlistId = id(value);
  const title = String(name || "").trim();
  if (!title) fail("unavailable", "歌单名称不能为空");
  await api("/api/playlist/update/name", { id: playlistId, name: title });
  if (description !== undefined) {
    await api("/api/playlist/desc/update", { id: playlistId, desc: String(description ?? "").trim() });
  }
  if (Array.isArray(tags)) {
    const clean = tags.map((x) => String(x || "").trim()).filter(Boolean);
    try {
      await api("/api/playlist/tags/update", { id: playlistId, tags: clean.join(";") });
    } catch (e) {
      // Only fail on tag update if the user actually supplied tags (empty tags may be rejected by some accounts).
      if (clean.length > 0) throw e;
    }
  }
}

function decodeBase64(b64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i]);
    const b = chars.indexOf(clean[i + 1]);
    const c = clean[i + 2] === "=" ? -1 : chars.indexOf(clean[i + 2]);
    const d = clean[i + 3] === "=" ? -1 : chars.indexOf(clean[i + 3]);
    if (a < 0 || b < 0) break;
    out.push((a << 2) | (b >> 4));
    if (c >= 0) out.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) out.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(out);
}

export async function updatePlaylistCover({ id: value, dataBase64, mimeType, fileName } = {}) {
  requireAccount();
  const playlistId = id(value);
  const b64 = String(dataBase64 || "").trim();
  if (!b64) fail("unavailable", "图片数据为空");
  const mime = String(mimeType || "image/jpeg").toLowerCase();
  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  const baseName = String(fileName || `cover.${ext}`).replace(/^.*[\\/]/, "");
  const alloc = await api("/api/nos/token/alloc", {
    bucket: "yyimgs",
    ext,
    filename: baseName,
    local: false,
    nos_product: 0,
    type: "other",
  });
  const tokenRes = alloc?.result || alloc?.data || {};
  const objectKey = String(tokenRes.objectKey || "");
  const token = String(tokenRes.token || "");
  const docId = tokenRes.docId;
  if (!objectKey || !token || !docId) fail("unavailable", "无法获取网易云图片上传凭证");
  const encodedKey = encodeURIComponent(objectKey).replace(/%2F/g, "/");
  const uploadUrl = `https://nosup-hz1.127.net/yyimgs/${encodedKey}?offset=0&complete=true&version=1.0`;
  const bytes = decodeBase64(b64);
  const up = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "x-nos-token": token,
      "Content-Type": mime,
    },
    body: bytes,
  });
  if (!up || !up.ok) {
    fail("unavailable", t("封面上传失败（{status}）", { status: up?.status || "network" }));
  }
  const updated = await api("/api/playlist/cover/update", { id: playlistId, coverImgId: docId });
  let imageUrl = String(updated?.data?.url || updated?.url || "");
  if (!imageUrl) {
    try {
      const detail = await api("/api/v6/playlist/detail", { id: playlistId, n: 0, s: 0 });
      imageUrl = String(detail?.playlist?.coverImgUrl || "");
    } catch (_) {}
  }
  return { imageUrl };
}

export async function deletePlaylist({ id: value }) {
  requireAccount();
  await api("/api/playlist/remove", { ids: `[${id(value)}]` });
}

export async function savePlaylist({ id: value, on }) {
  requireAccount();
  await api(`/api/playlist/${on ? "subscribe" : "unsubscribe"}`, { id: id(value) });
}

export async function movePlaylistTrack({ id: value, from, to } = {}) {
  const user = requireAccount();
  const playlistId = id(value);
  if (![from, to].every((pos) => Number.isInteger(pos) && pos >= 0)) {
    fail("failed", "歌单曲目位置无效");
  }
  if (from === to) return;
  const r = await api("/api/v6/playlist/detail", { id: playlistId, n: 0, s: 8 });
  const p = r.playlist;
  if (!p) fail("unavailable", "歌单不存在，或没有访问权限");
  const info = model.playlist(p, user.id);
  if (!info.mine || info.fixed) fail("unsupported", "这个歌单不支持排序");
  const ids = (p.trackIds || []).map((x) => String(x.id));
  if (ids.length > 10000) fail("unsupported", "该歌单超过一万首，暂不支持一次载入，请拆分后再打开");
  if (from >= ids.length || to >= ids.length) fail("failed", "歌单曲目位置无效");
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved);
  await api("/api/playlist/manipulate/tracks", { pid: playlistId, trackIds: JSON.stringify(ids), op: "update" });
}

export async function reorderPlaylists({ ids = [], mine = true } = {}) {
  requireAccount();
  const wanted = [];
  const seen = new Set();
  for (const raw of Array.isArray(ids) ? ids : []) {
    const pid = id(raw);
    if (!seen.has(pid)) {
      seen.add(pid);
      wanted.push(pid);
    }
  }
  if (!wanted.length) return;
  const current = await playlists();
  const group = current.filter((p) => Boolean(p.mine) === Boolean(mine));
  const fixedIds = group.filter((p) => p.fixed).map((p) => String(p.id));
  const movableSet = new Set(group.filter((p) => !p.fixed).map((p) => String(p.id)));
  const ordered = [...fixedIds];
  const added = new Set(fixedIds);
  for (const pid of wanted) {
    if (movableSet.has(pid) && !added.has(pid)) {
      ordered.push(pid);
      added.add(pid);
    }
  }
  for (const p of group) {
    const pid = String(p.id);
    if (!added.has(pid)) {
      ordered.push(pid);
      added.add(pid);
    }
  }
  if (ordered.length <= 1) return;
  await api("/api/playlist/order/update", { ids: `[${ordered.join(",")}]` });
}

export async function followArtist({ id: value, on }) {
  requireAccount();
  const artistId = id(value);
  await api(`/api/artist/${on ? "sub" : "unsub"}`, { artistId, artistIds: `[${artistId}]` });
}

// Older hosts have no matcher. Preserve version text and require full credits
// and known timing. A moved phrase also needs the same album.
function legacyCatalogMatch(target, tracks) {
  const norm = value => String(value || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const credits = list => (list || []).map(a => norm(a?.name || a)).filter(Boolean).sort().join('\n');
  const title = norm(target.name);
  const words = title.split(' ');
  const artists = credits(target.artists);
  if (!artists || !(target.duration > 0)) return '';
  let moved = '';
  for (const t of tracks) {
    if (credits(t.artists) !== artists || !(t.duration > 0) || Math.abs(t.duration - target.duration) > 2000) continue;
    const other = norm(t.name);
    if (other === title) return String(t.id);
    if (words.length < 3 || !target.album || norm(t.album?.name) !== norm(target.album) ||
        /[()【】\[\]]|\b(live|remix|cover|instrumental)\b/i.test(title)) continue;
    if (words.some((_, i) => words.slice(i).concat(words.slice(0, i)).join(' ') === other)) moved = String(t.id);
  }
  return moved;
}

async function matchExternalTrackId(ext) {
  if (!ext || typeof ext !== "object") return "";
  if (ext.source === "netease" && /^\d+$/.test(String(ext.id || ""))) return String(ext.id);
  const title = String(ext.name || "").trim();
  if (!title) return "";
  const artists = (Array.isArray(ext.artists) ? ext.artists : []).map((a) => String(a || "").trim()).filter(Boolean);
  const pool = [];
  const queries = artists[0] ? [title + ' ' + artists[0], title] : [title];
  for (const query of queries) {
    const result = await search({ query, kind: 'tracks', offset: 0 });
    for (const t of result?.tracks || []) {
      if (t?.id && /^\d+$/.test(String(t.id))) pool.push(t);
    }
    if (!pool.length) continue;
    const id = typeof host.matchTracks === 'function'
      ? host.matchTracks(ext, pool).find(row => row.write === true)?.id
      : legacyCatalogMatch(ext, pool);
    if (id && pool.some(t => String(t.id) === String(id))) return String(id);
  }
  return '';
}

export async function addToPlaylist({ id: value, trackIds = [], externalTracks = [] }) {
  requireAccount();
  const playlistId = id(value);
  const resolved = [];
  for (const rawId of Array.isArray(trackIds) ? trackIds : []) resolved.push(id(rawId));
  const exts = Array.isArray(externalTracks) ? externalTracks : [];
  for (const ext of exts) {
    const matched = await matchExternalTrackId(ext);
    if (matched) resolved.push(matched);
  }
  const tracks = [...new Set(resolved)];
  if (!tracks.length) {
    if (exts.length) fail("unavailable", "网易云曲库未找到该歌曲，无法添加到歌单");
    return;
  }
  await api("/api/playlist/manipulate/tracks", {
    op: "add",
    pid: playlistId,
    trackIds: JSON.stringify(tracks),
    imme: "true",
  });
}

// 「我喜欢的音乐」歌单封面跟着最新收藏的歌走，按收藏列表的 5 分钟节奏过期；
// 永久缓存会让换歌后的首页一直显示过去的封面。
async function likedCover(listId) {
  const cached = cacheGet("likedCover");
  if (typeof cached === "string" && Date.now() - (cacheGet("likedCoverAt") || 0) < LIKED_PAGE_TTL) return cached;
  // 记下请求发出时的失效代次：期间收藏或退出登录，这份响应就不该再进缓存。
  const key = likedKey(currentId());
  const j = await api("/api/v6/playlist/detail", { id: listId, n: 0, s: 0 });
  const cover = String(j.playlist?.coverImgUrl || "");
  if (likedKey(currentId()) === key) {
    cacheSet("likedCover", cover);
    cacheSet("likedCoverAt", Date.now());
  }
  return cover;
}

// 收藏时间由「我喜欢的音乐」歌单的 trackIds[].at 提供；like/get 只返回 id，顺序不是收藏时间。
async function likedOrder(user) {
  const key = likedKey(user.id);
  const listId = await likedPlaylistId(user);
  if (!listId || likedKey(currentId()) !== key) return null;
  let j;
  try {
    // n=0 只要 trackIds，不把整张歌单的歌曲详情一起拉下来。
    j = await api("/api/v6/playlist/detail", { id: listId, n: 0, s: 0 });
  } catch (e) {
    // 缓存的歌单编号失效时清掉，下次重新查找；登录问题仍然原样上报。
    if (e.code === "signIn") throw e;
    if (likedKey(currentId()) === key) cacheRemove("likedListId");
    return null;
  }
  const items = (j.playlist?.trackIds || []).map((x) => [String(x.id), Number(x.at) || 0]);
  if (!items.length) return null;
  // 最新收藏在前；没有时间戳的条目排在最后，并保持接口原有顺序。
  items.sort((a, b) => b[1] - a[1]);
  return items.map(([value]) => value);
}

async function likedIds() {
  const user = requireAccount();
  const key = likedKey(user.id);
  const cached = cacheGet("likedIds");
  if (Array.isArray(cached) && Date.now() - (cacheGet("likedAt") || 0) < LIKED_TTL) return cached;
  const j = await api("/api/song/like/get", { uid: user.id });
  const ids = (j.ids || []).map(String);
  if (likedKey(currentId()) === key) {
    cacheSet("likedIds", ids);
    cacheSet("likedAt", Date.now());
  }
  return ids;
}

async function likedPlaylistId(user) {
  const key = likedKey(user.id);
  if (likedPlaylistCache?.key === key) return likedPlaylistCache.id;
  const stored = cacheGet("likedListId");
  if (stored) {
    if (likedKey(currentId()) === key) likedPlaylistCache = { key, id: String(stored) };
    return String(stored);
  }
  // 扫描开始时的失效代次：期间收藏或退出登录，列表里的封面就不要再写回。
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    const found = items.find((x) => isLikedPlaylist(x, user.id));
    if (found?.id != null) {
      const value = String(found.id);
      if (likedKey(currentId()) === key) {
        likedPlaylistCache = { key, id: value };
        cacheSet("likedListId", value);
        // 列表里顺手就有封面，省一次详情请求；记下时间，过期后照常重新取。
        if (found.coverImgUrl) {
          cacheSet("likedCover", String(found.coverImgUrl));
          cacheSet("likedCoverAt", Date.now());
        }
      }
      return value;
    }
    if (!j.more || !items.length) return "";
  }
  return "";
}

async function likedSnapshot(refresh) {
  const user = requireAccount();
  const key = likedKey(user.id);
  const ttl = refresh ? LIKED_TTL : LIKED_PAGE_TTL;
  if (likedCache?.key === key && Date.now() - likedCache.fetchedAt < ttl) return likedCache;
  let entries = null;
  let known = new Map();
  const playlistId = await likedPlaylistId(user);
  if (likedKey(currentId()) !== key) return { key, fetchedAt: Date.now(), entries: [], known };
  if (playlistId) {
    // n=0 只要 trackIds 和收藏时间，详情按页再补；接口不保证顺序，按收藏时间倒序排。
    const j = await api("/api/v6/playlist/detail", { id: id(playlistId), n: 0, s: 0 });
    const p = j.playlist;
    if (p && Array.isArray(p.trackIds) && p.trackIds.length) {
      entries = p.trackIds
        .map((x) => ({ id: String(x.id), at: Number(x.at) || 0, added: model.timestamp(x.at) }))
        .sort((a, b) => b.at - a.at)
        .map(({ id: trackId, added }) => ({ id: trackId, added }));
      const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
      known = new Map((p.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
    } else if (p && !Number(p.trackCount) && Array.isArray(p.trackIds)) {
      entries = [];
    }
  }
  // 找不到红心歌单或详情缺少曲目编号时，回退到喜欢编号列表接口。
  if (likedKey(currentId()) !== key) return { key, fetchedAt: Date.now(), entries: [], known };
  if (!entries) {
    entries = (await likedIds()).map((trackId) => ({ id: trackId, added: "" }));
    known = new Map();
  }
  const snapshot = { key, fetchedAt: Date.now(), entries, known };
  if (likedKey(currentId()) === key) {
    likedCache = snapshot;
    // likedIds 的短缓存跟着排序结果走，isLiked 这类查询不用重新打接口。
    cacheSet("likedIds", entries.map((x) => x.id));
    cacheSet("likedAt", Date.now());
  }
  return snapshot;
}

export async function liked({ offset = 0 }) {
  const start = offsetOf(offset);
  const snapshot = await likedSnapshot(start === 0);
  const slice = snapshot.entries.slice(start, start + PAGE);
  const missing = [...new Set(slice.map((x) => x.id).filter((x) => !snapshot.known.has(x)))];
  for (const track of await details(missing)) snapshot.known.set(track.id, track);
  return {
    tracks: slice.map(({ id: trackId, added }) => attachAdded(snapshot.known.get(trackId), added)),
    more: start + PAGE < snapshot.entries.length,
  };
}

export async function isLiked({ ids = [] }) {
  if (!hasSession()) return Object.fromEntries(ids.map((x) => [x, false]));
  const set = new Set(await likedIds());
  return Object.fromEntries(ids.map((x) => [x, set.has(String(x))]));
}

// 3.2.0 按 images 选尺寸（画 ≤256 用 small、≤512 用 medium，更大用 large），imageUrl 只当键：
// 只给 imageUrl 时 App 会去下原图——又慢又拿不到方形缩略。
const AVATAR_TIERS = { small: 256, medium: 512, large: 1024 };

function sizedImages(url) {
  if (!url) return undefined;
  const at = (px) => `${url}${url.includes("?") ? "&" : "?"}param=${px}y${px}`;
  return { small: at(AVATAR_TIERS.small), medium: at(AVATAR_TIERS.medium), large: at(AVATAR_TIERS.large) };
}

function withImages(artist) {
  const images = sizedImages(artist.imageUrl);
  return images ? { ...artist, images } : artist;
}

// 3.2.0 起 App 的艺人标签只展示关注艺人，不再请求 library({ kind: "artists" })。
export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  requireAccount();
  const j = await api("/api/artist/sublist", { offset, limit, total: true });
  const artists = (Array.isArray(j.data) ? j.data : []).map((x) => withImages(model.artist(x)));
  // 分页标志是 hasMore（不是 more）：漏读它，宿主翻完第一页就停，只显示 50 个。
  return { artists, more: Boolean(j.hasMore) && artists.length > 0 };
}

// 导出 library 后，App 音乐库的 tracks / albums 标签都改走这里：分别复用喜欢与收藏专辑的数据；
// 别的 kind 给空页，不报错。
export async function library({ kind = "tracks", offset = 0 }) {
  if (kind === "tracks") return liked({ offset });
  if (kind === "albums") {
    // 收藏专辑本是非分页数组约定；库接口需要 { albums, more } 对象。
    const albums = await savedAlbums({ offset });
    return { albums, more: albums.length === PAGE };
  }
  return { [kind]: [], more: false };
}

export async function like({ id: value, on }) {
  requireAccount();
  await api("/api/radio/like", { alg: "itembased", trackId: id(value), like: Boolean(on), time: "3" });
  likedCache = null;
  cacheRemove("likedIds", "likedAt");
  // 最新收藏会换掉歌单封面：清掉旧值，并让在途的封面请求不再写回。
  dropLikedCover();
}

// 心动模式：接着当前歌曲继续推荐。接口只认「我喜欢的音乐」歌单作为上下文，seed 是接着哪首放。
const HEARTBEAT = "heartbeat";
const ROAM = "roam";
const PERSONAL_RADAR = "3136952023"; // 私人雷达歌单：官方的个性化雷达入口

async function heartbeatSeed() {
  try {
    const [played] = await recent();
    if (played?.id) return String(played.id);
  } catch (e) {
    if (e.code === "signIn") throw e;
  }
  const [liked] = await likedIds();
  if (liked) return String(liked);
  fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
}

export async function station({ id: value = "", seed = "" }) {
  // 私人漫游：客户端的私人 FM，不需要 seed，翻页即换一批。
  if (String(value).split(":")[0] === ROAM) {
    requireAccount();
    const j = await api("/api/v1/radio/get", {});
    const tracks = (j.data || []).filter((x) => x?.id).map((x) => model.track(x, x.privilege));
    if (!tracks.length) fail("unavailable", "私人漫游暂时没有可推荐的歌曲");
    return { tracks, more: true };
  }
  if (String(value).split(":")[0] !== HEARTBEAT) fail("unsupported", "不支持这个电台");
  const user = requireAccount();
  const explicit = Boolean(seed);
  const start = seed ? id(seed) : await heartbeatSeed();
  const playlistId = await likedPlaylistId(user);
  if (!playlistId) fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
  const j = await api("/api/playmode/intelligence/list", {
    songId: start, type: "fromPlayOne", playlistId, startMusicId: start, count: 100,
  });
  const seen = new Set([start]);
  const tracks = [];
  // 把 seed 放在队首：宿主换队列时看到队首就是正在播放的歌，会接着播完它（不重新加载），
  // 播完后自然进入推荐。续批时 seed 是队列最后一首，宿主追加时会按 key 去重。
  if (explicit) {
    try {
      const [lead] = await details([start]);
      if (lead && !lead.unavailable) tracks.push(lead);
    } catch (e) {
      if (e.code === "signIn") throw e;
    }
  }
  // 接口返回 { id, recommended, songInfo } 的列表；songInfo 是 v3 歌曲数据，去重并跳过 seed 本身。
  for (const item of j.data || []) {
    const song = item?.songInfo;
    if (!song?.id || seen.has(String(song.id))) continue;
    seen.add(String(song.id));
    tracks.push(model.track(song, song.privilege));
  }
  if (!tracks.length) fail("unavailable", "心动模式暂时没有可推荐的歌曲");
  return { tracks, more: true };
}

export async function savedAlbums({ offset = 0 }) {
  requireAccount();
  const j = await api("/api/album/sublist", { limit: PAGE, offset: offsetOf(offset), total: true });
  // 音乐库的原始数据读取路径要求数组；返回空数组时结束分页。
  return (j.data || []).map((x) => ({ ...model.album(x), saved: true }));
}

export async function saveAlbum({ id: value, on }) {
  requireAccount();
  await api(`/api/album/${on ? "sub" : "unsub"}`, { id: id(value) });
}

export async function recent() {
  requireAccount();
  const j = await api("/api/play-record/song/list", { limit: 50 });
  return (j.data?.list || []).filter((x) => x.data?.id).map((x) => model.track(x.data));
}

// 首页结构照网易云客户端：/api/homepage/block/page 的推荐流打底，
// 再补客户端首页有而 feed 里没有的（每日推荐、私人雷达、榜单精选）。
async function feedBlocks() {
  const j = await api("/api/homepage/block/page", { refresh: false, cursor: "" });
  return j.data?.blocks || [];
}

const feedResources = (b) => (b.creatives || []).flatMap((c) => c.resources || []);
const feedTitle = (b) => ((b.uiElement?.subTitle?.title) || "").trim();

function feedPlaylist(r, split = false) {
  const ui = r.uiElement || {};
  const ext = r.resourceExtInfo || {};
  const raw = (ui.mainTitle?.title) || "";
  const s = String(raw).trim();
  const i = s.indexOf("|");
  const [name, subtitle] = split && i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : [s, ""];
  return {
    id: String(r.resourceId), name, subtitle,
    imageUrl: String(ui.image?.imageUrl || "").replace(/^http:\/\//, "https://"),
    plays: ext.playCount || 0,
  };
}

function feedSong(r) {
  const ext = r.resourceExtInfo || {};
  const song = ext.songData || ext.song;
  if (!song) return null;
  const track = model.track(song, ext.songPrivilege);
  if (!track.album.imageUrl) {
    track.album = { ...track.album, imageUrl: String(r.uiElement?.image?.imageUrl || "").replace(/^http:\/\//, "https://") };
  }
  return track;
}

// 客户端首页的「按你口味推荐」雷达歌单用feed里给的名字；官方账号下其余的雷达补齐。
const OFFICIAL_RADAR_OWNER = "1463586082";
let radarCache = null;
function officialRadars() {
  if (!radarCache) {
    radarCache = api("/api/user/playlist", { uid: OFFICIAL_RADAR_OWNER, limit: 1000, offset: 0 })
      .then((r) => (r.playlist || []).filter((p) => /雷达/.test(p.name)))
      .catch((e) => {
        radarCache = null;
        throw e;
      });
  }
  return radarCache;
}

export async function home() {
  const j = await api("/api/personalized/playlist", { limit: 24, total: true, n: 1000 });
  const sections = [];
  let featured = 0;
  if (hasSession()) {
    // 宿主把前两个 Mode 画成大卡、第三个起画成小行。小行一行放 3 个，所以这里排成
    // 「心动模式 / 我喜欢的音乐 / 最近播放」正好填满一行；前两张大卡用每日推荐和推荐歌单填。
    const extra = [];
    const account = host.storage.get("account");
    if (account?.id) {
      // 记下这次取封面的会话：请求在途时切换账号，A 的歌单编号和封面都不能算到 B 头上。
      const key = likedKey(account.id);
      const sameSession = () => likedKey(currentId()) === key;
      try {
        const listId = await likedPlaylistId(account);
        if (listId && sameSession()) {
          let cover = "";
          try { cover = await likedCover(listId); } catch (_) { /* 封面拿不到就留空 */ }
          if (sameSession()) {
            extra.push({ title: t("我喜欢的音乐"), subtitle: t("从你收藏的歌曲继续"), playlist: listId, imageUrl: cover });
          }
        }
      } catch (_) { /* 取不到就不放这一行 */ }
    }
    try {
      const tracks = (await recent()).slice(0, 50);
      if (tracks.length) extra.push({ title: t("最近播放"), subtitle: t("接着上次的收听"), tracks });
    } catch (_) { /* 最近播放取不到就不放这一行 */ }
    // 私人漫游：客户端首页的常驻入口。
    extra.push({ title: t("私人漫游"), subtitle: t("根据你的口味无限推荐"), station: ROAM });

    const heroes = [];
    let daily = false;
    try {
      const tracks = await dailyTracks();
      if (tracks.length) {
        heroes.push({ title: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"), playlist: dailyPlaylistId(), tracks });
        daily = true;
      }
    } catch (e) {
      if (e.code === "signIn") throw e;
    }
    // 私人雷达：和客户端一样用大卡，今天的第一首做副标题。
    try {
      const radar = await api("/api/v6/playlist/detail", { id: PERSONAL_RADAR, n: 1000, s: 0 });
      const p = radar.playlist;
      if (p) {
        const first = (p.tracks || [])[0];
        heroes.push({
          title: t("私人雷达"),
          subtitle: first ? t("今天从「{name}」听起", { name: first.name || "" }) : t("每天更新 35 首"),
          playlist: PERSONAL_RADAR,
          imageUrl: String(p.coverImgUrl || "").replace(/^http:\/\//, "https://"),
        });
      }
    } catch (_) { /* 雷达取不到就用推荐歌单补位 */ }
    const playlists = (j.result || []).map((x) => model.playlist(x, currentId()));
    while (heroes.length < 2 && featured < playlists.length) {
      const p = playlists[featured++];
      heroes.push({ title: p.name, subtitle: p.owner, playlist: p.id, imageUrl: p.imageUrl });
    }
    while (heroes.length < 2 && extra.length) heroes.push(extra.shift());
    sections.push({ style: "modes", modes: [...heroes, { title: t("心动模式"), subtitle: t("接着当前歌曲继续推荐"), station: HEARTBEAT }, ...extra] });
    if (!daily) sections.push({ title: t("每日推荐"), links: [{ title: t("每日推荐歌曲"), page: "daily", subtitle: t("根据你的听歌喜好更新") }] });

    // 推荐流：推荐歌单、为你推荐的歌曲、雷达歌单，顺序照客户端首页。
    let feed = [];
    try {
      feed = await feedBlocks();
    } catch (_) { /* feed 失败时退回个性化歌单 */ }
    const by = new Map(feed.map((b) => [b.blockCode, b]));
    const rcmd = by.get("HOMEPAGE_BLOCK_PLAYLIST_RCMD");
    const seen = new Set();
    const lists = [
      ...(rcmd ? feedResources(rcmd).map((r) => feedPlaylist(r)) : []),
      ...playlists.slice(featured),
    ].filter((p) => p.id && !seen.has(String(p.id)) && seen.add(String(p.id)));
    if (lists.length) sections.push({ title: t("推荐歌单"), style: "shelf", playlists: lists.slice(0, 24) });

    const style = by.get("HOMEPAGE_BLOCK_STYLE_RCMD");
    if (style) {
      const raw = feedResources(style).map(feedSong).filter(Boolean);
      try {
        const hydrated = await details([...new Set(raw.map((x) => x.id))]);
        const full = new Map(hydrated.filter((x) => x.name && x.name !== t("歌曲暂不可用")).map((x) => [x.id, x]));
        const tracks = raw.map((x) => full.get(x.id) || x);
        if (tracks.length) sections.push({ title: feedTitle(style) || t("为你推荐"), style: "songs", tracks: tracks.slice(0, 24) });
      } catch (_) {
        if (raw.length) sections.push({ title: feedTitle(style) || t("为你推荐"), style: "songs", tracks: raw.slice(0, 24) });
      }
    }

    const mgc = by.get("HOMEPAGE_BLOCK_MGC_PLAYLIST");
    let radars = [];
    try {
      radars = await officialRadars();
    } catch (_) { /* 官方雷达取不到就只放 feed 里的 */ }
    const radarSeen = new Set();
    const radarLists = [
      ...(mgc ? feedResources(mgc).map((r) => feedPlaylist(r, true)) : []),
      ...radars.map((p) => {
        const s = String(p.name || "").trim();
        const i = s.indexOf("|");
        return {
          id: String(p.id),
          name: i > 0 ? s.slice(0, i).trim() : s,
          subtitle: i > 0 ? s.slice(i + 1).trim() : "",
          imageUrl: String(p.coverImgUrl || "").replace(/^http:\/\//, "https://"),
          plays: p.playCount || 0,
        };
      }),
    ].filter((p) => p.id && !radarSeen.has(String(p.id)) && radarSeen.add(String(p.id)));
    if (radarLists.length) sections.push({ title: (mgc && feedTitle(mgc)) || t("雷达歌单"), style: "shelf", playlists: radarLists });
  } else {
    sections.push({ title: t("推荐歌单"), style: "shelf", playlists: (j.result || []).map((x) => model.playlist(x, currentId())) });
  }
  // 榜单精选：客户端首页的歌单榜前几名，前三名可见。
  try {
    const tops = await api("/api/toplist/detail");
    const charts = (tops.list || [])
      .filter((x) => x.tracks && x.tracks.length)
      .slice(0, 4)
      .map((x) => ({
        ...model.playlist(x, currentId()),
        description: x.updateFrequency || "",
        tracks: x.tracks.slice(0, 3).map((song, i) => ({
          id: `${x.id}-${i}`,
          name: song.first || "",
          artists: [{ id: "", name: song.second || "" }],
        })),
      }));
    if (charts.length) sections.push({ title: t("榜单精选"), style: "charts", playlists: charts });
  } catch (_) { /* 榜单取不到就省略 */ }
  sections.push({ title: t("发现音乐"), links: [{ title: t("排行榜"), page: "chart" }, { title: t("最新专辑"), page: "new-albums" }, { title: t("歌单广场"), page: "square" }] });
  return { title: t("网易云音乐"), sections };
}

// ── 发现 ──
// 照搬网易云客户端「发现」的结构：精选、歌单广场、排行榜和一排风格频道。
// page 形如「tab:参数」；云盘页保留「cloud[:偏移]」的旧格式，宿主导航直接指向它。

const FEATURED_OFFICIAL = "1463586082"; // 「云音乐官方歌单」账号：官方歌单和雷达歌单都在这里
let officialCache = null;
let catalogueCache = null;

function splitTitle(raw) {
  // 雷达歌单的名字是「华语私人雷达 | 最懂你的华语推荐 每日更新35首」，标题和说明分开显示
  const s = String(raw || "").trim();
  const i = s.indexOf("|");
  return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : [s, ""];
}

function cover(u, size = 512) {
  const url = String(u || "").replace(/^http:\/\//, "https://").split("?")[0];
  return /\.music\.126\.net\//.test(url) ? `${url}?param=${size}y${size}` : url;
}

function featuredPlaylist(x) {
  const [name, subtitle] = splitTitle(x.name);
  return {
    id: String(x.id), name, imageUrl: cover(x.coverImgUrl || x.picUrl),
    subtitle, plays: x.playCount || 0,
    description: x.description || "", owner: x.creator?.nickname || "",
    trackCount: x.trackCount || 0,
  };
}

function officialLists() {
  if (!officialCache) {
    officialCache = api("/api/user/playlist", { uid: FEATURED_OFFICIAL, limit: 1000, offset: 0 })
      .then((r) => r.playlist || [])
      .catch((e) => {
        officialCache = null;
        throw e;
      });
  }
  return officialCache;
}

// 客户端「精选」里的官方歌单是按人挑的，接口没公开。官方账号下播放量高的几张
// 基本就是每周更新的那些（一周新歌、流行趋势…）。
async function officialPicks() {
  return (await officialLists())
    .filter((p) => !/雷达/.test(p.name) && p.playCount >= 1e6)
    .sort((a, b) => b.updateTime - a.updateTime)
    .slice(0, 18)
    .map(featuredPlaylist);
}

async function newSongs() {
  const j = await api("/api/personalized/newsong", { limit: 24 });
  const songs = (j.result || []).map((x) => x.song).filter(Boolean);
  return hydrate(songs);
}

// 歌曲列表补详情（专辑封面、可播性），拿不到详情就退回原始数据。
async function hydrate(songs) {
  if (!songs || !songs.length) return [];
  let full = [];
  try {
    full = await details(songs.map((s) => String(s.id)).filter((x) => /^\d+$/.test(x)));
  } catch (_) { /* 详情失败就用原始数据 */ }
  // details 对缺失的 id 补的是占位曲，不能拿它覆盖原始数据。
  const by = new Map(full.filter((x) => x.name && x.name !== t("歌曲暂不可用")).map((x) => [x.id, x]));
  return songs.map((s) => by.get(String(s.id)) || model.track(s, s.privilege));
}

async function settledJobs(jobs) {
  const parts = await Promise.allSettled(jobs);
  const out = parts.map((p) => (p.status === "fulfilled" ? p.value : null));
  if (out.every((x) => !x || !x.length)) {
    const failed = parts.find((p) => p.status === "rejected");
    if (failed) throw failed.reason;
  }
  return out;
}

// 首页风格的榜单卡：带前三名。/api/toplist/detail 返回各榜前三名曲目。
async function chartCards(limit = 0) {
  const j = await api("/api/toplist/detail");
  const list = (j.list || []).filter((x) => x.tracks && x.tracks.length);
  return (limit ? list.slice(0, limit) : list).map((x) => ({
    ...model.playlist(x, currentId()),
    description: x.updateFrequency || "",
    tracks: x.tracks.slice(0, 3).map((song, i) => ({
      id: `${x.id}-${i}`,
      name: song.first || "",
      artists: [{ id: "", name: song.second || "" }],
    })),
  }));
}

// 精选 tab：官方歌单、最新音乐、榜单精选，和客户端「精选」一致。
async function featureTab() {
  const [lists, songs, tops] = await settledJobs([officialPicks(), newSongs(), chartCards(4)]);
  const sections = [];
  if (lists && lists.length) sections.push({ title: t("官方歌单"), style: "shelf", playlists: lists });
  if (songs && songs.length) sections.push({ title: t("最新音乐"), style: "songs", tracks: songs });
  if (tops && tops.length) sections.push({ title: t("排行榜"), style: "charts", playlists: tops });
  return { title: t("精选"), sections };
}

// 歌单广场：一排常用分类，后面「更多分类」按语种/风格/场景/情感/主题分组。
const SQUARE = ["推荐", "官方", "精品", "华语", "流行", "摇滚", "民谣", "电子", "轻音乐"];

function catalogue() {
  if (!catalogueCache) {
    catalogueCache = api("/api/playlist/catalogue").catch((e) => {
      catalogueCache = null;
      throw e;
    });
  }
  return catalogueCache;
}

async function squareTab(cat) {
  const chip = (c) => ({ title: t(c), page: `square:${c}`, selected: c === cat });
  const [lists, cats] = await Promise.all([
    cat === "推荐"
      ? api("/api/personalized/playlist", { limit: 60, total: true }).then((r) => r.result || [])
      : cat === "官方"
        ? officialLists().then((xs) => xs.filter((p) => !/雷达/.test(p.name)).sort((a, b) => b.playCount - a.playCount).slice(0, 60))
        : cat === "精品"
          ? api("/api/playlist/highquality/list", { cat: "全部", limit: 60 }).then((r) => r.playlists || [])
          : api("/api/playlist/list", { cat, order: "hot", limit: 60, offset: 0, total: true }).then((r) => r.playlists || []),
    catalogue().catch(() => null),
  ]);
  const row = SQUARE.map(chip);
  if (!SQUARE.includes(cat)) row.push(chip(cat));
  if (cats && cats.sub) {
    const groups = Object.entries(cats.categories || {}).map(([k, title]) => ({
      title: t(title),
      options: cats.sub.filter((x) => String(x.category) === k).map((x) => chip(x.name)),
    }));
    row.push({ title: t("更多分类"), page: "", groups });
  }
  return {
    title: t("歌单广场"),
    filters: [row],
    sections: [{ title: "", style: "grid", playlists: lists.map((x) => model.playlist(x, currentId())) }],
  };
}

// 排行榜 tab：官方榜带前三名，其余按分组只给封面。
async function chartTab() {
  const j = await api("/api/toplist/detail/v2");
  const sections = [];
  for (const g of j.data || []) {
    const list = (g.list || []).filter((x) => x.id && x.targetType === "PLAYLIST");
    if (!list.length) continue;
    if (g.displayType === "TOP_3") {
      sections.push({
        title: g.name,
        style: "charts",
        playlists: list.map((x) => ({
          id: String(x.id), name: x.name, imageUrl: cover(x.coverUrl),
          description: x.updateFrequency || "",
          tracks: (x.tracks || []).slice(0, 3).map((song, i) => ({ id: `${x.id}-${i}`, name: song.first || "", artists: [{ id: "", name: song.second || "" }] })),
        })),
      });
    } else {
      sections.push({
        title: g.name,
        style: "grid",
        playlists: list.map((x) => ({ id: String(x.id), name: x.name, imageUrl: cover(x.coverUrl || x.firstCoverUrl), subtitle: x.updateFrequency || "" })),
      });
    }
  }
  return { title: t("排行榜"), sections };
}

// 风格频道在客户端里是单独搭的页面，接口没公开，这里用同名的歌单分类代替。
const STYLES = [
  ["欧美", "欧美"], ["情歌", "浪漫"], ["出行", "旅行"], ["R&B", "R&B/Soul"], ["放松", "放松"],
  ["驾车", "驾车"], ["摇滚", "摇滚"], ["跑步", "运动"], ["说唱", "说唱"], ["电音", "电子"],
  ["OST", "影视原声"], ["舞蹈", "舞曲"], ["乡村乐", "乡村"], ["经典", "经典"], ["粤语", "粤语"],
  ["K-Pop", "韩语"], ["日语", "日语"], ["游戏", "游戏"], ["轻音乐", "轻音乐"], ["二次元", "ACG"],
  ["古典", "古典"], ["儿歌", "儿童"], ["爵士", "爵士"], ["民谣", "民谣"], ["拉丁", "拉丁"],
  ["国风", "古风"], ["蓝调", "蓝调"], ["乐器", "器乐"], ["华语", "华语"], ["专注", "学习"],
];

// 顶部分类卡：精选、歌单广场、排行榜、我的云盘，后面是风格频道。
const TABS = [
  ["精选", "feature"], ["歌单广场", "square"], ["排行榜", "chart"], ["我的云盘", "cloud"],
  ...STYLES.map(([title]) => [title, `style:${title}`]),
];

function discoverTabs(active) {
  return TABS.map(([title, page]) => ({ title: t(title), page, selected: page === active }));
}

async function styleTab(name) {
  const cat = (STYLES.find(([title]) => title === name) || [name, name])[1];
  const [best, hot] = await settledJobs([
    api("/api/playlist/highquality/list", { cat, limit: 18 }).then((r) => (r.playlists || []).map((x) => model.playlist(x, currentId()))),
    api("/api/playlist/list", { cat, order: "hot", limit: 48, offset: 0, total: true }).then((r) => (r.playlists || []).map((x) => model.playlist(x, currentId()))),
  ]);
  const sections = [];
  if (best && best.length) sections.push({ title: t("精品歌单"), style: "shelf", playlists: best });
  if (hot && hot.length) sections.push({ title: t("热门歌单"), style: "grid", playlists: hot });
  return { title: t(name), sections };
}

async function cloudPage(page) {
  requireAccount();
  const rawOffset = page === "cloud" ? "0" : page.slice(6);
  if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) fail("unsupported", "不支持这个发现页面");
  const offset = Number(rawOffset);
  const j = await api("/api/v1/cloud/get", { limit: PAGE, offset });
  if (!Array.isArray(j.data)) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  const next = offset + j.data.length;
  const more = j.data.length > 0 && (j.hasMore == null ? Number(j.count) > next : j.hasMore === true || j.hasMore === 1);
  const sections = [{ title: t("我的云盘"), tracks: j.data.map((x) => model.cloudTrack(x)), empty: t("云盘中还没有歌曲") }];
  const links = [];
  if (offset > 0) links.push({ title: t("上一页"), page: `cloud:${Math.max(0, offset - PAGE)}` });
  if (more) links.push({ title: t("下一页"), page: `cloud:${next}` });
  if (links.length) sections.push({ links });
  return {
    title: t("我的云盘"), sections,
    tabs: discoverTabs("cloud"),
    // 新版宿主的发现页通过 filters 翻页，保留 links 兼容旧版页面。
    filters: links.length ? [links] : [],
  };
}

export async function browse({ page = "" }) {
  // 云盘（含分页）和每日推荐保留独立页面；其余按客户端发现的 tab 结构走。
  if (page === "cloud" || page.startsWith("cloud:")) return cloudPage(page);
  if (page === "daily") {
    requireAccount();
    return { title: t("每日推荐歌曲"), sections: [{ tracks: await dailyTracks() }] };
  }
  if (page === "new-albums") {
    const j = await api("/api/discovery/newAlbum");
    return { title: t("最新专辑"), sections: [{ style: "grid", albums: (j.albums || []).map(model.album) }] };
  }
  // 旧的分类分页链接（playlists:分类:偏移）重定向进歌单广场，保持首页入口可用。
  if (page.startsWith("playlists:")) {
    const [, category = "全部"] = page.split(":");
    const body = await squareTab(category);
    return { tabs: discoverTabs("square"), ...body };
  }
  const [tab, ...rest] = String(page || "feature").split(":");
  const arg = rest.join(":");
  if (!["feature", "square", "chart", "style"].includes(tab)) fail("unsupported", "不支持这个发现页面");
  const active = tab === "style" ? `style:${arg || STYLES[0][0]}` : tab;
  const body = await (tab === "square" ? squareTab(arg || "推荐")
    : tab === "chart" ? chartTab()
    : tab === "style" ? styleTab(arg || STYLES[0][0])
    : featureTab());
  return { tabs: discoverTabs(active), ...body };
}

const QUALITY_LEVELS = {
  hires: "hires",
  lossless: "lossless",
  high: "exhigh",
  standard: "standard",
};
const QUALITY_FALLBACK_ORDER = Object.keys(QUALITY_LEVELS);
const QUALITY_DISPLAY_ORDER = ["standard", "high", "lossless", "hires"];
const QUALITY_DETAIL_FIELD = {
  standard: "l",
  high: "h",
  lossless: "sq",
  hires: "hr",
};
// Keep NetEase's platform-processed privilege levels (jyeffect/sky/jymaster) in
// QUALITY_RANK solely so comparing priv.plLevel/maxBrLevel against hires (4)
// still treats SVIP accounts as eligible for original Hi-Res audio.
const QUALITY_RANK = {
  none: 0,
  standard: 1,
  higher: 2,
  exhigh: 2,
  high: 2,
  lossless: 3,
  hires: 4,
  jyeffect: 5,
  sky: 6,
  jymaster: 7,
};
const LEGACY_PROCESSED_QUALITY = new Set(["jyeffect", "sky", "jymaster"]);

function normalizeQualityId(level) {
  const s = String(level || "").toLowerCase();
  if (s === "exhigh" || s === "higher") return "high";
  if (LEGACY_PROCESSED_QUALITY.has(s)) return "hires";
  if (QUALITY_FALLBACK_ORDER.includes(s)) return s;
  return s || "high";
}

export async function qualities({ id: value, signal, matching = false }) {
  const songId = id(value);
  const fallbackAll = () => QUALITY_DISPLAY_ORDER.map((q) => ({ id: q, available: true }));
  const [detailRes, privRes] = await Promise.allSettled([
    api("/api/song/music/detail/get", { songId }, { persist: false, signal }),
    api("/api/v3/song/detail", { c: JSON.stringify([{ id: songId }]) }, { persist: false, signal }),
  ]);
  const detail = detailRes.status === "fulfilled" ? detailRes.value?.data || null : null;
  const priv = privRes.status === "fulfilled" ? privRes.value?.privileges?.[0] || null : null;
  if (!detail && !priv && matching) throw detailRes.reason || privRes.reason || new Error("missing quality data");
  if (!detail && !priv) return fallbackAll();

  const hasTier = (info) => matching ? Number(info?.br) > 0 || Number(info?.size) > 0 : Boolean(info);
  const hasDetail = Boolean(detail && Object.values(QUALITY_DETAIL_FIELD).some((k) => hasTier(detail[k])));
  const plLevel = priv?.plLevel ? String(priv.plLevel).toLowerCase() : "";
  const plRank = plLevel ? (QUALITY_RANK[plLevel] ?? 0) : null;
  const maxBrLevel = priv?.maxBrLevel ? String(priv.maxBrLevel).toLowerCase() : "";
  const maxRank = maxBrLevel ? (QUALITY_RANK[maxBrLevel] ?? 0) : null;
  if (matching && !hasDetail && maxRank === null && plRank === null) {
    throw detailRes.reason || privRes.reason || new Error("missing quality data");
  }
  const fee = Number(priv?.fee || 0);
  const chargeList = Array.isArray(priv?.chargeInfoList) ? priv.chargeInfoList : [];
  const tierRateHint = { standard: 128000, high: 320000, lossless: 999000, hires: 1999000 };
  const chargeFor = (qid, br) => {
    const target = br || tierRateHint[qid] || 0;
    if (!target || !chargeList.length) return null;
    return chargeList.find((c) => Number(c?.rate || 0) === target)
      || chargeList.find((c) => Number(c?.rate || 0) >= target)
      || null;
  };

  return QUALITY_DISPLAY_ORDER.map((qid) => {
    const field = QUALITY_DETAIL_FIELD[qid];
    const info = detail?.[field] || null;
    const rank = QUALITY_RANK[qid];
    const opt = { id: qid, available: true };
    if (info) {
      if (Number(info.br) > 0) opt.bitRate = Number(info.br);
      if (Number(info.size) > 0) opt.size = Number(info.size);
      if (Number(info.sr) > 0) opt.sampleRate = Number(info.sr);
      if (Number(info.bitDepth || info.bd) > 0) opt.bitDepth = Number(info.bitDepth || info.bd);
      const explicitFmt = String(info.type || info.format || "").toLowerCase();
      if (explicitFmt) {
        opt.format = explicitFmt;
      } else if (qid === "standard" || qid === "high") {
        opt.format = "mp3";
      } else if (qid === "lossless" || qid === "hires") {
        opt.format = "flac";
      }
    }
    const absent = Number(priv?.st) < 0 || (hasDetail ? !hasTier(info) : maxRank !== null && rank > maxRank);
    if (absent) {
      opt.available = false;
      opt.reason = t("暂无");
      return opt;
    }
    if (plRank !== null && rank > plRank) {
      opt.available = false;
      if (fee === 4) {
        opt.reason = t("付费");
      } else {
        const ch = chargeFor(qid, opt.bitRate);
        const msg = String(ch?.chargeMessage || "");
        if (/svip/i.test(msg) || rank >= QUALITY_RANK.jyeffect) {
          opt.reason = "SVIP";
        } else {
          opt.reason = "VIP";
        }
      }
    }
    return opt;
  });
}

export async function stream({ id: value, quality }) {
  const explicitRaw = typeof quality === "string" ? quality.trim().toLowerCase() : "";
  const settingRaw = typeof host.setting === "function" ? String(host.setting("quality") || "").trim().toLowerCase() : "";
  const explicit = LEGACY_PROCESSED_QUALITY.has(explicitRaw) ? "hires" : explicitRaw;
  const setting = LEGACY_PROCESSED_QUALITY.has(settingRaw) ? "hires" : settingRaw;
  // 播放器传入的音质优先；仅当未传时才兼容旧版插件设置。
  const selected = QUALITY_FALLBACK_ORDER.includes(explicit)
    ? explicit
    : QUALITY_FALLBACK_ORDER.includes(setting) ? setting : "high";
  const songId = id(value);
  for (const candidate of QUALITY_FALLBACK_ORDER.slice(QUALITY_FALLBACK_ORDER.indexOf(selected))) {
    const level = QUALITY_LEVELS[candidate];
    const j = await api("/api/song/enhance/player/url/v1", { ids: JSON.stringify([songId]), level, encodeType: "flac" });
    const s = j.data?.[0];
    // 无完整音频时只向下尝试；登录失效、网络和验证错误由 api 原样报告。
    if (!s?.url || (s.freeTrialInfo && s.freeTrialInfo !== "null")) continue;
    if (!/^https?:\/\//i.test(s.url)) fail("unavailable", "网易云未返回有效的音频地址");
    return {
      url: s.url.replace(/^http:\/\//i, "https://"),
      type: s.type || "mp3",
      quality: normalizeQualityId(s.level || level),
      bitRate: s.br || 0,
      size: s.size || 0,
    };
  }
  fail("unavailable", hasSession() ? "此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲" : "此歌曲需要登录或相应会员权限，请先扫码登录网易云音乐");
}

const lyricText = (value) => typeof value === "string" ? value : value?.lyric || "";
// 网易云会用「暂无歌词」「纯音乐」等占位行代替空歌词，不能只判断字符串是否为空。
const LYRIC_PLACEHOLDER = /^(暂无歌词|无歌词|纯音乐|纯音乐，?请欣赏)$/;
function missingOnlineLyrics(lrc, response) {
  if (response?.nolyric || response?.uncollected) return true;
  const text = lrc.replace(/\[[^\]]*\]/g, "").trim();
  return !text || LYRIC_PLACEHOLDER.test(text);
}

// 逐字歌词（yrc）的行头是 [行起点ms,行时长ms]，字级时间标签是 (字起点,字时长,未知)。
// 第三位恒为 0，网易云未使用，忽略即可。
const LYRIC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const LYRIC_WORD_TAG = /\((\d+),(\d+),\d+\)/g;
const LYRIC_TAG = /^\[[a-z]+:.*\]$/i;
// 行内/行首的残留时间标签，只用于没有逐字标签时的正文清理。
const LEADING_TAGS = /^(?:\[[^\]]*\]|\(\d+,\d+,\d+\))+/;
const TRANSLATION_TOLERANCE = 800;
function parseLrcLines(text) {
  const map = new Map();
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const match = /^\[(\d+):(\d+)(?:[.:](\d+))?\](.*)$/.exec(line);
    if (!match) continue;
    const [, m, s, ms = "0", body] = match;
    if (!body.trim()) continue;
    const start = Number(m) * 60000 + Number(s) * 1000 + Number(ms.padEnd(3, "0").slice(0, 3));
    if (!map.has(start)) map.set(start, { at: start, text: body });
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

// 找起点最接近的译文行；退一步也接受落在本行区间内的译文。
function matchTranslation(list, start, end) {
  let best = null;
  let distance = TRANSLATION_TOLERANCE;
  for (const item of list) {
    const gap = Math.abs(item.at - start);
    if (gap <= distance) {
      distance = gap;
      best = item;
    }
  }
  if (best) return best.text;
  const inside = list.find((item) => item.at > start && item.at < end);
  return inside ? inside.text : "";
}

// 把 yrc 转成宿主优先读取的 lines[].words 结构；同一行被拆成多段时可重复 [起点,时长] 头。
function parseYrc(yrc, translationLrc = "") {
  const translation = parseLrcLines(translationLrc);
  const lines = [];
  const byStart = new Map();
  for (const raw of String(yrc || "").split("\n")) {
    const text = raw.trim();
    if (!text || LYRIC_TAG.test(text)) continue;
    const match = LYRIC_LINE.exec(text);
    if (!match) continue;
    const start = Number(match[1]);
    const end = start + Number(match[2]);
    const content = match[3];
    const words = [];
    // 只按合法时间标签切分，相邻标签之间的正文（包括括号）原样保留。
    const tags = [...content.matchAll(LYRIC_WORD_TAG)];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const [, ws, wd] = tag;
      const body = content.slice(tag.index + tag[0].length, tags[i + 1]?.index ?? content.length);
      if (!body) continue;
      const wordStart = Number(ws);
      words.push({ start: wordStart, end: wordStart + Number(wd), text: body });
    }
    // 没有逐字标签的行走 lrc 降级，保留整行时间，不伪造字级切分。
    // 有逐字标签时正文一律由 words 拼回，避免残留 (起点,时长,0) 时间标签。
    const body = words.length
      ? words.map((w) => w.text).join("")
      : content.replace(LEADING_TAGS, "");
    if (!body.trim()) continue;
    const line = { start, end, text: body };
    const translated = matchTranslation(translation, start, end);
    if (translated) line.translation = translated;
    if (words.length) line.words = words;
    // 同一起点的多段合并成一行，否则宿主会在同一时刻反复跳行。
    const existing = byStart.get(start);
    if (existing) {
      existing.text += body;
      if (words.length) existing.words = [...(existing.words || []), ...words];
      existing.end = Math.max(existing.end, end);
      continue;
    }
    byStart.set(start, line);
    lines.push(line);
  }
  lines.sort((a, b) => a.start - b.start);
  return lines.length ? lines : undefined;
}

export async function lyrics({ id: value }) {
  const songId = id(value);
  const j = await api("/api/song/lyric", { id: songId, tv: -1, lv: -1, rv: -1, kv: -1, _nmclfl: 1 });
  let lrc = j.lrc?.lyric || "";
  let translation = j.tlyric?.lyric || "";
  // yrc 才是带逐字时间的版本；取不到就只交行级 lrc，由宿主退回逐行滚动。
  let lines = parseYrc(lyricText(j.yrc), translation);
  // 云盘歌曲没有在线歌词时，取上传文件内嵌的 LYRICS 标签；普通曲库文件不带歌词。
  const account = hasSession() ? host.storage.get("account") : null;
  if (missingOnlineLyrics(lrc, j) && account?.id) {
    try {
      const cloud = await api("/api/cloud/lyric/get", { userId: account.id, songId, lv: -1, kv: -1 });
      const embedded = lyricText(cloud.lrc);
      if (embedded.trim()) {
        lrc = embedded;
        translation = lyricText(cloud.tlyric);
        // 内嵌歌词一般没有逐字信息，换源后必须丢掉上一首的 lines。
        lines = undefined;
      }
    } catch (_) { /* 内嵌歌词是可选的，取不到时保持无歌词 */ }
  }
  const hideTranslation = typeof host.setting === "function" && host.setting("hideLyricTranslation") === "true";
  const result = { lrc, translation: hideTranslation ? "" : translation };
  if (lines) {
    result.lines = hideTranslation ? lines.map(({ translation: _, ...rest }) => rest) : lines;
  }
  return result;
}

// 评论：走官方新版 /api/v2/resource/comments，支持推荐（99）/最热精彩评论（2）/最新（3）
// 及完整游标分页，返回每条主评论的楼层回复数（showFloorComment.replyCount）。
// 页码显式编码在 cursor（`p<page>|<upstreamCursor>`）里，避免某页因过滤删评返回不足 20 条时
// 按 offset/20 算回同一页导致翻页提前停止。
const COMMENT_SORTS = ["recommend", "hot", "new"];

function parseCommentCursor(cursor, offset) {
  const raw = String(cursor || "");
  const m = /^p(\d+)\|(.*)$/.exec(raw);
  if (m) return { pageNo: Math.max(1, Number(m[1]) || 1), upstream: m[2] };
  return { pageNo: Math.floor(offsetOf(offset) / COMMENT_PAGE) + 1, upstream: raw };
}

function formatCommentCursor(nextPageNo, upstream) {
  const c = upstream !== undefined && upstream !== null ? String(upstream) : "";
  return `p${nextPageNo}|${c}`;
}

async function resourceComments(threadId, { sort = "hot", offset = 0, cursor = "" } = {}, skips = 0) {
  const { pageNo, upstream } = parseCommentCursor(cursor, offset);
  const sortType = sort === "recommend" ? 99 : sort === "new" ? 3 : 2;
  const payload = {
    threadId,
    pageNo,
    pageSize: COMMENT_PAGE,
    sortType,
    showInner: true,
  };
  if (pageNo > 1 && upstream) payload.cursor = upstream;
  const j = await api("/api/v2/resource/comments", payload);
  const data = j.data || {};
  const list = Array.isArray(data.comments) ? data.comments : [];
  const comments = model.threadComments(list, threadId);
  const next = String(data.cursor ?? "");
  const advance = data.hasMore && list.length > 0 && next;
  // An empty page stops the host. Skip only filtered pages with a fresh cursor.
  if (!comments.length && advance && next !== upstream && skips < 2) {
    return resourceComments(threadId, { sort, offset, cursor: formatCommentCursor(pageNo + 1, next) }, skips + 1);
  }
  const more = Boolean(advance && comments.length);
  return {
    comments,
    total: data.totalCount ?? undefined,
    more,
    cursor: more ? formatCommentCursor(pageNo + 1, next) : "",
    sorts: COMMENT_SORTS,
  };
}

// 楼层回复：展开某条评论下的所有回复与回复的回复（beReplied），按 time 游标分页。
async function resourceCommentReplies(threadId, { commentId, cursor = "" } = {}) {
  const parentId = id(commentId);
  const timeVal = cursor && /^-?\d+$/.test(String(cursor)) ? Number(cursor) : -1;
  const j = await api("/api/resource/comment/floor/get", {
    parentCommentId: Number(parentId) || parentId,
    threadId,
    time: timeVal,
    limit: COMMENT_PAGE,
  });
  const data = j.data || {};
  const list = Array.isArray(data.comments) ? data.comments : [];
  const comments = model.threadComments(list, threadId, parentId);
  return {
    comments,
    total: Number(data.totalCount) || comments.length,
    more: Boolean(data.hasMore) && comments.length > 0,
    cursor: data.time !== undefined && data.time !== null ? String(data.time) : "",
  };
}

export async function comments({ id: value, sort = "hot", offset = 0, cursor = "" }) {
  return resourceComments(`R_SO_4_${id(value)}`, { sort, offset, cursor });
}

export async function commentReplies({ id: value, commentId, cursor = "" }) {
  return resourceCommentReplies(`R_SO_4_${id(value)}`, { commentId, cursor });
}

export async function albumComments({ id: value, sort = "hot", offset = 0, cursor = "" }) {
  return resourceComments(`R_AL_3_${id(value)}`, { sort, offset, cursor });
}

export async function albumCommentReplies({ id: value, commentId, cursor = "" }) {
  return resourceCommentReplies(`R_AL_3_${id(value)}`, { commentId, cursor });
}

export async function postComment({ id: value, text, replyTo } = {}) {
  requireAccount();
  const songId = id(value);
  const content = String(text ?? "").trim();
  if (!content) fail("unavailable", "评论内容不能为空");
  const threadId = `R_SO_4_${songId}`;
  const r = replyTo
    ? await api("/api/resource/comments/reply", { threadId, content, commentId: String(replyTo) })
    : await api("/api/resource/comments/add", { threadId, content });
  return r.comment ? model.comment(r.comment) : null;
}

export async function likeComment({ id: value, commentId, on } = {}) {
  requireAccount();
  const songId = id(value);
  const cid = String(commentId ?? "").trim();
  if (!cid) fail("unavailable", "无效的评论编号");
  await api(`/api/v1/comment/${on ? "like" : "unlike"}`, { threadId: `R_SO_4_${songId}`, commentId: cid });
}

export async function similar({ id: value } = {}) {
  const songId = id(value);
  const r = await api("/api/v1/discovery/simiSong", { songid: songId, limit: 50, offset: 0 });
  return (r.songs || []).map((x) => model.track(x)).filter(Boolean);
}

// 单曲红心收藏数与评论总数，供正在播放页轻量展示；任一接口失败不影响另一项。
export async function trackStats({ id: value }) {
  const songId = id(value);
  const [red, cmt] = await Promise.all([
    api("/api/song/red/count", { songId }).catch(() => null),
    api("/api/v2/resource/comments", { threadId: `R_SO_4_${songId}`, pageNo: 1, pageSize: 1, sortType: 2 }).catch(() => null),
  ]);
  return {
    likes: Math.max(0, Number(red?.data?.count) || 0),
    comments: Math.max(0, Number(cmt?.data?.totalCount) || 0),
  };
}

export async function chorus({ id: value }) {
  const songId = Number(id(value));
  if (!Number.isFinite(songId) || songId <= 0) return [];
  const res = await api("/api/song/chorus", { ids: JSON.stringify([songId]) }, { persist: false }).catch(() => null);
  const list = Array.isArray(res?.chorus) ? res.chorus : (Array.isArray(res?.data) ? res.data : []);
  const out = [];
  for (const item of list) {
    const startTime = Number(item?.startTime || 0);
    const endTime = Number(item?.endTime || 0);
    if (startTime > 0 || endTime > 0) {
      out.push({ startTime, endTime: endTime > startTime ? endTime : 0 });
    }
  }
  return out;
}

const songPageURL = (songId) => `https://music.163.com/song?id=${id(songId)}`;
const canCopySongLink = (track) =>
  (!track?.source || track.source === "netease") && /^0*[1-9]\d*$/.test(String(track?.id ?? ""));

export function trackMenu({ track } = {}) {
  const items = [
    { id: "heartbeat", title: t("从这里开始心动模式") },
    { id: "open-netease", title: t("在网易云音乐网页打开") },
  ];
  if (canCopySongLink(track)) items.push({ id: "copy-song-link", title: t("复制歌曲链接") });
  return items;
}

export function menuAction({ id: action, track }) {
  if (action === "heartbeat") return { station: { id: HEARTBEAT, seed: id(track?.id) } };
  if (action === "copy-song-link") {
    if (!canCopySongLink(track)) fail("unavailable", "无效的网易云资源编号");
    return { copy: songPageURL(track.id) };
  }
  if (action !== "open-netease") fail("unsupported", "未知菜单操作");
  host.openURL(songPageURL(track.id));
  return {};
}

// 播放上报：网易云只统计官方客户端的播放，这里把第三方客户端的收听补报上去，
// 让「最近播放」「听歌排行」和年底的年度总结也能覆盖这些歌。
// 只报本音源自己的歌；本地歌、别的音源的歌不归这里管。
const reportable = (track) => {
  const songId = String(track?.id ?? "");
  if (!/^\d+$/.test(songId)) return "";
  if (track.source && track.source !== "netease") return "";
  return songId;
};

const reportPlaybackOn = () =>
  typeof host.setting !== "function" || host.setting("reportPlayback") === "true";

export async function nowPlaying({ track } = {}) {
  if (!reportPlaybackOn()) return;
  const songId = reportable(track);
  if (!songId) return;
  await report([{ action: "startplay", json: { id: Number(songId), type: "song", mainsite: "1", mainsiteWeb: "1", content: "id=" } }]);
}

// 网易云按每次上报的 time 累加收听时长，所以时长要在一遍播放结束时按实际听到的
// 秒数上报（playEnded），不能取 scrobble 阈值那一刻的值——那时往往只放了一半。
const LONG_TRACK_MS = 4 * 60 * 1000;
const MIN_LISTEN_MS = 30 * 1000;

// 计不计这一次沿用宿主原来的判定：曲长短于 30 秒的歌不计，其余听满半首（长曲最多
// 按 4 分钟）；宿主没给时长时退回 30 秒下限。这样排行榜口径不变，只有时长变准。
const worthReporting = (durationMs, playedMs) => {
  if (!(durationMs > 0)) return playedMs >= MIN_LISTEN_MS;
  if (durationMs < MIN_LISTEN_MS) return false;
  return playedMs >= Math.min(durationMs / 2, LONG_TRACK_MS);
};

export async function playEnded({ track, played } = {}) {
  if (!reportPlaybackOn()) return;
  const songId = reportable(track);
  if (!songId) return;
  const duration = Number(track?.duration) || 0;
  const listened = Number(played) || 0;
  if (!worthReporting(duration, listened)) return;
  // 宿主给的是这一遍实际播过的媒体时间：拖回去重听会超过曲长，照实上报。
  const seconds = Math.max(1, Math.round(listened / 1000));
  await report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]);
}

export async function clearCache() {
  likedCache = null;
  likedPlaylistCache = null;
  radarCache = null;
  clearAllCacheData();
  return { cleared: true };
}
