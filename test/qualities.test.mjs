import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = (x) => JSON.parse(JSON.stringify(x));

async function runtime(hostExtra = {}) {
  const store = new Map();
  const requests = [];
  let payload;
  const env = { status: 200, reply: null, settings: {} };
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      setting: (k) => env.settings[k] ?? "",
      t: (m) => m,
      storage: { get: (k) => store.get(k), set: (k, v) => store.set(k, v), remove: (k) => store.delete(k) },
      crypto: { md5: () => "fixture", aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      signInPrompt: () => {},
      ...hostExtra,
    },
    fetch: async (url) => {
      const params = payload;
      requests.push({ url, payload: params });
      const body = env.reply ? env.reply(params, url) : { code: 200 };
      return { ok: env.status === 200, status: env.status, headers: { getSetCookie: () => [] }, json: async () => body };
    },
  });
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    const mod = new vm.SourceTextModule(readFileSync(file, "utf8"), { context, identifier: file });
    modules.set(file, mod);
    return mod;
  }
  const main = load(path.join(root, "index.js"));
  await main.link((specifier, ref) => load(path.resolve(path.dirname(ref.identifier), specifier)));
  await main.evaluate();
  return { env, store, requests, plugin: main.namespace };
}

test("plugin.json declares 4 original NetEase qualities up to Hi-Res and removes redundant settings.quality", () => {
  const m = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
  assert.deepEqual(m.qualities.map((q) => q.id), ["standard", "high", "lossless", "hires"]);
  assert.equal(m.qualities.find((q) => q.default)?.id, "high");
  assert.equal((m.settings || []).some((s) => s.key === "quality"), false);
});

test("qualities() combines song music detail sizes with privileges and excludes platform-processed tiers", async () => {
  const r = await runtime();
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/song/music/detail/get")) {
      return {
        code: 200,
        data: {
          l: { br: 128000, size: 3200000, sr: 44100 },
          h: { br: 320000, size: 8000000, sr: 44100 },
          sq: { br: 960000, size: 31000000, sr: 44100 },
          hr: { br: 1700000, size: 62000000, sr: 96000 },
          jm: { br: 2400000, size: 95000000, sr: 192000 },
        },
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return {
        code: 200,
        songs: [{ id: 42 }],
        privileges: [{
          id: 42,
          fee: 1,
          plLevel: "lossless",
          maxBrLevel: "jymaster",
          chargeInfoList: [
            { rate: 128000, chargeType: 0 },
            { rate: 320000, chargeType: 0 },
            { rate: 999000, chargeType: 1 },
            { rate: 1999000, chargeType: 1 },
          ],
        }],
      };
    }
    throw new Error("unexpected url: " + url);
  };

  const list = json(await r.plugin.qualities({ id: "42" }));
  assert.deepEqual(list.map((q) => q.id), ["standard", "high", "lossless", "hires"]);
  const byId = Object.fromEntries(list.map((q) => [q.id, q]));
  assert.equal(byId.standard.size, 3200000);
  assert.equal(byId.standard.available, true);
  assert.equal(byId.high.bitRate, 320000);
  assert.equal(byId.high.available, true);
  assert.equal(byId.lossless.size, 31000000);
  assert.equal(byId.lossless.available, true);
  assert.equal(byId.hires.sampleRate, 96000);
  assert.equal(byId.hires.bitDepth, undefined);
  assert.equal(byId.hires.format, "flac");
  assert.equal(byId.hires.available, false);
  assert.equal(byId.hires.reason, "VIP");
  assert.equal(byId.jymaster, undefined);
  assert.equal(byId.jyeffect, undefined);
  assert.equal(byId.sky, undefined);
});

test("qualities() treats SVIP plLevel (jymaster) as eligible for hires", async () => {
  const r = await runtime();
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/song/music/detail/get")) {
      return {
        code: 200,
        data: {
          l: { br: 128000, size: 3200000, sr: 44100 },
          h: { br: 320000, size: 8000000, sr: 44100 },
          sq: { br: 960000, size: 31000000, sr: 44100 },
          hr: { br: 1700000, size: 62000000, sr: 96000 },
        },
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return {
        code: 200,
        songs: [{ id: 43 }],
        privileges: [{ id: 43, fee: 1, plLevel: "jymaster", maxBrLevel: "jymaster" }],
      };
    }
    throw new Error("unexpected url: " + url);
  };
  const list = json(await r.plugin.qualities({ id: "43" }));
  const byId = Object.fromEntries(list.map((q) => [q.id, q]));
  assert.equal(byId.hires.available, true);
});

