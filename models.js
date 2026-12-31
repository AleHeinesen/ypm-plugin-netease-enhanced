import { t } from "./i18n.js";

const sid = (x) => x == null ? "" : String(x);
const image = (x) => String(x || "").replace(/^http:\/\//, "https://");
const date = (x) => x > 0 ? new Date(x).toISOString().slice(0, 10) : "";

export function timestamp(x) {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

export function artist(x = {}) {
  const artistId = sid(x.id);
  // 网易云用编号 0 占位无效艺人（如「群星」），归一为空串让上层按名字聚合。
  const out = { id: artistId === "0" ? "" : artistId, name: x.name || t("未知歌手"), imageUrl: image(x.picUrl || x.img1v1Url) };
  const desc = String(x.briefDesc || x.description || "").trim();
  if (desc) out.description = desc;
  return out;
}

export function album(x = {}) {
  const artists = x.artists || (x.artist ? [x.artist] : []);
  const type = String(x.type || "").toLowerCase();
  const out = {
    id: sid(x.id), name: x.name || t("未知专辑"), imageUrl: image(x.picUrl || x.blurPicUrl),
    artists: artists.map(artist), trackCount: x.size ?? x.songCount ?? 0,
    released: date(x.publishTime), copyright: x.copyright || "",
    kind: type.includes("single") ? "single" : type === "ep" ? "ep" : "album",
  };
  const desc = String(x.description || "").trim();
  if (desc) out.description = desc;
  return out;
}

function recordingFields(x) {
  const fields = {};
  const aliases = [x.alia, x.tns, x.alias].filter(Array.isArray).flat().filter(v => typeof v === "string" && v.trim());
  if (aliases.length) fields.aliases = [...new Set(aliases)].slice(0, 8);
  if (Number(x.no) > 0) fields.trackNo = Number(x.no);
  if (Number(x.cd) > 0) fields.disc = Number(x.cd);
  if (x.isrc) fields.isrc = String(x.isrc);
  return fields;
}

export function track(x = {}, privilege = {}) {
  return {
    ...recordingFields(x),
    id: sid(x.id), name: x.name || t("未知歌曲"), artists: (x.ar || x.artists || []).map(artist),
    album: album(x.al || x.album || {}), duration: x.dt ?? x.duration ?? 0,
    url: `https://music.163.com/song?id=${sid(x.id)}`,
    unavailable: Number(privilege.st ?? x.privilege?.st ?? 0) < 0 || Boolean(x.noCopyrightRcmd),
  };
}

export function playlist(x = {}, userId = "") {
  const mine = Boolean(userId) && sid(x.creator?.userId || x.userId) === userId;
  return {
    id: sid(x.id), name: x.name || t("未命名歌单"), imageUrl: image(x.coverImgUrl || x.picUrl),
    description: x.description || "", owner: x.creator?.nickname || "",
    trackCount: x.trackCount ?? x.tracks?.length ?? 0,
    plays: x.playCount || 0, mine, saved: Boolean(x.subscribed),
    fixed: mine && x.specialType === 5,
  };
}

// 云盘 cover 也可能是编号或占位值，不能让它覆盖后面的有效图片链接。
function cloudCoverURL(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const value = candidate.trim();
    if (!/^https?:\/\//i.test(value)) continue;
    try {
      if (new URL(value).hostname) return value.replace(/^http:\/\//i, "https://");
    } catch (_) { /* 尝试下一个候选链接 */ }
  }
  return "";
}

export function cloudTrack(x = {}) {
  const song = x.simpleSong && typeof x.simpleSong === "object" ? x.simpleSong : {};
  // 云盘编号可能不同于匹配到的公共曲库编号，播放必须保留上传记录的 songId。
  const songId = [x.songId, song.id].map(sid).find((value) => /^\d+$/.test(value) && !/^0+$/.test(value)) || "";
  const mapped = track({
    ...song, id: songId, name: x.songName || song.name || x.fileName,
    ar: song.ar?.length ? song.ar : song.artists?.length ? song.artists : [{ name: x.artist || t("未知歌手") }],
    al: {
      ...(song.al || song.album || {}),
      name: x.album || song.al?.name || song.album?.name || t("未知专辑"),
      picUrl: cloudCoverURL(x.cover, song.al?.picUrl, song.album?.picUrl, song.al?.blurPicUrl, song.album?.blurPicUrl),
      blurPicUrl: "",
    },
  });
  // 公共曲库下架不代表用户自己的云盘文件不可播，授权由取播放地址的接口确认。
  return { ...mapped, unavailable: !songId };
}

function commentImages(x = {}) {
  const seen = new Set();
  const out = [];
  const push = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) push(item);
      return;
    }
    if (typeof val === "object") {
      push(val.originUrl || val.picUrl || val.url || val.imageUrl || val.squareUrl);
      return;
    }
    const raw = String(val).trim();
    if (!raw) return;
    if (raw.startsWith("{") || raw.startsWith("[")) {
      try { push(JSON.parse(raw)); } catch (_) { /* ignore */ }
      return;
    }
    const u = image(raw.startsWith("//") ? "https:" + raw : raw);
    if (!/^https?:\/\//i.test(u) || seen.has(u)) return;
    seen.add(u);
    out.push(u);
  };
  push(x.contentPicUrl);
  push(x.expressionUrl);
  push(x.pics);
  push(x.images);
  push(x.picList);
  push(x.contentPicExt);
  push(x.contentStickerExt);
  return out;
}

// Ranked lists can include promoted comments from a different resource.
// Older responses, floor replies and quotes may omit their thread entirely.
function inThread(row, threadId) {
  const actual = sid(row?.threadId).trim();
  return row && (!actual || !threadId || actual === threadId);
}

export function threadComments(rows, threadId, parentId = "") {
  return rows.filter(row => {
    if (!inThread(row, threadId)) return false;
    const parent = sid(row.parentCommentId);
    return !parentId || !parent || parent === "0" || parent === parentId;
  }).map(row => comment(row, threadId));
}

export function comment(x = {}, threadId = "") {
  const user = x.user || {};
  const replied = Array.isArray(x.beReplied) ? x.beReplied[0] : null;
  const floor = x.showFloorComment && typeof x.showFloorComment === "object" ? x.showFloorComment : null;
  const images = commentImages(x);
  const result = {
    id: sid(x.commentId),
    text: x.content || "",
    user: { id: sid(user.userId), name: user.nickname || "", imageUrl: image(user.avatarUrl) },
    time: x.time || 0,
    likes: x.likedCount || 0,
    liked: Boolean(x.liked),
    replyCount: Math.max(0, Number(floor?.replyCount) || 0),
    location: String(x.ipLocation?.location || "").trim(),
  };
  if (images.length) result.images = images;
  if (inThread(replied, threadId)) {
    const repliedImages = commentImages(replied);
    result.replyTo = {
      id: sid(replied.beRepliedCommentId),
      user: { name: replied.user?.nickname || "" },
      text: replied.content || "",
    };
    if (repliedImages.length) result.replyTo.images = repliedImages;
  }
  if (Array.isArray(floor?.comments) && floor.comments.length) {
    result.replies = threadComments(floor.comments, threadId, result.id);
    if (result.replyCount < result.replies.length) result.replyCount = result.replies.length;
  }
  return result;
}