test("qualities() respects priv.fee=4 (paid album) and chargeInfoList", async () => {
  const r = await runtime();
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/song/music/detail/get")) {
      return {
        code: 200,
        data: {
          l: { br: 128000, size: 3200000, sr: 44100 },
          h: { br: 320000, size: 8000000, sr: 44100 },
          sq: { br: 960000, size: 31000000, sr: 44100 },
          hr: { br: 1700000, size: 62000000, sr: 96000 },
        },
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return {
        code: 200,
        songs: [{ id: 99 }],
        privileges: [{
          id: 99,
          fee: 4,
          plLevel: "none",
          maxBrLevel: "hires",
          chargeInfoList: [
            { rate: 128000, chargeType: 1 },
            { rate: 320000, chargeType: 1 },
            { rate: 999000, chargeType: 1 },
            { rate: 1999000, chargeType: 1 },
          ],
        }],
      };
    }
    throw new Error("unexpected url: " + url);
  };

  const list = json(await r.plugin.qualities({ id: "99" }));
  const byId = Object.fromEntries(list.map((q) => [q.id, q]));
  assert.equal(byId.standard.available, false);
  assert.equal(byId.standard.reason, "付费");
  assert.equal(byId.high.reason, "付费");

  // SVIP chargeType via chargeInfoList on hires when account is standard VIP (plLevel = lossless)
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/song/music/detail/get")) {
      return {
        code: 200,
        data: {
          l: { br: 128000, size: 3200000, sr: 44100 },
          sq: { br: 960000, size: 31000000, sr: 44100 },
          hr: { br: 1700000, size: 62000000, sr: 96000 },
        },
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return {
        code: 200,
        songs: [{ id: 100 }],
        privileges: [{
          id: 100,
          fee: 1,
          plLevel: "lossless",
          maxBrLevel: "hires",
          chargeInfoList: [
            { rate: 128000, chargeType: 0 },
            { rate: 999000, chargeType: 1 },
            { rate: 1999000, chargeType: 1, chargeMessage: "SVIP专享" },
          ],
        }],
      };
    }
    throw new Error("unexpected url: " + url);
  };
  const list2 = json(await r.plugin.qualities({ id: "100" }));
  const byId2 = Object.fromEntries(list2.map((q) => [q.id, q]));
  assert.equal(byId2.lossless.available, true);
  assert.equal(byId2.hires.available, false);
  assert.equal(byId2.hires.reason, "SVIP");
});

test("qualities() falls back cleanly when APIs fail", async () => {
  const r = await runtime();
  r.env.status = 500;
  const list = json(await r.plugin.qualities({ id: "42" }));
  assert.deepEqual(list.map((q) => q.id), ["standard", "high", "lossless", "hires"]);
  assert.equal(list.every((q) => q.available === true), true);
});

test("stream() downgrades legacy processed quality requests to hires and never requests processed tiers", async () => {
  const r = await runtime();
  r.env.settings.quality = "standard"; // stale setting must not override explicit quality
  r.env.reply = (p) => ({
    code: 200,
    data: [p.level === "exhigh" ? { url: "http://m.music.126.net/a.mp3", level: "exhigh", br: 320000, size: 8000000, type: "mp3" } : { url: "" }],
  });
  const st = json(await r.plugin.stream({ id: "42", quality: "jymaster" }));
  assert.deepEqual(r.requests.map((x) => x.payload.level), ["hires", "lossless", "exhigh"]);
  assert.equal(st.quality, "high");
  assert.equal(st.url, "https://m.music.126.net/a.mp3");
});

test("artistSongs() supports hot/time sorting and pagination; artist() paginates albums beyond 100", async () => {
  const r = await runtime();
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/v1/artist/6452")) {
      return { code: 200, artist: { id: 6452, name: "周杰伦" }, hotSongs: [] };
    }
    if (url.endsWith("/eapi/artist/albums/6452")) {
      if (payload.offset === 0) {
        return {
          code: 200,
          more: true,
          hotAlbums: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `A${i + 1}`, size: 10 })),
        };
      }
      return {
        code: 200,
        more: false,
        hotAlbums: [{ id: 101, name: "A101", size: 8 }],
      };
    }
    if (url.endsWith("/eapi/v1/artist/songs")) {
      const label = payload.order === "time" ? "最新" : "热门";
      return {
        code: 200,
        total: 589,
        more: true,
        songs: [{ id: 9001, name: `${label}-${payload.offset}`, ar: [{ id: 6452, name: "周杰伦" }], al: { id: 1, name: "专" }, dt: 200000 }],
      };
    }
    throw new Error("unexpected url: " + url);
  };
  const ar = json(await r.plugin.artist({ id: "6452" }));
  assert.equal(ar.albums.length, 101);
  const hot = json(await r.plugin.artistSongs({ id: "6452", sort: "hot", offset: 0, limit: 50 }));
  assert.equal(hot.total, 589);
  assert.equal(hot.more, true);
  assert.equal(hot.tracks[0].name, "热门-0");
  const latest = json(await r.plugin.artistSongs({ id: "6452", sort: "time", offset: 50, limit: 50 }));
  assert.equal(latest.tracks[0].name, "最新-50");
});

test("addToPlaylist matches externalTracks by catalog ID (Strategy 1 only) and fails when absent", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "sess" });
  r.store.set("account", { id: "42" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/cloudsearch/pc")) {
      if (String(payload.s).includes("晴天")) {
        return {
          code: 200,
          result: {
            songCount: 1,
            songs: [{
              id: 186016,
              name: "晴天",
              ar: [{ id: 6452, name: "周杰伦" }],
              al: { id: 18905, name: "叶惠美" },
              dt: 269000,
              privilege: { st: -200 },
            }],
          },
        };
      }
      return { code: 200, result: { songCount: 0, songs: [] } };
    }
    if (url.endsWith("/eapi/playlist/manipulate/tracks")) {
      return { code: 200 };
    }
    throw new Error("unexpected url: " + url);
  };

  // Even when the matched NetEase track is grey/unavailable (st=-200), Strategy 1 adds its real catalog ID.
  await r.plugin.addToPlaylist({
    id: "7",
    trackIds: [],
    externalTracks: [{ source: "kugou-lite", id: "kg1", name: "晴天", artists: ["周杰伦"], album: "叶惠美", duration: 269000 }],
  });
  const addReq = r.requests.find((x) => x.url.endsWith("/eapi/playlist/manipulate/tracks"));
  assert.ok(addReq);
  assert.equal(addReq.payload.trackIds, '["186016"]');

  // When absent from NetEase catalog, Strategy 1 refuses instead of writing a local sidecar.
  await assert.rejects(
    r.plugin.addToPlaylist({
      id: "7",
      trackIds: [],
      externalTracks: [{ source: "kugou-lite", id: "kg2", name: "仅酷狗独占曲目XYZ", artists: ["不存在歌手"], duration: 200000 }],
    }),
    { code: "unavailable" },
  );
});

test("playlist CRUD, movePlaylistTrack, followArtist, comments write, and similar ops work", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "sess" });
  r.store.set("account", { id: "42" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/playlist/create")) return { code: 200, playlist: { id: 88, name: payload.name, creator: { userId: 42 } } };
    if (url.endsWith("/eapi/playlist/update/name")) return { code: 200 };
    if (url.endsWith("/eapi/playlist/remove")) return { code: 200 };
    if (url.endsWith("/eapi/playlist/subscribe")) return { code: 200 };
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return { code: 200, playlist: { id: 88, name: "自建", creator: { userId: 42 }, specialType: 0, trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }] } };
    }
    if (url.endsWith("/eapi/playlist/manipulate/tracks")) return { code: 200 };
    if (url.endsWith("/eapi/artist/sub")) return { code: 200 };
    if (url.endsWith("/eapi/resource/comments/add")) return { code: 200, comment: { commentId: 777, content: payload.content, user: { userId: 42, nickname: "Me" } } };
    if (url.endsWith("/eapi/v1/comment/like")) return { code: 200 };
    if (url.endsWith("/eapi/v1/discovery/simiSong")) return { code: 200, songs: [{ id: 55, name: "相似曲", ar: [], al: {}, dt: 180000 }] };
    throw new Error("unexpected url: " + url);
  };

  const created = json(await r.plugin.createPlaylist({ name: "新歌单" }));
  assert.equal(created.id, "88");
  await r.plugin.renamePlaylist({ id: "88", name: "改名歌单" });
  await r.plugin.savePlaylist({ id: "99", on: true });
  await r.plugin.movePlaylistTrack({ id: "88", from: 0, to: 2 });
  const moveReq = r.requests.find((x) => x.url.endsWith("/eapi/playlist/manipulate/tracks"));
  assert.equal(moveReq.payload.op, "update");
  assert.equal(moveReq.payload.trackIds, '["2","3","1"]');
  await r.plugin.deletePlaylist({ id: "88" });
  await r.plugin.followArtist({ id: "6452", on: true });
  const posted = json(await r.plugin.postComment({ id: "186016", text: "好听" }));
  assert.equal(posted.id, "777");
  await r.plugin.likeComment({ id: "186016", commentId: "777", on: true });
  const sim = json(await r.plugin.similar({ id: "186016" }));
  assert.equal(sim[0].id, "55");
});

test("chorus() returns highlight timestamps from /api/song/chorus", async () => {
  const r = await runtime();
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/song/chorus")) {
      return { code: 200, chorus: [{ id: 186016, startTime: 84498, endTime: 142301 }] };
    }
    throw new Error("unexpected url: " + url);
  };
  const segs = json(await r.plugin.chorus({ id: "186016" }));
  assert.deepEqual(segs, [{ startTime: 84498, endTime: 142301 }]);
});

test("updatePlaylist updates name, description, and tags", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "sess" });
  r.store.set("account", { id: "42" });
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/playlist/update/name")) return { code: 200 };
    if (url.endsWith("/eapi/playlist/desc/update")) return { code: 200 };
    if (url.endsWith("/eapi/playlist/tags/update")) return { code: 200 };
    throw new Error("unexpected url: " + url);
  };
  await r.plugin.updatePlaylist({ id: "88", name: "夏日歌单", description: "清爽", tags: ["华语", "流行"] });
  assert.equal(r.requests.find((x) => x.url.endsWith("/eapi/playlist/update/name")).payload.name, "夏日歌单");
  assert.equal(r.requests.find((x) => x.url.endsWith("/eapi/playlist/desc/update")).payload.desc, "清爽");
  assert.equal(r.requests.find((x) => x.url.endsWith("/eapi/playlist/tags/update")).payload.tags, "华语;流行");
});

test("updatePlaylistCover allocates NOS token, uploads binary via fetch, and updates playlist cover", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "sess" });
  r.store.set("account", { id: "42" });
  let nosUrl = "";
  r.env.reply = (_payload, url) => {
    if (url.endsWith("/eapi/nos/token/alloc")) {
      return { code: 200, result: { objectKey: "obj/123.jpg", token: "nos-tok", docId: 999888 } };
    }
    if (url.startsWith("https://nosup-hz1.127.net/yyimgs/")) {
      nosUrl = url;
      return { ok: true };
    }
    if (url.endsWith("/eapi/playlist/cover/update")) {
      return { code: 200, data: { url: "https://p1.music.126.net/newcover.jpg" } };
    }
    throw new Error("unexpected url: " + url);
  };
  const res = json(await r.plugin.updatePlaylistCover({
    id: "88",
    dataBase64: Buffer.from("fake-jpg-bytes").toString("base64"),
    mimeType: "image/jpeg",
    fileName: "cover.jpg",
  }));
  assert.equal(res.imageUrl, "https://p1.music.126.net/newcover.jpg");
  assert.ok(nosUrl.includes("obj/123.jpg"));
});

test("signIn() supports interactive SMS, password, web, and cookie tabs", async () => {
  const prompts = [];
  const events = [
    { type: "tab", id: "sms" },
    { type: "action", id: "sendCode", values: { phone: "13900139000" } },
    { type: "tab", id: "password" },
    { type: "submit", values: { account: "user@163.com", password: "pw" } },
  ];
  const r = await runtime({
    signInPrompt: (p = {}) => prompts.push(p),
    signInWait: async () => events.shift() || { type: "cancel" },
  });
  let sentSms = false;
  let emailLogin = false;
  r.env.reply = (body, url) => {
    if (url.includes("/login/qrcode/unikey")) return { code: 200, unikey: "k1" };
    if (url.includes("/sms/captcha/sent")) {
      sentSms = true;
      assert.equal(body.cellphone, "13900139000");
      return { code: 200 };
    }
    if (url.endsWith("/eapi/login")) {
      emailLogin = true;
      assert.equal(body.username, "user@163.com");
      return { code: 200, cookie: "MUSIC_U=tok_email_123; __csrf=csrf1" };
    }
    if (url.includes("/nuser/account/get")) {
      return { code: 200, account: { id: 42 }, profile: { userId: 42, nickname: "邮箱用户", avatarUrl: "" } };
    }
    return { code: 200 };
  };
  const acct = json(await r.plugin.signIn());
  assert.equal(sentSms, true);
  assert.equal(emailLogin, true);
  assert.equal(acct.id, "42");
  assert.equal(acct.name, "邮箱用户");
  assert.ok(prompts.some((p) => p.tabs?.map((t) => t.id).join(",") === "qr,sms,password,web,cookie"));
});

test("catalog matching respects host write decisions and preserves recording fields", async () => {
  let ranked = 0;
  const r = await runtime({ matchTracks: (target, tracks) => {
    ranked++;
    return tracks.map(({ id }) => ({ id, write: id === "456" }));
  } });
  r.store.set("cookies", { MUSIC_U: "sess" });
  r.store.set("account", { id: "42" });
  r.env.reply = (p, url) => {
    if (!url.endsWith("/cloudsearch/pc")) return { code: 200 };
    const first = p.s.includes("Nova");
    return { code: 200, result: { songCount: 60, songs: [{
      id: first ? 123 : 456, name: first ? "Rain (Live)" : "Rain", dt: 180000, ar: [{ name: "Nova" }],
      no: 3, cd: "02", isrc: "USABC2201234", alia: ["雨"], tns: ["雨天"],
    }] } };
  };
  await r.plugin.addToPlaylist({ id: "7", externalTracks: [{ name: "Rain", artists: ["Nova"], duration: 180000 }] });
  assert.equal(r.requests.at(-1).payload.trackIds, '["456"]');
  assert.equal(ranked, 2);
  const result = await r.plugin.search({ query: "Rain", matching: true });
  const t = result.tracks[0];
  assert.deepEqual(json([t.trackNo, t.disc, t.isrc, t.aliases]), [3, 2, "USABC2201234", ["雨", "雨天"]]);
  assert.equal(result.nextOffset, 1);
  await assert.rejects(r.plugin.search({ query: "Rain", deadline: Date.now() - 1 }));
});

test("legacy catalog matching rejects versions even without a host matcher", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "sess" });
  r.store.set("account", { id: "42" });
  r.env.reply = () => ({ code: 200, result: { songs: [{ id: 123, name: "Rain (Live)", dt: 180000, ar: [{ name: "Nova" }] }] } });
  await assert.rejects(r.plugin.addToPlaylist({ id: "7", externalTracks: [{ name: "Rain", artists: ["Nova"], duration: 180000 }] }), { code: "unavailable" });
});

test("matching refuses empty tiers, unavailable rights and failed requests", async () => {
  const r = await runtime();
  const params = { id: "42", matching: true };
  r.env.reply = () => ({ code: 200, data: {}, privileges: [{}] });
  await assert.rejects(r.plugin.qualities(params));
  r.env.reply = () => ({ code: 200, data: { h: { size: 9000000 } }, privileges: [{ st: -1 }] });
  assert.equal((await r.plugin.qualities(params)).some(q => q.available), false);
  r.env.reply = () => { throw new Error("offline"); };
  await assert.rejects(r.plugin.qualities(params));
  assert.ok((await r.plugin.qualities({ id: "42" })).every(q => q.available));
});
