'use strict';

/* ============================================================================
 * Kotoba · 日语小步
 * 单页应用：Supabase Auth 账户 → 场景/难度 → 30 节课 → 单元小测 → 大测试 → 总复习
 * 所有学习数据保存在 Supabase 的 public.user_progress 表。
 * ==========================================================================*/

/* ==========================================================================
 * 0. Supabase 配置与轻量客户端
 * 两种接法，任选其一：
 *   1) 直接填下面两个常量（Supabase → Project Settings → API）；
 *   2) 留空，在登录页的「连接 Supabase」面板里粘贴，存在浏览器里当站点设置。
 * 只能填 publishable / anon key，绝不能填 service_role 或 secret key。
 * 学习数据（档案、课程进度、单词、暂停位置）全部只写 user_progress 表。
 * ==========================================================================*/
const SUPABASE_URL_DEFAULT = "https://hhkshlzugznxsvqstekc.supabase.co";
const SUPABASE_ANON_KEY_DEFAULT = "sb_publishable_-WlWSNBPbSAtPUQ7sMZwRA_8PwAuGBs";

const SUPA_CONFIG_KEY = 'kotoba_supabase_config';

let SUPABASE_URL = '';
let SUPABASE_ANON_KEY = '';
let SUPABASE_READY = false;
let sb = null;

function looksLikeSupabase(url, key) {
  return /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(String(url || '').trim()) &&
    String(key || '').trim().length > 30 &&
    !/YOUR-|YOUR_|PASTE|service_role|secret/i.test(key);
}

function readSupaConfig() {
  const fallback = { url: SUPABASE_URL_DEFAULT.trim(), key: SUPABASE_ANON_KEY_DEFAULT.trim() };
  if (looksLikeSupabase(fallback.url, fallback.key)) return fallback;
  try {
    const raw = JSON.parse(localStorage.getItem(SUPA_CONFIG_KEY) || 'null');
    if (raw && looksLikeSupabase(raw.url, raw.key)) {
      return { url: String(raw.url).trim(), key: String(raw.key).trim() };
    }
  } catch (e) { /* ignore broken config */ }
  return { url: '', key: '' };
}

function applySupaConfig(cfg) {
  SUPABASE_URL = (cfg.url || '').replace(/\/+$/, '');
  SUPABASE_ANON_KEY = cfg.key || '';
  SUPABASE_READY = looksLikeSupabase(SUPABASE_URL, SUPABASE_ANON_KEY);
  sb = SUPABASE_READY ? { auth: authApi, from: table => makeQuery(table), rpc: callRpc } : null;
}

function saveSupaConfig(url, key) {
  try {
    localStorage.setItem(SUPA_CONFIG_KEY, JSON.stringify({ url: url.trim(), key: key.trim() }));
  } catch (e) { /* private mode: config stays only for this page load */ }
}

async function probeSupabase(url, key) {
  const res = await fetch(`${String(url).replace(/\/+$/, '')}/auth/v1/settings`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  });
  if (!res.ok) throw new Error(`连接失败（${res.status}）。检查 Project URL 与 anon key 是否属于同一个项目。`);
  return true;
}

const KEEP_LOGIN_KEY = 'kotoba_keep_login';
const SESSION_STORE_KEY = 'kotoba_supabase_session_v1';

function authStore() {
  return localStorage.getItem(KEEP_LOGIN_KEY) === '0' ? sessionStorage : localStorage;
}
function readStoredSession() {
  for (const store of [localStorage, sessionStorage]) {
    try {
      const raw = store.getItem(SESSION_STORE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* ignore broken storage */ }
  }
  return null;
}
function writeStoredSession(session) {
  try {
    authStore().setItem(SESSION_STORE_KEY, JSON.stringify(session));
    const other = authStore() === localStorage ? sessionStorage : localStorage;
    other.removeItem(SESSION_STORE_KEY);
  } catch (e) { /* private mode */ }
}
function clearStoredSession() {
  try {
    localStorage.removeItem(SESSION_STORE_KEY);
    sessionStorage.removeItem(SESSION_STORE_KEY);
  } catch (e) { /* ignore */ }
}
function normalizeSession(data) {
  if (!data || !data.access_token) return null;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || null,
    expires_at: data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
    user: data.user || null
  };
}
function authHeaders(token) {
  return {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}
async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return text; }
}
function errorFrom(payload, fallback) {
  if (payload && typeof payload === 'object') {
    return new Error(payload.error_description || payload.msg || payload.message || payload.error || fallback);
  }
  return new Error(payload || fallback);
}

let refreshPromise = null;
async function refreshSession(oldSession) {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: authHeaders(SUPABASE_ANON_KEY),
      body: JSON.stringify({ refresh_token: oldSession.refresh_token })
    });
    const payload = await readJson(res);
    if (!res.ok) throw errorFrom(payload, '登录已过期，请重新登录');
    const next = normalizeSession(payload);
    if (!next) throw new Error('刷新登录状态失败');
    if (!next.user) next.user = oldSession.user;
    writeStoredSession(next);
    return next;
  })();
  try { return await refreshPromise; }
  finally { refreshPromise = null; }
}

async function getValidSession() {
  const stored = readStoredSession();
  if (!stored) return null;
  const now = Math.floor(Date.now() / 1000);
  if (stored.expires_at && stored.expires_at <= now + 60) {
    try { return await refreshSession(stored); }
    catch (e) { clearStoredSession(); return null; }
  }
  return stored;
}

async function authFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}${path}`, options);
  const payload = await readJson(res);
  if (!res.ok) return { data: null, error: errorFrom(payload, '请求失败') };
  return { data: payload, error: null };
}

const authApi = {
  async getSession() {
    try {
      const session = await getValidSession();
      return { data: { session }, error: null };
    } catch (e) {
      return { data: { session: null }, error: e };
    }
  },
  async signInWithPassword({ email, password }) {
    const result = await authFetch('/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: authHeaders(SUPABASE_ANON_KEY),
      body: JSON.stringify({ email, password })
    });
    if (result.error) return { data: { session: null, user: null }, error: result.error };
    const session = normalizeSession(result.data);
    if (!session) return { data: { session: null, user: null }, error: new Error('登录没有返回会话') };
    writeStoredSession(session);
    return { data: { session, user: session.user }, error: null };
  },
  async signUp({ email, password, options = {} }) {
    const result = await authFetch('/auth/v1/signup', {
      method: 'POST',
      headers: authHeaders(SUPABASE_ANON_KEY),
      body: JSON.stringify({ email, password, data: options.data || {} })
    });
    if (result.error) return { data: { session: null, user: null }, error: result.error };
    const raw = result.data || {};
    const session = normalizeSession(raw.access_token ? raw : (raw.session || {}));
    if (session) writeStoredSession(session);
    return { data: { session, user: session ? session.user : (raw.user || null) }, error: null };
  },
  async signOut() {
    const session = readStoredSession();
    clearStoredSession();
    if (session && session.access_token) {
      try {
        await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
          method: 'POST',
          headers: authHeaders(session.access_token)
        });
      } catch (e) { /* local sign-out already done */ }
    }
    return { error: null };
  }
};

function makeQuery(table) {
  let method = 'GET';
  let body = null;
  let filters = [];
  let prefer = '';
  let mode = 'many';
  let onConflict = '';

  const builder = {
    select() {
      if (method === 'POST') prefer = 'return=representation';
      return builder;
    },
    eq(column, value) {
      filters.push(`${encodeURIComponent(column)}=eq.${encodeURIComponent(value)}`);
      return builder;
    },
    maybeSingle() { mode = 'maybe'; return builder; },
    single() { mode = 'single'; return builder; },
    insert(row) { method = 'POST'; body = row; return builder; },
    upsert(row, opts = {}) {
      method = 'POST';
      body = row;
      prefer = 'resolution=merge-duplicates,return=minimal';
      if (opts.onConflict) onConflict = opts.onConflict;
      return builder;
    },
    then(onFulfilled, onRejected) {
      return run().then(onFulfilled, onRejected);
    }
  };

  async function run() {
    const session = await getValidSession();
    const token = session ? session.access_token : SUPABASE_ANON_KEY;
    const headers = authHeaders(token);
    if (prefer) headers.Prefer = prefer;

    let url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}`;
    const params = filters.slice();
    if (onConflict) params.push('on_conflict=' + encodeURIComponent(onConflict));
    if (params.length) url += '?' + params.join('&');

    const res = await fetch(url, {
      method,
      headers,
      body: body == null ? undefined : JSON.stringify(body)
    });
    const payload = await readJson(res);
    if (!res.ok) return { data: null, error: errorFrom(payload, `数据库请求失败（${res.status}）`) };

    if (mode === 'single' || mode === 'maybe') {
      const row = Array.isArray(payload) ? payload[0] : payload;
      if (!row && mode === 'single') return { data: null, error: new Error('没有找到对应的记录') };
      return { data: row || null, error: null };
    }
    return { data: payload, error: null };
  }

  return builder;
}

/* 调用数据库函数（用于昵称查重等服务端逻辑）。 */
async function callRpc(fn, args) {
  try {
    const session = await getValidSession();
    const token = session ? session.access_token : SUPABASE_ANON_KEY;
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${encodeURIComponent(fn)}`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify(args || {})
    });
    const payload = await readJson(res);
    if (!res.ok) return { data: null, error: errorFrom(payload, `数据库函数失败（${res.status}）`) };
    return { data: payload, error: null };
  } catch (e) {
    return { data: null, error: e };
  }
}


/* ==========================================================================
 * 1. 场景包：场景词汇 + 场景例句
 * ==========================================================================*/
const SCENARIOS = {
  travel: {
    id: 'travel', name: '旅行', emoji: '✈️',
    tagline: '问路 · 酒店 · 点餐 · 购物',
    desc: '把日语用在下一趟旅行里：车站、旅馆、餐厅和土特产店。',
    words: [
      [['旅行', 'りょこう', 'ryokō', '旅行'], ['パスポート', 'パスポート', 'pasupōto', '护照']],
      [['旅館', 'りょかん', 'ryokan', '日式旅馆'], ['荷物', 'にもつ', 'nimotsu', '行李']],
      [['両替', 'りょうがえ', 'ryōgae', '换钱'], ['免税', 'めんぜい', 'menzei', '免税']],
      [['観光地', 'かんこうち', 'kankōchi', '景点'], ['地図', 'ちず', 'chizu', '地图']],
      [['お土産', 'おみやげ', 'omiyage', '特产'], ['温泉', 'おんせん', 'onsen', '温泉']],
      [['ツアー', 'ツアー', 'tsuā', '旅行团'], ['キャンセル', 'キャンセル', 'kyanseru', '取消']]
    ],
    sentences: [
      ['観光で来ました。', 'かんこうできました。', '我是来旅游的。', ['観光で', '来ました。']],
      ['明日の朝、出発します。', 'あしたのあさ、しゅっぱつします。', '明天早上出发。', ['明日の', '朝、', '出発します。']],
      ['これは免税になりますか。', 'これはめんぜいになりますか。', '这个可以免税吗？', ['これは', '免税に', 'なりますか。']],
      ['駅までどう行きますか。', 'えきまでどういきますか。', '到车站怎么走？', ['駅まで', 'どう', '行きますか。']],
      ['一緒に写真を撮りましょう。', 'いっしょにしゃしんをとりましょう。', '一起拍照吧。', ['一緒に', '写真を', '撮りましょう。']],
      ['お土産を買いたいです。', 'おみやげをかいたいです。', '我想买特产。', ['お土産を', '買いたいです。']]
    ]
  },
  anime: {
    id: 'anime', name: '动漫', emoji: '📺',
    tagline: '台词 · 声优 · 周边 · 圣地',
    desc: '从喜欢的动画和角色出发，学更口语、更有情绪的日语。',
    words: [
      [['アニメ', 'アニメ', 'anime', '动漫'], ['声優', 'せいゆう', 'seiyū', '声优']],
      [['放送', 'ほうそう', 'hōsō', '播出'], ['最新話', 'さいしんわ', 'saishinwa', '最新一集']],
      [['グッズ', 'グッズ', 'guzzu', '周边'], ['限定', 'げんてい', 'gentei', '限定']],
      [['聖地', 'せいち', 'seichi', '圣地'], ['展覧会', 'てんらんかい', 'tenrankai', '展览会']],
      [['推し', 'おし', 'oshi', '本命／推的偶像'], ['応援', 'おうえん', 'ōen', '应援']],
      [['上映', 'じょうえい', 'jōei', '上映'], ['感想', 'かんそう', 'kansō', '感想']]
    ],
    sentences: [
      ['このアニメが好きです。', 'このアニメがすきです。', '我喜欢这部动漫。', ['この', 'アニメが', '好きです。']],
      ['最新話を見ましたか。', 'さいしんわをみましたか。', '你看最新一集了吗？', ['最新話を', '見ましたか。']],
      ['限定グッズを買いました。', 'げんていグッズをかいました。', '我买了限定周边。', ['限定グッズを', '買いました。']],
      ['聖地を巡りたいです。', 'せいちをめぐりたいです。', '我想去巡圣地。', ['聖地を', '巡りたいです。']],
      ['推しを応援します。', 'おしをおうえんします。', '我为推的偶像应援。', ['推しを', '応援します。']],
      ['感想を聞かせてください。', 'かんそうをきかせてください。', '请说说你的感想。', ['感想を', '聞かせて', 'ください。']]
    ]
  },
  business: {
    id: 'business', name: '商务', emoji: '💼',
    tagline: '名片 · 会议 · 报价 · 出差',
    desc: '职场里的礼貌表达：名片、会议、拜访客户和写邮件。',
    words: [
      [['名刺', 'めいし', 'meishi', '名片'], ['会社', 'かいしゃ', 'kaisha', '公司']],
      [['会議', 'かいぎ', 'kaigi', '会议'], ['資料', 'しりょう', 'shiryō', '资料']],
      [['取引先', 'とりひきさき', 'torihikisaki', '客户／合作方'], ['見積もり', 'みつもり', 'mitsumori', '报价']],
      [['出張', 'しゅっちょう', 'shutchō', '出差'], ['訪問', 'ほうもん', 'hōmon', '拜访']],
      [['上司', 'じょうし', 'jōshi', '上司'], ['同僚', 'どうりょう', 'dōryō', '同事']],
      [['契約', 'けいやく', 'keiyaku', '合同'], ['締め切り', 'しめきり', 'shimekiri', '截止日期']]
    ],
    sentences: [
      ['はじめまして、会社の田中です。', 'はじめまして、かいしゃのたなかです。', '初次见面，我是公司的田中。', ['はじめまして、', '会社の', '田中です。']],
      ['会議は三時からです。', 'かいぎはさんじからです。', '会议从三点开始。', ['会議は', '三時からです。']],
      ['見積もりを送ります。', 'みつもりをおくります。', '我把报价发过去。', ['見積もりを', '送ります。']],
      ['来週、出張します。', 'らいしゅう、しゅっちょうします。', '下周出差。', ['来週、', '出張します。']],
      ['上司に報告します。', 'じょうしにほうこくします。', '向上司汇报。', ['上司に', '報告します。']],
      ['契約の締め切りは明日です。', 'けいやくのしめきりはあしたです。', '合同截止日期是明天。', ['契約の', '締め切りは', '明日です。']]
    ]
  },
  school: {
    id: 'school', name: '校园', emoji: '🎒',
    tagline: '课堂 · 社团 · 食堂 · 考试',
    desc: '教室、社团、食堂和考试，校园生活里最常用的表达。',
    words: [
      [['教室', 'きょうしつ', 'kyōshitsu', '教室'], ['部活', 'ぶかつ', 'bukatsu', '社团活动']],
      [['授業', 'じゅぎょう', 'jugyō', '课'], ['宿題', 'しゅくだい', 'shukudai', '作业']],
      [['食堂', 'しょくどう', 'shokudō', '食堂'], ['購買', 'こうばい', 'kōbai', '小卖部']],
      [['図書館', 'としょかん', 'toshokan', '图书馆'], ['体育館', 'たいいくかん', 'taiikukan', '体育馆']],
      [['先輩', 'せんぱい', 'senpai', '学长／学姐'], ['後輩', 'こうはい', 'kōhai', '学弟／学妹']],
      [['試験', 'しけん', 'shiken', '考试'], ['卒業', 'そつぎょう', 'sotsugyō', '毕业']]
    ],
    sentences: [
      ['おはよう、教室で会おう。', 'おはよう、きょうしつであおう。', '早上好，教室见。', ['おはよう、', '教室で', '会おう。']],
      ['宿題が多いです。', 'しゅくだいがおおいです。', '作业很多。', ['宿題が', '多いです。']],
      ['食堂で昼ご飯を食べます。', 'しょくどうでひるごはんをたべます。', '在食堂吃午饭。', ['食堂で', '昼ご飯を', '食べます。']],
      ['図書館は静かです。', 'としょかんはしずかです。', '图书馆很安静。', ['図書館は', '静かです。']],
      ['先輩に相談します。', 'せんぱいにそうだんします。', '找学长商量。', ['先輩に', '相談します。']],
      ['試験が終わりました。', 'しけんがおわりました。', '考试结束了。', ['試験が', '終わりました。']]
    ]
  },
  food: {
    id: 'food', name: '美食', emoji: '🍜',
    tagline: '点餐 · 味道 · 市场 · 预约',
    desc: '从拉面店到屋台，用日语点餐、问味道和预约座位。',
    words: [
      [['料理', 'りょうり', 'ryōri', '料理'], ['味', 'あじ', 'aji', '味道']],
      [['朝ご飯', 'あさごはん', 'asagohan', '早饭'], ['昼ご飯', 'ひるごはん', 'hirugohan', '午饭']],
      [['おかわり', 'おかわり', 'okawari', '再来一碗'], ['箸', 'はし', 'hashi', '筷子']],
      [['市場', 'いちば', 'ichiba', '市场'], ['屋台', 'やたい', 'yatai', '路边摊']],
      [['食欲', 'しょくよく', 'shokuyoku', '食欲'], ['好き嫌い', 'すききらい', 'sukikirai', '挑食']],
      [['満席', 'まんせき', 'manseki', '满座'], ['待ち時間', 'まちじかん', 'machijikan', '等待时间']]
    ],
    sentences: [
      ['この料理はおいしいです。', 'このりょうりはおいしいです。', '这道菜很好吃。', ['この', '料理は', 'おいしいです。']],
      ['朝ご飯を食べましたか。', 'あさごはんをたべましたか。', '吃早饭了吗？', ['朝ご飯を', '食べましたか。']],
      ['お箸をください。', 'おはしをください。', '请给我筷子。', ['お箸を', 'ください。']],
      ['市場で買い物します。', 'いちばでかいものします。', '在市场买东西。', ['市場で', '買い物します。']],
      ['辛いものが好きです。', 'からいものがすきです。', '我喜欢辣的。', ['辛いものが', '好きです。']],
      ['満席で待っています。', 'まんせきでまっています。', '满座了，正在等位。', ['満席で', '待っています。']]
    ]
  },
  daily: {
    id: 'daily', name: '日常', emoji: '🏠',
    tagline: '天气 · 家务 · 散步 · 朋友',
    desc: '一个人生活、天气、打扫和散步，最贴近每天的表达。',
    words: [
      [['台所', 'だいどころ', 'daidokoro', '厨房'], ['一人暮らし', 'ひとりぐらし', 'hitorigurashi', '独居生活']],
      [['天気', 'てんき', 'tenki', '天气'], ['雨', 'あめ', 'ame', '雨']],
      [['掃除', 'そうじ', 'sōji', '打扫'], ['洗濯', 'せんたく', 'sentaku', '洗衣服']],
      [['散歩', 'さんぽ', 'sanpo', '散步'], ['公園', 'こうえん', 'kōen', '公园']],
      [['彼氏', 'かれし', 'kareshi', '男朋友'], ['彼女', 'かのじょ', 'kanojo', '女朋友']],
      [['引っ越し', 'ひっこし', 'hikkoshi', '搬家'], ['近所', 'きんじょ', 'kinjo', '附近／邻居']]
    ],
    sentences: [
      ['一人暮らしは大変です。', 'ひとりぐらしはたいへんです。', '独居生活很不容易。', ['一人暮らしは', '大変です。']],
      ['今日は雨です。', 'きょうはあめです。', '今天下雨。', ['今日は', '雨です。']],
      ['部屋を掃除します。', 'へやをそうじします。', '打扫房间。', ['部屋を', '掃除します。']],
      ['公園を散歩します。', 'こうえんをさんぽします。', '在公园散步。', ['公園を', '散歩します。']],
      ['彼女と映画を見ます。', 'かのじょとえいがをみます。', '和女朋友看电影。', ['彼女と', '映画を', '見ます。']],
      ['来月、引っ越します。', 'らいげつ、ひっこします。', '下个月搬家。', ['来月、', '引っ越します。']]
    ]
  }
};

/* ==========================================================================
 * 2. 核心课程：6 单元 × 5 课 = 30 课
 * ==========================================================================*/
const RAW_UNITS = [
  {
    title: '起步：发音与寒暄', subtitle: '从第一句问候开始', color: '#3fae86', icon: 'あ',
    lessons: [
      {
        title: 'はじめまして', goal: '用日语打招呼、道谢和道歉',
        words: [
          ['こんにちは', 'こんにちは', 'konnichiwa', '你好'],
          ['おはよう', 'おはよう', 'ohayō', '早上好'],
          ['こんばんは', 'こんばんは', 'konbanwa', '晚上好'],
          ['さようなら', 'さようなら', 'sayōnara', '再见'],
          ['ありがとう', 'ありがとう', 'arigatō', '谢谢'],
          ['すみません', 'すみません', 'sumimasen', '不好意思／对不起']
        ],
        sentences: [
          ['はじめまして、田中です。', 'はじめまして、たなかです。', '初次见面，我是田中。', ['はじめまして、', '田中', 'です。']]
        ]
      },
      {
        title: 'わたしは学生です', goal: '介绍自己，说出身份',
        words: [
          ['わたし', 'わたし', 'watashi', '我'],
          ['あなた', 'あなた', 'anata', '你'],
          ['学生', 'がくせい', 'gakusei', '学生'],
          ['先生', 'せんせい', 'sensei', '老师'],
          ['名前', 'なまえ', 'namae', '名字'],
          ['です', 'です', 'desu', '是（礼貌体）']
        ],
        sentences: [
          ['わたしは学生です。', 'わたしはがくせいです。', '我是学生。', ['わたしは', '学生', 'です。']]
        ]
      },
      {
        title: 'お願いします', goal: '礼貌地请求、回应和道歉',
        words: [
          ['お願いします', 'おねがいします', 'onegaishimasu', '拜托了'],
          ['どうぞ', 'どうぞ', 'dōzo', '请'],
          ['はい', 'はい', 'hai', '是／好的'],
          ['いいえ', 'いいえ', 'iie', '不／不是'],
          ['どうも', 'どうも', 'dōmo', '多谢／你好（随意）'],
          ['ごめんなさい', 'ごめんなさい', 'gomennasai', '对不起']
        ],
        sentences: [
          ['コーヒーをお願いします。', 'コーヒーをおねがいします。', '请给我一杯咖啡。', ['コーヒーを', 'お願いします。']]
        ]
      },
      {
        title: '数字 1–5', goal: '说出 1 到 5，点东西的数量',
        words: [
          ['一', 'いち', 'ichi', '一'],
          ['二', 'に', 'ni', '二'],
          ['三', 'さん', 'san', '三'],
          ['四', 'よん', 'yon', '四'],
          ['五', 'ご', 'go', '五']
        ],
        sentences: [
          ['りんごを三つください。', 'りんごをみっつください。', '请给我三个苹果。', ['りんごを', '三つ', 'ください。']]
        ]
      },
      {
        title: '数字 6–10 与价格', goal: '说出 6 到 10，问多少钱',
        words: [
          ['六', 'ろく', 'roku', '六'],
          ['七', 'なな', 'nana', '七'],
          ['八', 'はち', 'hachi', '八'],
          ['九', 'きゅう', 'kyū', '九'],
          ['十', 'じゅう', 'jū', '十'],
          ['いくら', 'いくら', 'ikura', '多少钱']
        ],
        sentences: [
          ['これはいくらですか。', 'これはいくらですか。', '这个多少钱？', ['これは', 'いくら', 'ですか。']]
        ]
      }
    ]
  },
  {
    title: '时间与日常', subtitle: '把一天用日语过一遍', color: '#4a6fa5', icon: '時',
    lessons: [
      {
        title: '今は七時です', goal: '说时间和一天的时段',
        words: [
          ['今', 'いま', 'ima', '现在'],
          ['時', 'じ', 'ji', '点（钟点）'],
          ['分', 'ふん', 'fun', '分'],
          ['半', 'はん', 'han', '半'],
          ['朝', 'あさ', 'asa', '早上'],
          ['夜', 'よる', 'yoru', '晚上']
        ],
        sentences: [
          ['今は七時です。', 'いまはしちじです。', '现在是七点。', ['今は', '七時', 'です。']]
        ]
      },
      {
        title: '明日は月曜日', goal: '说今天、明天和星期',
        words: [
          ['今日', 'きょう', 'kyō', '今天'],
          ['明日', 'あした', 'ashita', '明天'],
          ['昨日', 'きのう', 'kinō', '昨天'],
          ['月曜日', 'げつようび', 'getsuyōbi', '星期一'],
          ['週末', 'しゅうまつ', 'shūmatsu', '周末'],
          ['毎日', 'まいにち', 'mainichi', '每天']
        ],
        sentences: [
          ['明日は月曜日です。', 'あしたはげつようびです。', '明天是星期一。', ['明日は', '月曜日', 'です。']]
        ]
      },
      {
        title: '起きる・寝る', goal: '说起床、睡觉、吃、喝、去、看',
        words: [
          ['起きる', 'おきる', 'okiru', '起床'],
          ['寝る', 'ねる', 'neru', '睡觉'],
          ['食べる', 'たべる', 'taberu', '吃'],
          ['飲む', 'のむ', 'nomu', '喝'],
          ['行く', 'いく', 'iku', '去'],
          ['見る', 'みる', 'miru', '看']
        ],
        sentences: [
          ['朝ごはんを食べます。', 'あさごはんをたべます。', '吃早饭。', ['朝ごはんを', '食べます。']]
        ]
      },
      {
        title: '水・ご飯・コーヒー', goal: '认识餐桌和家里的常见名词',
        words: [
          ['水', 'みず', 'mizu', '水'],
          ['ご飯', 'ごはん', 'gohan', '米饭／饭'],
          ['パン', 'パン', 'pan', '面包'],
          ['コーヒー', 'コーヒー', 'kōhī', '咖啡'],
          ['家', 'いえ', 'ie', '家'],
          ['学校', 'がっこう', 'gakkō', '学校']
        ],
        sentences: [
          ['家でコーヒーを飲みます。', 'いえでコーヒーをのみます。', '在家喝咖啡。', ['家で', 'コーヒーを', '飲みます。']]
        ]
      },
      {
        title: '大きい・小さい', goal: '用形容词描述大小、贵贱和味道',
        words: [
          ['大きい', 'おおきい', 'ōkii', '大的'],
          ['小さい', 'ちいさい', 'chiisai', '小的'],
          ['高い', 'たかい', 'takai', '贵的／高的'],
          ['安い', 'やすい', 'yasui', '便宜的'],
          ['おいしい', 'おいしい', 'oishii', '好吃的'],
          ['暑い', 'あつい', 'atsui', '热的']
        ],
        sentences: [
          ['このケーキはおいしいです。', 'このケーキはおいしいです。', '这个蛋糕很好吃。', ['この', 'ケーキは', 'おいしいです。']]
        ]
      }
    ]
  },
  {
    title: '购物与餐厅', subtitle: '点单、结账、说味道', color: '#e4573d', icon: '買',
    lessons: [
      {
        title: 'これをください', goal: '在店里指东西、买东西',
        words: [
          ['店', 'みせ', 'mise', '店'],
          ['円', 'えん', 'en', '日元'],
          ['買う', 'かう', 'kau', '买'],
          ['これ', 'これ', 'kore', '这个'],
          ['それ', 'それ', 'sore', '那个'],
          ['ください', 'ください', 'kudasai', '请给我']
        ],
        sentences: [
          ['これをください。', 'これをください。', '请给我这个。', ['これを', 'ください。']]
        ]
      },
      {
        title: 'おすすめは何ですか', goal: '看菜单、点单、结账',
        words: [
          ['メニュー', 'メニュー', 'menyū', '菜单'],
          ['注文', 'ちゅうもん', 'chūmon', '点单'],
          ['おすすめ', 'おすすめ', 'osusume', '推荐'],
          ['定食', 'ていしょく', 'teishoku', '套餐'],
          ['お会計', 'おかいけい', 'okaikei', '结账'],
          ['お水', 'おみず', 'omizu', '水（礼貌说法）']
        ],
        sentences: [
          ['おすすめは何ですか。', 'おすすめはなんですか。', '有什么推荐？', ['おすすめは', '何', 'ですか。']]
        ]
      },
      {
        title: '寿司を二つ', goal: '认识常见食物，点数量',
        words: [
          ['寿司', 'すし', 'sushi', '寿司'],
          ['ラーメン', 'ラーメン', 'rāmen', '拉面'],
          ['天ぷら', 'てんぷら', 'tenpura', '天妇罗'],
          ['カレー', 'カレー', 'karē', '咖喱'],
          ['お茶', 'おちゃ', 'ocha', '茶'],
          ['ビール', 'ビール', 'bīru', '啤酒']
        ],
        sentences: [
          ['寿司を二つください。', 'すしをふたつください。', '请给我两个寿司。', ['寿司を', '二つ', 'ください。']]
        ]
      },
      {
        title: '甘い・辛い', goal: '说味道和喜好',
        words: [
          ['甘い', 'あまい', 'amai', '甜的'],
          ['辛い', 'からい', 'karai', '辣的'],
          ['苦い', 'にがい', 'nigai', '苦的'],
          ['好き', 'すき', 'suki', '喜欢'],
          ['苦手', 'にがて', 'nigate', '不擅长／不喜欢'],
          ['とても', 'とても', 'totemo', '非常']
        ],
        sentences: [
          ['わたしは甘いものが好きです。', 'わたしはあまいものがすきです。', '我喜欢甜的东西。', ['わたしは', '甘いものが', '好きです。']]
        ]
      },
      {
        title: 'カードで払えますか', goal: '在便利店问支付方式',
        words: [
          ['袋', 'ふくろ', 'fukuro', '袋子'],
          ['レジ', 'レジ', 'reji', '收银台'],
          ['カード', 'カード', 'kādo', '卡'],
          ['現金', 'げんきん', 'genkin', '现金'],
          ['一つ', 'ひとつ', 'hitotsu', '一个'],
          ['全部', 'ぜんぶ', 'zenbu', '全部']
        ],
        sentences: [
          ['カードで払えますか。', 'カードではらえますか。', '可以用卡支付吗？', ['カードで', '払えますか。']]
        ]
      }
    ]
  },
  {
    title: '出行与地点', subtitle: '问路、坐车、求助', color: '#8a6fb0', icon: '駅',
    lessons: [
      {
        title: '駅はどこですか', goal: '问地点在哪里',
        words: [
          ['駅', 'えき', 'eki', '车站'],
          ['空港', 'くうこう', 'kūkō', '机场'],
          ['ホテル', 'ホテル', 'hoteru', '酒店'],
          ['トイレ', 'トイレ', 'toire', '厕所'],
          ['コンビニ', 'コンビニ', 'konbini', '便利店'],
          ['病院', 'びょういん', 'byōin', '医院']
        ],
        sentences: [
          ['駅はどこですか。', 'えきはどこですか。', '车站在哪里？', ['駅は', 'どこ', 'ですか。']]
        ]
      },
      {
        title: '電車に乗ります', goal: '说交通工具和上下车',
        words: [
          ['電車', 'でんしゃ', 'densha', '电车'],
          ['バス', 'バス', 'basu', '公交'],
          ['タクシー', 'タクシー', 'takushī', '出租车'],
          ['切符', 'きっぷ', 'kippu', '车票'],
          ['乗る', 'のる', 'noru', '乘坐'],
          ['降りる', 'おりる', 'oriru', '下车']
        ],
        sentences: [
          ['電車に乗ります。', 'でんしゃにのります。', '坐电车。', ['電車に', '乗ります。']]
        ]
      },
      {
        title: 'まっすぐ行ってください', goal: '说方向、远近',
        words: [
          ['右', 'みぎ', 'migi', '右'],
          ['左', 'ひだり', 'hidari', '左'],
          ['前', 'まえ', 'mae', '前'],
          ['後ろ', 'うしろ', 'ushiro', '后'],
          ['まっすぐ', 'まっすぐ', 'massugu', '直走'],
          ['近い', 'ちかい', 'chikai', '近的']
        ],
        sentences: [
          ['まっすぐ行ってください。', 'まっすぐいってください。', '请直走。', ['まっすぐ', '行って', 'ください。']]
        ]
      },
      {
        title: '写真を撮ってもいいですか', goal: '旅行中的动作：到达、出发、住宿、拍照',
        words: [
          ['着く', 'つく', 'tsuku', '到达'],
          ['出発', 'しゅっぱつ', 'shuppatsu', '出发'],
          ['泊まる', 'とまる', 'tomaru', '住宿'],
          ['観光', 'かんこう', 'kankō', '观光'],
          ['写真', 'しゃしん', 'shashin', '照片'],
          ['撮る', 'とる', 'toru', '拍（照）']
        ],
        sentences: [
          ['写真を撮ってもいいですか。', 'しゃしんをとってもいいですか。', '可以拍照吗？', ['写真を', '撮っても', 'いいですか。']]
        ]
      },
      {
        title: 'もう一度お願いします', goal: '迷路、求助、请对方再说一次',
        words: [
          ['助ける', 'たすける', 'tasukeru', '帮助'],
          ['迷う', 'まよう', 'mayou', '迷路'],
          ['大丈夫', 'だいじょうぶ', 'daijōbu', '没关系'],
          ['ゆっくり', 'ゆっくり', 'yukkuri', '慢慢地'],
          ['もう一度', 'もういちど', 'mō ichido', '再一次'],
          ['分かる', 'わかる', 'wakaru', '明白']
        ],
        sentences: [
          ['もう一度言ってください。', 'もういちどいってください。', '请再说一次。', ['もう一度', '言って', 'ください。']]
        ]
      }
    ]
  },
  {
    title: '人际与情感', subtitle: '家人、朋友、邀请和心情', color: '#d98a3d', icon: '人',
    lessons: [
      {
        title: 'これは友達です', goal: '介绍家人和朋友',
        words: [
          ['家族', 'かぞく', 'kazoku', '家人'],
          ['母', 'はは', 'haha', '母亲'],
          ['父', 'ちち', 'chichi', '父亲'],
          ['兄', 'あに', 'ani', '哥哥'],
          ['姉', 'あね', 'ane', '姐姐'],
          ['友達', 'ともだち', 'tomodachi', '朋友']
        ],
        sentences: [
          ['これはわたしの友達です。', 'これはわたしのともだちです。', '这是我的朋友。', ['これは', 'わたしの', '友達です。']]
        ]
      },
      {
        title: '今日は楽しいです', goal: '说开心、难过、累和担心',
        words: [
          ['嬉しい', 'うれしい', 'ureshii', '开心'],
          ['悲しい', 'かなしい', 'kanashii', '难过'],
          ['疲れた', 'つかれた', 'tsukareta', '累了'],
          ['元気', 'げんき', 'genki', '精神好'],
          ['心配', 'しんぱい', 'shinpai', '担心'],
          ['楽しい', 'たのしい', 'tanoshii', '快乐']
        ],
        sentences: [
          ['今日はとても楽しいです。', 'きょうはとてもたのしいです。', '今天非常开心。', ['今日は', 'とても', '楽しいです。']]
        ]
      },
      {
        title: '一緒に行きませんか', goal: '发出邀请、接受或拒绝',
        words: [
          ['一緒に', 'いっしょに', 'issho ni', '一起'],
          ['誘う', 'さそう', 'sasou', '邀请'],
          ['暇', 'ひま', 'hima', '有空'],
          ['予定', 'よてい', 'yotei', '计划'],
          ['行こう', 'いこう', 'ikō', '去吧'],
          ['もちろん', 'もちろん', 'mochiron', '当然']
        ],
        sentences: [
          ['一緒に行きませんか。', 'いっしょにいきませんか。', '要一起去吗？', ['一緒に', '行きませんか。']]
        ]
      },
      {
        title: 'ペンを貸してください', goal: '借东西、等待、请求许可',
        words: [
          ['貸す', 'かす', 'kasu', '借出'],
          ['借りる', 'かりる', 'kariru', '借入'],
          ['待つ', 'まつ', 'matsu', '等'],
          ['使う', 'つかう', 'tsukau', '使用'],
          ['てもいい', 'てもいい', 'temo ii', '可以做…'],
          ['てはいけない', 'てはいけない', 'tewa ikenai', '不可以做…']
        ],
        sentences: [
          ['ペンを貸してください。', 'ペンをかしてください。', '请借我一支笔。', ['ペンを', '貸して', 'ください。']]
        ]
      },
      {
        title: 'お疲れ様でした', goal: '一天里最常用的寒暄',
        words: [
          ['お疲れ様', 'おつかれさま', 'otsukaresama', '辛苦了'],
          ['いただきます', 'いただきます', 'itadakimasu', '我开动了'],
          ['ごちそうさま', 'ごちそうさま', 'gochisōsama', '多谢款待'],
          ['おやすみ', 'おやすみ', 'oyasumi', '晚安'],
          ['いってきます', 'いってきます', 'ittekimasu', '我出门了'],
          ['ただいま', 'ただいま', 'tadaima', '我回来了']
        ],
        sentences: [
          ['今日もお疲れ様でした。', 'きょうもおつかれさまでした。', '今天也辛苦了。', ['今日も', 'お疲れ様', 'でした。']]
        ]
      }
    ]
  },
  {
    title: '场景实战', subtitle: '把 30 节课用到真实对话里', color: '#2f8f9e', icon: '話',
    lessons: [
      {
        title: '二人で予約したいです', goal: '餐厅预约、座位、打包',
        words: [
          ['予約', 'よやく', 'yoyaku', '预约'],
          ['席', 'せき', 'seki', '座位'],
          ['二人', 'ふたり', 'futari', '两个人'],
          ['禁煙', 'きんえん', 'kin\'en', '禁烟'],
          ['お皿', 'おさら', 'osara', '盘子'],
          ['持ち帰り', 'もちかえり', 'mochikaeri', '打包／带走']
        ],
        sentences: [
          ['二人で予約したいです。', 'ふたりでよやくしたいです。', '想预约两个人的座位。', ['二人で', '予約したいです。']]
        ]
      },
      {
        title: '試着してもいいですか', goal: '买衣服：尺寸、颜色、退货',
        words: [
          ['試着', 'しちゃく', 'shichaku', '试穿'],
          ['サイズ', 'サイズ', 'saizu', '尺寸'],
          ['色', 'いろ', 'iro', '颜色'],
          ['返品', 'へんぴん', 'henpin', '退货'],
          ['レシート', 'レシート', 'reshīto', '小票'],
          ['売り切れ', 'うりきれ', 'urikire', '卖完了']
        ],
        sentences: [
          ['試着してもいいですか。', 'しちゃくしてもいいですか。', '可以试穿吗？', ['試着しても', 'いいですか。']]
        ]
      },
      {
        title: '渋谷で乗り換えてください', goal: '换乘、站台、晚点',
        words: [
          ['乗り換え', 'のりかえ', 'norikae', '换乘'],
          ['何番線', 'なんばんせん', 'nanbansen', '几号站台'],
          ['急行', 'きゅうこう', 'kyūkō', '急行'],
          ['各駅', 'かくえき', 'kakueki', '每站停车'],
          ['遅れる', 'おくれる', 'okureru', '晚点'],
          ['到着', 'とうちゃく', 'tōchaku', '到达']
        ],
        sentences: [
          ['渋谷で乗り換えてください。', 'しぶやでのりかえてください。', '请在涩谷换乘。', ['渋谷で', '乗り換えて', 'ください。']]
        ]
      },
      {
        title: 'チェックインをお願いします', goal: '酒店入住、退房、房间设施',
        words: [
          ['チェックイン', 'チェックイン', 'chekkuin', '入住'],
          ['チェックアウト', 'チェックアウト', 'chekkuauto', '退房'],
          ['部屋', 'へや', 'heya', '房间'],
          ['鍵', 'かぎ', 'kagi', '钥匙'],
          ['朝食', 'ちょうしょく', 'chōshoku', '早餐'],
          ['Wi-Fi', 'ワイファイ', 'waifai', '无线网络']
        ],
        sentences: [
          ['チェックインをお願いします。', 'チェックインをおねがいします。', '麻烦办理入住。', ['チェックインを', 'お願いします。']]
        ]
      },
      {
        title: 'また会いましょう', goal: '聊最近、工作、爱好，道别',
        words: [
          ['最近', 'さいきん', 'saikin', '最近'],
          ['仕事', 'しごと', 'shigoto', '工作'],
          ['趣味', 'しゅみ', 'shumi', '爱好'],
          ['音楽', 'おんがく', 'ongaku', '音乐'],
          ['映画', 'えいが', 'eiga', '电影'],
          ['また', 'また', 'mata', '再／又']
        ],
        sentences: [
          ['また会いましょう。', 'またあいましょう。', '下次再见吧。', ['また', '会いましょう。']]
        ]
      }
    ]
  }
];

/* ==========================================================================
 * 3. 难度
 * ==========================================================================*/
const LEVELS = {
  zero: {
    name: '零基础', desc: '从问候和假名开始，罗马音全程提示，练习以选择为主。',
    practice: 6, quiz: 4, romaji: true, kana: true,
    types: ['mc-jp', 'mc-zh', 'listen', 'mc-jp', 'fill', 'order']
  },
  basic: {
    name: '有一点基础', desc: '认识假名，减少罗马音提示，加入读音和造句练习。',
    practice: 7, quiz: 4, romaji: false, kana: true,
    types: ['mc-zh', 'mc-jp', 'listen', 'kana', 'fill', 'order', 'mc-jp']
  },
  advanced: {
    name: '能简单交流', desc: '强化听辨、读音和造句，练习更多、节奏更快。',
    practice: 8, quiz: 5, romaji: false, kana: false,
    types: ['mc-zh', 'listen', 'kana', 'fill', 'order', 'mc-jp', 'fill', 'order']
  }
};

/* ==========================================================================
 * 4. 内容构建
 * ==========================================================================*/
function wordObj(arr, ctx) {
  return {
    jp: arr[0], kana: arr[1], romaji: arr[2], zh: arr[3],
    key: arr[0], scenario: false, lesson: null, unit: null,
    ...ctx
  };
}

function buildCurriculum(scenarioId) {
  const pack = SCENARIOS[scenarioId] || null;
  return RAW_UNITS.map((unit, ui) => {
    const lessons = unit.lessons.map((l, li) => {
      const id = ui * 5 + li + 1;
      const words = l.words.map(a => wordObj(a, { lesson: id, unit: ui }));
      if (pack && (li === 0 || li === 2)) {
        const extra = pack.words[ui][li === 0 ? 0 : 1];
        words.push(wordObj(extra, { lesson: id, unit: ui, scenario: true }));
      }
      const sentences = l.sentences.map(s => ({
        jp: s[0], kana: s[1], zh: s[2], tokens: s[3],
        lesson: id, unit: ui, scenario: false
      }));
      if (pack && li === 4) {
        const s = pack.sentences[ui];
        sentences.push({
          jp: s[0], kana: s[1], zh: s[2], tokens: s[3],
          lesson: id, unit: ui, scenario: true
        });
      }
      return {
        id, unit: ui, indexInUnit: li, title: l.title, goal: l.goal,
        words, sentences, unitTitle: unit.title
      };
    });
    return { ...unit, index: ui, lessons };
  });
}

let curriculum = buildCurriculum('travel');

function allLessons() {
  return curriculum.flatMap(u => u.lessons);
}
function getLesson(id) {
  return allLessons().find(l => l.id === id) || null;
}
function wordPool(maxId) {
  const out = [];
  allLessons().forEach(l => { if (l.id <= maxId) out.push(...l.words); });
  return uniqBy(out, w => w.key);
}
function sentencePool(maxId) {
  const out = [];
  allLessons().forEach(l => { if (l.id <= maxId) out.push(...l.sentences); });
  return uniqBy(out, s => s.jp);
}
function tokenPool(maxId) {
  const out = [];
  sentencePool(maxId).forEach(s => out.push(...s.tokens));
  // 早期的课句子很少，把单词也作为填空选项的补充，保证每题都有 4 个选项
  wordPool(maxId).forEach(w => {
    if (w.jp.length <= 8) out.push(w.jp);
  });
  return uniqBy(out, t => t);
}

/* ==========================================================================
 * 5. 工具
 * ==========================================================================*/
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function sample(arr, n) { return shuffle(arr).slice(0, n); }
function uniqBy(arr, keyFn) {
  const seen = new Set();
  return arr.filter(x => {
    const k = keyFn(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

/* ==========================================================================
 * 6. 练习生成器
 * ==========================================================================*/
function canSpeak() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

function zhChoice(word, pool) {
  const ds = sample(uniqBy(pool.filter(w => w.key !== word.key && w.zh !== word.zh), w => w.zh), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([word, ...ds]);
  return {
    options: opts.map(w => ({ main: w.zh })),
    answer: opts.findIndex(w => w.key === word.key)
  };
}

function exMcJp(word, pool, phase) {
  const c = zhChoice(word, pool);
  if (!c) return null;
  return {
    type: 'mc-jp', phase, word, prompt: '这个日语是什么意思？',
    options: c.options, answer: c.answer
  };
}

function exMcZh(word, pool, cfg, phase) {
  const ds = sample(uniqBy(pool.filter(w => w.key !== word.key && w.jp !== word.jp), w => w.jp), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([word, ...ds]);
  return {
    type: 'mc-zh', phase, word, prompt: '选择正确的日语说法',
    options: opts.map(w => ({ main: w.jp, sub: cfg && cfg.kana ? w.kana : '' })),
    answer: opts.findIndex(w => w.key === word.key)
  };
}

function exListen(word, pool, phase) {
  const c = zhChoice(word, pool);
  if (!c) return null;
  return {
    type: 'listen', phase, word, prompt: '听发音，选出它的意思',
    options: c.options, answer: c.answer
  };
}

function exKana(word, pool, phase) {
  if (word.kana === word.jp) return null;
  const ds = sample(uniqBy(pool.filter(w => w.kana !== w.jp && w.kana !== word.kana), w => w.kana), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([word, ...ds]);
  return {
    type: 'kana', phase, word, prompt: '这个词怎么读？',
    options: opts.map(w => ({ main: w.kana })),
    answer: opts.findIndex(w => w.key === word.key)
  };
}

function exFill(sentence, tokens, phase) {
  if (!sentence || !sentence.tokens || sentence.tokens.length < 2) return null;
  const idxs = sentence.tokens
    .map((t, i) => i)
    .filter(i => /^(は|を|に|で|が|と|も|へ|の|から|まで)/.test(sentence.tokens[i]));
  const idx = idxs.length ? pick(idxs) : Math.max(0, sentence.tokens.length - 2);
  const answer = sentence.tokens[idx];
  const ds = sample(uniqBy(tokens.filter(t => t !== answer && t.length <= 8), t => t), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([answer, ...ds]);
  return {
    type: 'fill', phase, sentence, blankIndex: idx, prompt: '选词填空，补全句子',
    options: opts.map(t => ({ main: t })), answer: opts.indexOf(answer)
  };
}

function exOrder(sentence, phase) {
  if (!sentence || !sentence.tokens || sentence.tokens.length < 3) return null;
  let sh = shuffle(sentence.tokens);
  let guard = 0;
  while (sh.join('') === sentence.tokens.join('') && guard++ < 12) sh = shuffle(sentence.tokens);
  return {
    type: 'order', phase, sentence, prompt: '把词语排成正确的句子',
    bank: sh, answerTokens: sentence.tokens
  };
}

function buildQuiz(lesson, cfg, count) {
  const pool = wordPool(lesson.id);
  const tPool = tokenPool(lesson.id);
  const words = shuffle(lesson.words);
  const sentences = shuffle(lesson.sentences);
  const types = ['mc-jp', 'mc-zh', 'fill', 'listen'];
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = types[i % types.length];
    const w = words[i % words.length];
    const s = sentences[i % sentences.length];
    let ex = null;
    if (t === 'fill') ex = exFill(s, tPool, 'quiz');
    else if (t === 'listen') ex = canSpeak() ? exListen(w, pool, 'quiz') : exMcJp(w, pool, 'quiz');
    else if (t === 'mc-zh') ex = exMcZh(w, pool, cfg, 'quiz');
    else ex = exMcJp(w, pool, 'quiz');
    if (!ex) ex = exMcJp(w, pool, 'quiz');
    if (ex) out.push(ex);
  }
  let guard = 0;
  while (out.length < count && guard++ < 20) {
    const ex = exMcJp(words[out.length % words.length], pool, 'quiz');
    if (!ex) break;
    out.push(ex);
  }
  return out;
}

function buildLessonItems(lesson, cfg) {
  const pool = wordPool(lesson.id);
  const tPool = tokenPool(lesson.id);
  const words = shuffle(lesson.words);
  const sentences = shuffle(lesson.sentences);
  const items = lesson.words.map(w => ({ type: 'teach', phase: 'learn', word: w }));
  const practice = [];
  for (let i = 0; i < cfg.practice; i++) {
    const type = cfg.types[i % cfg.types.length];
    const w = words[i % words.length];
    const s = sentences[i % sentences.length];
    let ex = null;
    if (type === 'mc-jp') ex = exMcJp(w, pool, 'learn');
    else if (type === 'mc-zh') ex = exMcZh(w, pool, cfg, 'learn');
    else if (type === 'listen') ex = canSpeak() ? exListen(w, pool, 'learn') : exMcJp(w, pool, 'learn');
    else if (type === 'kana') ex = exKana(w, pool, 'learn');
    else if (type === 'fill') ex = exFill(s, tPool, 'learn');
    else if (type === 'order') ex = exOrder(s, 'learn');
    if (!ex) ex = exMcJp(w, pool, 'learn') || exMcZh(w, pool, cfg, 'learn');
    if (ex) practice.push(ex);
  }
  const quiz = buildQuiz(lesson, cfg, cfg.quiz);
  return [...items, ...practice, ...quiz];
}

function buildMixedTest(maxId, count, cfg, lessons, phase) {
  const pool = wordPool(maxId);
  const tPool = tokenPool(maxId);
  const scope = lessons || allLessons().filter(l => l.id <= maxId);
  const words = scope.flatMap(l => l.words);
  const sentences = scope.flatMap(l => l.sentences);
  const types = ['mc-jp', 'mc-zh', 'listen', 'kana', 'fill', 'order', 'mc-jp', 'mc-zh', 'fill', 'order'];
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = types[i % types.length];
    const w = words[Math.floor(Math.random() * words.length)];
    const s = sentences[Math.floor(Math.random() * sentences.length)];
    let ex = null;
    if (t === 'mc-jp') ex = exMcJp(w, pool, phase);
    else if (t === 'mc-zh') ex = exMcZh(w, pool, cfg, phase);
    else if (t === 'listen') ex = canSpeak() ? exListen(w, pool, phase) : exMcJp(w, pool, phase);
    else if (t === 'kana') ex = exKana(w, pool, phase);
    else if (t === 'fill') ex = exFill(s, tPool, phase);
    else if (t === 'order') ex = exOrder(s, phase);
    if (!ex) ex = exMcJp(w, pool, phase);
    if (ex) out.push(ex);
  }
  let guard = 0;
  while (out.length < count && guard++ < 30) {
    const ex = exMcJp(words[guard % words.length], pool, phase);
    if (!ex) break;
    out.push(ex);
  }
  return out;
}

function buildUnitTest(unitIndex, cfg) {
  const u = curriculum[unitIndex];
  const maxId = u.lessons[u.lessons.length - 1].id;
  return buildMixedTest(maxId, 10, cfg, u.lessons, 'test');
}

function buildRemedialItems(unitIndex) {
  const ut = user.unitTests[unitIndex] || {};
  const wrong = ut.retryItems || [];
  let words = uniqBy(wrong.filter(x => x.type === 'word'), w => w.key);
  const sentences = uniqBy(wrong.filter(x => x.type === 'sentence'), s => 's:' + s.jp);
  const unitWords = curriculum[unitIndex].lessons.flatMap(l => l.words);
  if (words.length < 2) {
    shuffle(unitWords).forEach(w => {
      if (words.length < 2 && !words.some(x => x.key === w.key)) words.push(w);
    });
  }
  const items = [];
  words.slice(0, 6).forEach(w => items.push({ type: 'teach', phase: 'remedial', word: w }));
  sentences.slice(0, 2).forEach(s => items.push({ type: 'teach-sentence', phase: 'remedial', sentence: s }));

  const maxId = curriculum[unitIndex].lessons[curriculum[unitIndex].lessons.length - 1].id;
  const pool = wordPool(maxId);
  const tPool = tokenPool(maxId);
  const exs = [];
  words.slice(0, 3).forEach(w => {
    const ex = exMcJp(w, pool, 'remedial') || (canSpeak() ? exListen(w, pool, 'remedial') : null);
    if (ex) exs.push(ex);
  });
  sentences.slice(0, 2).forEach(s => {
    const ex = exFill(s, tPool, 'remedial') || exOrder(s, 'remedial');
    if (ex) exs.push(ex);
  });
  let guard = 0;
  while (exs.length < 3 && words.length && guard++ < 12) {
    const ex = exMcJp(words[exs.length % words.length], pool, 'remedial');
    if (!ex) break;
    exs.push(ex);
  }
  return [...items, ...exs];
}

function buildReviewItems() {
  const pool = wordPool(30);
  const tPool = tokenPool(30);
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const finalWrong = (user.finalTest && user.finalTest.wrongKeys ? user.finalTest.wrongKeys : [])
    .filter(x => x.type === 'word' && x.key);
  const chosen = [];
  const add = w => {
    if (!w || !user.words[w.key] || !user.words[w.key].learned) return;
    if (chosen.some(x => x.key === w.key)) return;
    chosen.push(w);
  };

  // 大测试错题最优先
  finalWrong.slice(0, 3).forEach(add);
  // 再加几个最薄弱的词
  weakWords(8).slice(0, 3).forEach(add);

  // 每个单元至少保留一个名额，保证 6 个场景都被复习到
  curriculum.forEach((u, ui) => {
    const represented = chosen.some(w => w.lesson && Math.ceil(w.lesson / 5) - 1 === ui);
    if (represented) return;
    const unitWords = u.lessons.flatMap(l => l.words).filter(w => user.words[w.key] && user.words[w.key].learned);
    const candidates = unitWords.filter(w => !chosen.some(x => x.key === w.key));
    if (candidates.length) add(shuffle(candidates)[0]);
  });

  // 剩余名额用薄弱词和大测试错题填满
  weakWords(20).forEach(w => { if (chosen.length < 12) add(w); });
  finalWrong.forEach(w => { if (chosen.length < 12) add(w); });

  const list = chosen.slice(0, 12);
  const items = [];
  list.forEach((w, i) => {
    let ex;
    if (i % 4 === 1) ex = exMcZh(w, pool, cfg, 'review');
    else if (i % 4 === 3) ex = canSpeak() ? exListen(w, pool, 'review') : exMcJp(w, pool, 'review');
    else ex = exMcJp(w, pool, 'review');
    if (!ex) ex = exMcJp(w, pool, 'review');
    if (ex) items.push(ex);
  });

  const wrongSentences = (user.finalTest && user.finalTest.wrongKeys ? user.finalTest.wrongKeys : [])
    .filter(x => x.type === 'sentence').slice(0, 3);
  wrongSentences.forEach(sn => {
    const ex = exFill(sn, tPool, 'review') || exOrder(sn, 'review');
    if (ex) items.push(ex);
  });

  if (items.length < 4) {
    Object.values(user.words).filter(w => w.learned).slice(0, 4).forEach(w => {
      const ex = exMcJp(w, pool, 'review');
      if (ex) items.push(ex);
    });
  }
  return shuffle(items).slice(0, 14);
}

/* ==========================================================================
 * 7. 云端学习档案 / Supabase
 * 学习数据只写入 public.user_progress；浏览器只保留 Supabase 登录令牌。
 * ==========================================================================*/
const STORE_KEY = 'kotoba_db_v1';          // 旧版本地数据，仅用于一次性迁移
const SESSION_KEY = 'kotoba_session_v1';    // 旧版本地登录标记，仅用于清理

let user = null;
let activeSession = null;
let currentView = 'learn';
let ob = { step: 1, scenario: null, level: null };
let cards = { list: [], index: 0, flipped: false, unit: 'all', unmastered: false };
let toastTimer = null;
let saveTimer = null;
let saveChain = Promise.resolve();
let lastSaveOk = true;
let saveErrorShown = false;

function defaultProfile() {
  return { scenario: null, level: null, scenarioName: '', levelName: '', onboarded: false };
}
function defaultStats() {
  return { xp: 0, sessions: 0, answers: 0, correct: 0, days: {} };
}
function blankProgress() {
  return {
    profile: defaultProfile(),
    stats: defaultStats(),
    lessons: {},
    unitTests: {},
    finalTest: null,
    reviews: { count: 0, lastAt: null },
    words: {},
    activeSession: null
  };
}

/* 旧版本地数据：只在用户主动迁移时读取。 */
function readLegacyDB() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || !d.users || !Object.keys(d.users).length) return null;
    return d;
  } catch (e) {
    return null;
  }
}

function streakFor(u) {
  const days = (u && u.stats && u.stats.days) || {};
  const d = new Date();
  if (!days[dayKey(d)]) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days[dayKey(d)]) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

function latestPracticeDate(u) {
  const days = (u && u.stats && u.stats.days) || {};
  const keys = Object.keys(days).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  return keys.length ? keys[keys.length - 1] : null;
}

function completedTaskIds(u) {
  const ids = [];
  Object.keys((u && u.lessons) || {}).forEach(id => {
    if (u.lessons[id] && u.lessons[id].done) ids.push(`lesson-${id}`);
  });
  Object.keys((u && u.unitTests) || {}).forEach(ui => {
    if (u.unitTests[ui] && u.unitTests[ui].cleared) ids.push(`unit-test-${Number(ui) + 1}`);
  });
  if (u && u.finalTest && u.finalTest.done) ids.push('final-test');
  if (u && u.reviews && u.reviews.count > 0) ids.push('review');
  return ids;
}

function buildCloudRow(u) {
  const stats = Object.assign(defaultStats(), u.stats || {});
  return {
    user_id: u.id,
    email: u.email || null,
    display_name: u.username || null,
    total_xp: Number(stats.xp) || 0,
    completed_task_ids: completedTaskIds(u),
    current_streak: streakFor(u),
    last_practice_date: latestPracticeDate(u),
    profile: u.profile || {},
    stats,
    lessons: u.lessons || {},
    unit_tests: u.unitTests || {},
    final_test: u.finalTest || null,
    reviews: u.reviews || { count: 0, lastAt: null },
    words: u.words || {},
    active_session: u.activeSession || null
  };
}

function hydrateUser(authUser, row) {
  const meta = authUser.user_metadata || {};
  const profile = Object.assign(defaultProfile(), row.profile || {});
  const stats = Object.assign(defaultStats(), row.stats || {});
  stats.xp = Number(row.total_xp) || 0;
  if (!stats.days || typeof stats.days !== 'object') stats.days = {};

  user = {
    id: authUser.id,
    email: authUser.email || row.email || '',
    username: row.display_name || meta.username || (authUser.email || '学习者').split('@')[0],
    createdAt: row.created_at ? Date.parse(row.created_at) : Date.now(),
    profile,
    stats,
    lessons: row.lessons || {},
    unitTests: row.unit_tests || {},
    finalTest: row.final_test || null,
    reviews: row.reviews || { count: 0, lastAt: null },
    words: row.words || {},
    activeSession: row.active_session || null
  };
}

async function ensureProgressRow(authUser) {
  if (!sb) throw new Error('尚未连接 Supabase');
  const existing = await sb
    .from('user_progress')
    .select('*')
    .eq('user_id', authUser.id)
    .maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) return existing.data;

  const meta = authUser.user_metadata || {};
  const displayName = meta.username || (authUser.email || '学习者').split('@')[0];
  const created = await sb
    .from('user_progress')
    .insert({ user_id: authUser.id, email: authUser.email, display_name: displayName })
    .select()
    .single();

  if (!created.error && created.data) return created.data;

  // A database trigger may have inserted the row first; read it again.
  const retry = await sb
    .from('user_progress')
    .select('*')
    .eq('user_id', authUser.id)
    .maybeSingle();
  if (retry.data) return retry.data;
  throw created.error || retry.error || new Error('无法创建学习档案');
}

async function persistUser(snapshot) {
  if (!sb || !snapshot || !snapshot.id) return false;
  try {
    const { error } = await sb
      .from('user_progress')
      .upsert(buildCloudRow(snapshot), { onConflict: 'user_id' });
    if (error) throw error;
    lastSaveOk = true;
    return true;
  } catch (error) {
    lastSaveOk = false;
    if (!saveErrorShown) {
      saveErrorShown = true;
      toast('云端保存失败：' + (error.message || '请检查网络'));
      setTimeout(() => { saveErrorShown = false; }, 5000);
    }
    return false;
  }
}

/* 所有旧的 saveDB() 调用点保持不变，实际写入云端。 */
function saveDB() {
  if (!user || !sb || !user.id) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const snapshot = user;
    saveChain = saveChain.then(() => persistUser(snapshot)).catch(() => false);
  }, 220);
}

async function saveCloudNow() {
  if (!user || !sb || !user.id) return false;
  clearTimeout(saveTimer);
  const snapshot = user;
  saveChain = saveChain.then(() => persistUser(snapshot)).catch(() => false);
  await saveChain;
  return lastSaveOk;
}

function ensureWord(w) {
  if (!user.words[w.key]) {
    user.words[w.key] = {
      key: w.key,
      jp: w.jp, kana: w.kana, romaji: w.romaji, zh: w.zh,
      lesson: w.lesson, unit: w.unit, learned: false, learnedAt: null,
      seen: 0, correct: 0, wrong: 0, mastered: false, priority: false, lastSeen: null
    };
  }
  const rec = user.words[w.key];
  rec.key = w.key;
  rec.jp = w.jp; rec.kana = w.kana; rec.romaji = w.romaji;
  rec.zh = w.zh; rec.lesson = w.lesson;
  if (w.unit != null) rec.unit = w.unit;
  return rec;
}
function bumpWord(w, ok) {
  const rec = ensureWord(w);
  rec.seen++;
  if (ok) rec.correct++; else rec.wrong++;
  rec.lastSeen = Date.now();
}

function addXp(n) {
  user.stats.xp = (user.stats.xp || 0) + n;
}
function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function touchDay() {
  if (!user.stats.days) user.stats.days = {};
  user.stats.days[dayKey()] = true;
}
function calcStreak() {
  const days = user.stats.days || {};
  const d = new Date();
  if (!days[dayKey(d)]) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days[dayKey(d)]) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

function lessonDoneCount() {
  return Object.values(user.lessons).filter(l => l.done).length;
}
function unitsClearedCount() {
  return curriculum.filter((u, i) => user.unitTests[i] && user.unitTests[i].cleared).length;
}
function learnedWords() {
  return Object.values(user.words).filter(w => w.learned);
}
function weakWords(limit) {
  const list = learnedWords();
  const scored = list.map(w => {
    const acc = (w.correct + 0.5) / (w.seen + 1);
    const penalty = (w.priority ? 0.4 : 0) + (w.mastered ? 0.35 : 0);
    return { w, score: acc - penalty };
  }).sort((a, b) => a.score - b.score);
  return scored.slice(0, limit).map(x => x.w);
}

/* ==========================================================================
 * 8. 声音
 * ==========================================================================*/
let jaVoice = null;
function pickVoice() {
  if (!canSpeak()) return null;
  const voices = window.speechSynthesis.getVoices();
  jaVoice = voices.find(v => v.lang && v.lang.toLowerCase().indexOf('ja') === 0) || null;
  return jaVoice;
}
function speak(text) {
  if (!canSpeak()) { toast('当前浏览器不支持语音朗读'); return; }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  u.rate = 0.92;
  u.pitch = 1;
  const v = pickVoice();
  if (v) u.voice = v;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}
if (canSpeak()) {
  window.speechSynthesis.onvoiceschanged = () => pickVoice();
}

/* ==========================================================================
 * 9. 界面基础
 * ==========================================================================*/
function toast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function showScreen(name) {
  ['auth', 'onboarding', 'app'].forEach(k => {
    const el = $('#screen-' + k);
    if (el) el.hidden = (k !== name);
  });
  window.scrollTo(0, 0);
}

function setCloudStatus(text, isError = false) {
  const el = $('#cloud-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('warn', !!isError);
}

function authErrorMessage(error) {
  const msg = String((error && error.message) || error || '');
  if (/Invalid login credentials/i.test(msg)) return '邮箱或密码不正确';
  if (/Email not confirmed/i.test(msg)) return '请先打开邮箱里的验证链接，再回来登录';
  if (/User already registered/i.test(msg)) return '这个邮箱已经注册过了，请直接登录';
  if (/Password should be at least/i.test(msg)) return '密码至少 8 位';
  if (/Database error saving new user|duplicate key|23505/i.test(msg)) return '这个昵称已经被使用了，换一个吧';
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return '网络连不上 Supabase，检查网络与 Project URL';
  if (/rate limit|too many/i.test(msg)) return '尝试次数过多，请稍后再试';
  return msg || '操作失败，请稍后再试';
}

let enteringUserId = null;

async function enterWithSession(authUser) {
  if (!authUser) return;
  if (enteringUserId === authUser.id) return;
  enteringUserId = authUser.id;
  try {
    const row = await ensureProgressRow(authUser);
    hydrateUser(authUser, row);
    afterLogin();
  } catch (error) {
    showAuth();
    const err = $('#login-error');
    if (err) err.textContent = '无法读取学习档案：' + authErrorMessage(error);
    setCloudStatus('登录成功，但无法读取 user_progress。请确认已执行 supabase-schema.sql，且表已开启 RLS 策略。', true);
  } finally {
    enteringUserId = null;
  }
}

function afterLogin() {
  curriculum = buildCurriculum(user.profile.scenario || 'travel');
  // 兼容早期数据：补上单词的 key 字段
  if (user.words) {
    Object.keys(user.words).forEach(k => {
      const rec = user.words[k];
      if (rec && !rec.key) rec.key = k;
      if (rec && rec.unit == null && rec.lesson) rec.unit = Math.ceil(rec.lesson / 5) - 1;
    });
  }
  cards = { list: [], index: 0, flipped: false, unit: 'all', unmastered: false };
  const um = $('#cards-unmastered');
  if (um) um.checked = false;
  if (!user.profile.onboarded) {
    showOnboarding();
    return;
  }
  showApp();
}

function showApp() {
  showScreen('app');
  renderShell();
  showView('learn');
}

function resetSignedInState() {
  user = null;
  activeSession = null;
  const sessionOverlay = $('#overlay-session');
  const resultOverlay = $('#overlay-result');
  if (sessionOverlay) sessionOverlay.hidden = true;
  if (resultOverlay) resultOverlay.hidden = true;
  document.body.style.overflow = '';
  showAuth();
}

async function logout(clearLoginName = false) {
  if (activeSession && user) user.activeSession = activeSession;
  if (user) await saveCloudNow();
  user = null;
  activeSession = null;
  try {
    if (sb) await sb.auth.signOut();
  } catch (e) {
    // Even if the network call fails, clear the local UI and token.
    if (sb) await sb.auth.signOut({ scope: 'local' }).catch(() => {});
  }
  resetSignedInState();
  if (clearLoginName) {
    const email = $('#login-username');
    const pw = $('#login-password');
    if (email) email.value = '';
    if (pw) pw.value = '';
  }
}

function setAuthTab(tab) {
  $$('.auth-tab').forEach(b => b.classList.toggle('active', b.dataset.authTab === tab));
  const login = $('#form-login');
  const reg = $('#form-register');
  if (login) login.hidden = tab !== 'login';
  if (reg) reg.hidden = tab !== 'register';
  const le = $('#login-error');
  const re = $('#reg-error');
  if (le) le.textContent = '';
  if (re) re.textContent = '';
}

function showAuth() {
  showScreen('auth');
  const pw = $('#login-password');
  if (pw) pw.value = '';
  setAuthTab('login');

  const box = $('#connect-box');
  const isFile = location.protocol === 'file:';
  if (box) {
    box.hidden = SUPABASE_READY;
    if (!box.hidden) {
      const cfg = readSupaConfig();
      const urlInput = $('#connect-url');
      const keyInput = $('#connect-key');
      if (urlInput && !urlInput.value) urlInput.value = cfg.url || SUPABASE_URL_DEFAULT || '';
      if (keyInput && !keyInput.value) keyInput.value = cfg.key || SUPABASE_ANON_KEY_DEFAULT || '';
    }
  }

  if (!SUPABASE_READY) {
    setCloudStatus(isFile
      ? '还没连接 Supabase：先粘贴钥匙，再用 http://localhost 打开网页（file:// 会被拦截）。'
      : '尚未连接 Supabase：在下面粘贴 Project URL 与 publishable / anon key。', true);
  } else if (isFile) {
    setCloudStatus('钥匙已填好，但请用 http://localhost 打开网页；file:// 会拦截 Supabase 登录。', true);
  } else {
    setCloudStatus('已连接 Supabase：账号与学习进度保存在云端。');
  }
}

/* ==========================================================================
 * 10. 登录 / 注册 / 云端档案
 * ==========================================================================*/
function bindAuth() {
  $$('.auth-tab').forEach(btn => {
    btn.addEventListener('click', () => setAuthTab(btn.dataset.authTab));
  });

  const connectBtn = $('#connect-btn');
  if (connectBtn) {
    connectBtn.addEventListener('click', async () => {
      const url = ($('#connect-url') ? $('#connect-url').value : '').trim();
      const key = ($('#connect-key') ? $('#connect-key').value : '').trim();
      const cErr = $('#connect-error');
      if (!looksLikeSupabase(url, key)) {
        cErr.textContent = 'URL 应为 https://你的项目编号.supabase.co；key 用 publishable / anon，不要用 secret。';
        return;
      }
      connectBtn.disabled = true;
      cErr.textContent = '正在连接…';
      try {
        await probeSupabase(url, key);
        saveSupaConfig(url, key);
        applySupaConfig({ url, key });
        cErr.textContent = '';
        toast('已连接 Supabase，可以注册或登录了');
        await startFromConfig();
      } catch (ex) {
        cErr.textContent = ex.message || '连接失败';
      } finally {
        connectBtn.disabled = false;
      }
    });
  }

  const loginForm = $('#form-login');
  loginForm.addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('#login-username').value.trim();
    const pass = $('#login-password').value;
    const err = $('#login-error');
    const keep = $('#login-keep').checked;
    if (!sb) { err.textContent = '尚未连接 Supabase：在登录卡下方的「连接 Supabase」里粘贴 URL 与 anon key'; return; }
    if (!email || !pass) { err.textContent = '请输入邮箱和密码'; return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = '请输入有效的邮箱地址'; return; }

    localStorage.setItem(KEEP_LOGIN_KEY, keep ? '1' : '0');
    const submit = loginForm.querySelector('button[type="submit"]');
    submit.disabled = true;
    err.textContent = '';
    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) { err.textContent = authErrorMessage(error); return; }
      if (!data.session || !data.user) { err.textContent = '登录没有返回会话，请确认邮箱已完成验证'; return; }
      await enterWithSession(data.user);
    } catch (ex) {
      err.textContent = '网络错误：' + authErrorMessage(ex);
    } finally {
      submit.disabled = false;
    }
  });

  const regForm = $('#form-register');
  regForm.addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('#reg-email').value.trim();
    const name = $('#reg-username').value.trim();
    const pass = $('#reg-password').value;
    const confirm = $('#reg-confirm').value;
    const err = $('#reg-error');
    const keep = $('#reg-keep').checked;
    if (!sb) { err.textContent = '尚未连接 Supabase：在登录卡下方的「连接 Supabase」里粘贴 URL 与 anon key'; return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = '请输入有效的邮箱地址'; return; }
    if (name.length < 2 || name.length > 16) { err.textContent = '昵称需要 2–16 个字符'; return; }
    if (/\s/.test(name)) { err.textContent = '昵称不能包含空格'; return; }
    if (pass.length < 8) { err.textContent = '密码至少 8 位'; return; }
    if (pass !== confirm) { err.textContent = '两次输入的密码不一致'; return; }

    localStorage.setItem(KEEP_LOGIN_KEY, keep ? '1' : '0');
    const submit = regForm.querySelector('button[type="submit"]');
    submit.disabled = true;
    err.textContent = '正在检查昵称…';
    try {
      // 昵称唯一：数据库里已有同名昵称就不允许再注册（查询失败时由数据库唯一索引兜底）。
      const taken = await sb.rpc('display_name_available', { candidate: name });
      if (!taken.error && taken.data === false) {
        err.textContent = '这个昵称已经被使用了，换一个吧';
        return;
      }
      err.textContent = '';
      const { data, error } = await sb.auth.signUp({
        email,
        password: pass,
        options: { data: { username: name } }
      });
      if (error) { err.textContent = authErrorMessage(error); return; }
      if (!data.session || !data.user) {
        err.textContent = '注册已提交。请打开邮箱完成验证，然后回到这里登录。';
        setAuthTab('login');
        $('#login-username').value = email;
        return;
      }
      await enterWithSession(data.user);
    } catch (ex) {
      err.textContent = '网络错误：' + authErrorMessage(ex);
    } finally {
      submit.disabled = false;
    }
  });
}

/* ==========================================================================
 * 11. 新手引导
 * ==========================================================================*/
function showOnboarding() {
  showScreen('onboarding');
  ob = {
    step: 1,
    scenario: user.profile.scenario || null,
    level: user.profile.level || null
  };
  renderScenarioOptions();
  renderLevelOptions();
  goObStep(1);
}

function renderScenarioOptions() {
  const grid = $('#scenario-grid');
  grid.innerHTML = Object.values(SCENARIOS).map(sc => `
    <button type="button" class="scenario-card ${ob.scenario === sc.id ? 'selected' : ''}" data-scenario="${sc.id}">
      <span class="scenario-emoji">${sc.emoji}</span>
      <span class="scenario-name">${esc(sc.name)}</span>
      <span class="scenario-desc">${esc(sc.desc)}</span>
      <span class="scenario-tags">${esc(sc.tagline)}</span>
    </button>`).join('');
}

function renderLevelOptions() {
  const list = $('#level-list');
  list.innerHTML = Object.entries(LEVELS).map(([key, lv], i) => `
    <button type="button" class="level-card ${ob.level === key ? 'selected' : ''}" data-level="${key}">
      <span class="level-dot">${['あ', 'あい', 'あいう'][i] || 'あ'}</span>
      <span class="level-text"><strong>${esc(lv.name)}</strong><span>${esc(lv.desc)}</span></span>
    </button>`).join('');
}

function goObStep(step) {
  ob.step = step;
  [1, 2, 3].forEach(i => {
    const el = $('#ob-step-' + i);
    if (el) el.hidden = i !== step;
  });
  const fill = $('#ob-progress-fill');
  if (fill) fill.style.width = (step / 3 * 100) + '%';
  if (step === 3) renderPlan();
  window.scrollTo(0, 0);
}

function renderPlan() {
  const scenarioId = ob.scenario || 'travel';
  const scenario = SCENARIOS[scenarioId];
  const level = LEVELS[ob.level || 'zero'];
  const preview = buildCurriculum(scenarioId);
  $('#plan-sub').textContent = `场景：${scenario.name} · 难度：${level.name} · 30 节课 / 6 次单元小测 / 1 次大测试 / 总复习 · 标黄的课含「${scenario.name}」场景词`;
  $('#plan-summary').innerHTML = preview.map((u, i) => `
    <div class="plan-unit">
      <div class="plan-unit-head"><span class="plan-unit-num">UNIT ${i + 1}</span><h3>${esc(u.title)}</h3></div>
      <div class="plan-lessons">
        ${u.lessons.map(l => {
          const scene = l.words.some(w => w.scenario) || l.sentences.some(s => s.scenario);
          return `<div class="plan-lesson ${scene ? 'scene' : ''}"><b>第 ${l.id} 课</b>${esc(l.title)}</div>`;
        }).join('')}
      </div>
    </div>`).join('') +
    `<p class="plan-meta">金色课程包含「${esc(scenario.name)}」场景词汇和例句；每 5 节课后有一次单元小测，错题会生成单独的复习小课。</p>`;
}

function bindOnboarding() {
  $('#scenario-grid').addEventListener('click', e => {
    const btn = e.target.closest('[data-scenario]');
    if (!btn) return;
    ob.scenario = btn.dataset.scenario;
    renderScenarioOptions();
    goObStep(2);
  });
  $('#level-list').addEventListener('click', e => {
    const btn = e.target.closest('[data-level]');
    if (!btn) return;
    ob.level = btn.dataset.level;
    renderLevelOptions();
    goObStep(3);
  });
  $$('[data-ob-back]').forEach(btn => {
    btn.addEventListener('click', () => goObStep(Number(btn.dataset.obBack)));
  });
  $('#btn-start-plan').addEventListener('click', () => {
    if (!ob.scenario) ob.scenario = 'travel';
    if (!ob.level) ob.level = 'zero';
    const scenario = SCENARIOS[ob.scenario];
    const level = LEVELS[ob.level];
    user.profile.scenario = ob.scenario;
    user.profile.level = ob.level;
    user.profile.scenarioName = scenario.name;
    user.profile.levelName = level.name;
    user.profile.onboarded = true;
    curriculum = buildCurriculum(ob.scenario);
    saveDB();
    showApp();
    toast('学习计划已生成，开始第 1 课吧');
  });
  $('#ob-exit').addEventListener('click', () => logout());
}

/* ==========================================================================
 * 12. 应用外壳 / 学习路径
 * ==========================================================================*/
function renderShell() {
  const streak = calcStreak();
  const initial = (user.username || '?').slice(0, 1).toUpperCase();
  $('#side-streak').innerHTML = `
    <span class="streak-flame">🔥</span>
    <div><strong>${streak} 天</strong><span>连续学习</span></div>
    <div class="streak-xp">${user.stats.xp} XP · ${lessonDoneCount()}/30 课</div>`;
  $('#side-user').innerHTML = `
    <div class="avatar">${esc(initial)}</div>
    <div><strong>${esc(user.username)}</strong><span>${esc(user.profile.scenarioName || '')} · ${esc(user.profile.levelName || '')}</span></div>`;
  $('#mobile-xp').textContent = `🔥 ${streak} · ${user.stats.xp} XP`;

  renderCardsUnitOptions();
}

function lessonUnlocked(id) {
  if (id === 1) return true;
  const prev = id - 1;
  if (!user.lessons[prev] || !user.lessons[prev].done) return false;
  if (prev % 5 === 0) {
    const unitIndex = prev / 5 - 1;
    return !!(user.unitTests[unitIndex] && user.unitTests[unitIndex].cleared);
  }
  return true;
}

function currentLessonId() {
  for (const l of allLessons()) {
    if (!(user.lessons[l.id] && user.lessons[l.id].done) && lessonUnlocked(l.id)) return l.id;
  }
  return null;
}

function unitTestState(ui) {
  const u = curriculum[ui];
  if (user.unitTests[ui] && user.unitTests[ui].cleared) return 'done';
  const allDone = u.lessons.every(l => user.lessons[l.id] && user.lessons[l.id].done);
  if (user.unitTests[ui] && user.unitTests[ui].taken) return 'review';
  return allDone ? 'current' : 'locked';
}

const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  trophy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3"/><path d="M12 14v4M8 21h8"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 6"/><path d="M20 4v5h-5"/></svg>',
  flag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 5h11l-1.5 3.5L16 12H5"/></svg>'
};

function nodeInner(l, state) {
  if (state === 'done') return ICONS.check;
  if (state === 'locked') return ICONS.lock;
  return `<span>${l.id}</span>`;
}

function renderLearn() {
  const done = lessonDoneCount();
  const words = learnedWords().length;
  $('#learn-title').textContent = `你好，${user.username}`;
  $('#learn-sub').textContent = `${user.profile.scenarioName || '旅行'} · ${user.profile.levelName || '零基础'} · 已完成 ${done}/30 课`;
  $('#learn-chips').innerHTML = `
    <span class="chip">🔥 <b>${calcStreak()}</b> 天</span>
    <span class="chip green"><b>${user.stats.xp}</b> XP</span>
    <span class="chip"><b>${words}</b> 个单词</span>`;

  const resume = user.activeSession;
  if (resume) {
    $('#resume-banner').innerHTML = `
      <div class="resume-banner">
        <div class="rb-text">
          <strong>继续：${esc(resume.title || '上次的学习')}</strong>
          <span>停在第 ${Math.min(resume.index + 1, resume.items.length)} / ${resume.items.length} 步</span>
        </div>
        <button class="btn small" data-action="resume">继续</button>
      </div>`;
  } else {
    $('#resume-banner').innerHTML = '';
  }

  const curId = currentLessonId();
  let html = '';
  curriculum.forEach((u, ui) => {
    const lessonsDone = u.lessons.filter(l => user.lessons[l.id] && user.lessons[l.id].done).length;
    html += `<section class="unit-card" style="--unit:${u.color}">
      <header class="unit-head">
        <span class="unit-badge">UNIT ${ui + 1}</span>
        <h2>${esc(u.title)}</h2>
        <p>${esc(u.subtitle)}</p>
        <div class="unit-meta"><div class="unit-bar"><span style="width:${lessonsDone / 5 * 100}%"></span></div><span>${lessonsDone}/5</span></div>
      </header>
      <div class="path">`;

    const offsets = [-78, 0, 78, 0];
    u.lessons.forEach((l, li) => {
      const isDone = !!(user.lessons[l.id] && user.lessons[l.id].done);
      const state = isDone ? 'done' : (!lessonUnlocked(l.id) ? 'locked' : (l.id === curId ? 'current' : 'open'));
      html += `<div class="node-row">
        <button class="node ${state}" data-lesson="${l.id}" style="--off:${offsets[li % 4]}px" ${state === 'locked' ? 'aria-disabled="true"' : ''}>
          <span class="node-circle">${nodeInner(l, state)}</span>
          <span class="node-label">${esc(l.title)}</span>
        </button>
      </div>`;
    });

    const ts = unitTestState(ui);
    const ut = user.unitTests[ui];
    html += `<div class="node-row">
      <button class="node test ${ts}" data-unittest="${ui}" style="--off:0px" ${ts === 'locked' ? 'aria-disabled="true"' : ''}>
        <span class="node-circle">${ts === 'done' ? ICONS.check : ICONS.trophy}</span>
        <span class="node-label">${ts === 'review' ? '复习小课' : '单元小测' + (ut && ut.taken ? ` ${ut.score}/${ut.total}` : '')}</span>
      </button>
    </div></div></section>`;
  });

  const allCleared = curriculum.every((u, i) => user.unitTests[i] && user.unitTests[i].cleared);
  const finalDone = !!(user.finalTest && user.finalTest.done);
  const finalState = finalDone ? 'done' : (allCleared ? 'current' : 'locked');
  const reviewState = finalDone ? 'current' : 'locked';

  html += `<section class="unit-card final-card" style="--unit:#f0b429">
    <header class="unit-head">
      <span class="unit-badge">FINISH</span>
      <h2>大测试与总复习</h2>
      <p>30 节课之后，用一次测试检验，再针对错题复习。</p>
    </header>
    <div class="path">
      <div class="node-row">
        <button class="node final ${finalState}" data-finaltest style="--off:-70px" ${finalState === 'locked' ? 'aria-disabled="true"' : ''}>
          <span class="node-circle">${finalDone ? ICONS.check : ICONS.flag}</span>
          <span class="node-label">${finalDone ? '再测一次' : '大测试'}</span>
        </button>
      </div>
      <div class="node-row">
        <button class="node final ${reviewState}" data-review style="--off:70px" ${reviewState === 'locked' ? 'aria-disabled="true"' : ''}>
          <span class="node-circle">${finalDone ? ICONS.refresh : ICONS.lock}</span>
          <span class="node-label">总复习</span>
        </button>
      </div>
    </div>
  </section>`;

  $('#path').innerHTML = html;
  renderShell();
}

/* ==========================================================================
 * 13. 导航
 * ==========================================================================*/
function showView(view) {
  currentView = view;
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $$('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'learn') renderLearn();
  if (view === 'cards') { renderCardsUnitOptions(); renderCards(); }
  if (view === 'review') renderReview();
  if (view === 'profile') renderProfile();
  window.scrollTo(0, 0);
}

function bindApp() {
  document.addEventListener('click', e => {
    const nav = e.target.closest('[data-view]');
    if (nav) showView(nav.dataset.view);
    const sp = e.target.closest('[data-speak]');
    if (sp) { e.preventDefault(); speak(sp.dataset.speak); }
  });

  $('#side-user').addEventListener('click', () => showView('profile'));

  $('#path').addEventListener('click', e => {
    const lessonBtn = e.target.closest('[data-lesson]');
    if (lessonBtn) {
      const id = Number(lessonBtn.dataset.lesson);
      if (!lessonUnlocked(id)) { toast('先完成前一节课，解锁这一课'); return; }
      startLesson(id);
      return;
    }
    const testBtn = e.target.closest('[data-unittest]');
    if (testBtn) {
      const ui = Number(testBtn.dataset.unittest);
      const u = curriculum[ui];
      if (!u.lessons.every(l => user.lessons[l.id] && user.lessons[l.id].done)) {
        toast('先完成本单元的 5 节课');
        return;
      }
      const rec = user.unitTests[ui];
      if (rec && rec.cleared) { toast('这个单元已经通过啦'); return; }
      if (rec && rec.taken) { startRemedial(ui); return; }
      startUnitTest(ui);
      return;
    }
    if (e.target.closest('[data-finaltest]')) {
      const allCleared = curriculum.every((u, i) => user.unitTests[i] && user.unitTests[i].cleared);
      if (!allCleared) { toast('先通过全部 6 个单元小测'); return; }
      startFinalTest();
      return;
    }
    if (e.target.closest('[data-review]')) {
      if (!(user.finalTest && user.finalTest.done)) { toast('完成大测试后开放总复习'); return; }
      showView('review');
    }
  });
}

/* ==========================================================================
 * 14. 上课引擎
 * ==========================================================================*/
function beginSession(session) {
  activeSession = session;
  user.activeSession = session;
  saveDB();
  $('#overlay-session').hidden = false;
  $('#overlay-result').hidden = true;
  document.body.style.overflow = 'hidden';
  renderSession();
}

function saveSession() {
  if (activeSession) {
    user.activeSession = activeSession;
    saveDB();
  }
}

function startLesson(id) {
  const lesson = getLesson(id);
  if (!lesson) return;
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildLessonItems(lesson, cfg);
  beginSession({
    mode: 'lesson',
    lessonId: id,
    title: `第 ${id} 课 · ${lesson.title}`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startQuizRetry(id) {
  const lesson = getLesson(id);
  if (!lesson) return;
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildQuiz(lesson, cfg, cfg.quiz);
  beginSession({
    mode: 'quizRetry',
    lessonId: id,
    title: `第 ${id} 课 · 随堂测试`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startUnitTest(ui) {
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildUnitTest(ui, cfg);
  beginSession({
    mode: 'unitTest',
    unitIndex: ui,
    title: `第 ${ui + 1} 单元小测`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startRemedial(ui) {
  const items = buildRemedialItems(ui);
  beginSession({
    mode: 'remedial',
    unitIndex: ui,
    title: `第 ${ui + 1} 单元 · 复习小课`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startFinalTest() {
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildMixedTest(30, 15, cfg, null, 'final');
  beginSession({
    mode: 'finalTest',
    title: '大测试 · 30 节课综合',
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startReview() {
  if (!(user.finalTest && user.finalTest.done)) { toast('先完成大测试'); return; }
  const items = buildReviewItems();
  if (items.length < 3) { toast('还没有足够的单词，先去上几节课'); return; }
  beginSession({
    mode: 'review',
    title: '总复习 · 薄弱单词',
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function phaseTag(phase) {
  const map = {
    quiz: '随堂测试', test: '单元小测', final: '大测试',
    review: '总复习', remedial: '复习小课'
  };
  return map[phase] ? `<span class="phase-tag">${map[phase]}</span>` : '';
}

function renderSession() {
  const s = activeSession;
  if (!s) return;
  const item = s.items[s.index];
  if (!item) { finishSession(); return; }
  if (!s.current) s.current = { selected: null, built: [], checked: false };
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;

  $('#session-meta').textContent = s.title || '';
  $('#session-progress').style.width = Math.round((s.index / Math.max(1, s.items.length)) * 100) + '%';
  $('#feedback').hidden = true;
  $('#foot-row').hidden = false;
  const checkBtn = $('#btn-check');
  const isTeach = item.type === 'teach' || item.type === 'teach-sentence';
  checkBtn.textContent = isTeach ? '继续' : '检查';
  checkBtn.disabled = !(isTeach || hasAnswer(item, s.current));

  const body = $('#session-body');
  body.innerHTML = '';

  if (item.type === 'teach') {
    const w = item.word;
    body.innerHTML = `
      <div class="teach">
        <span class="teach-tag">${w.scenario ? '场景词' : '新单词'}</span>
        <div class="teach-jp">${esc(w.jp)}</div>
        <div class="teach-kana">${esc(w.kana)}${cfg.romaji && w.romaji ? ' · ' + esc(w.romaji) : ''}</div>
        <div class="teach-zh">${esc(w.zh)}</div>
        <button type="button" class="speak-btn" data-speak="${esc(w.jp)}">🔊 听发音</button>
        <p class="teach-note">记住它，等会儿会考到。</p>
      </div>`;
    return;
  }

  if (item.type === 'teach-sentence') {
    const sn = item.sentence;
    body.innerHTML = `
      <div class="teach">
        <span class="teach-tag">句型复习</span>
        <div class="sentence-jp" style="font-size:clamp(20px,4vw,26px)">${esc(sn.jp)}</div>
        <div class="sentence-zh">${esc(sn.zh)}</div>
        <button type="button" class="speak-btn" style="margin-top:14px" data-speak="${esc(sn.jp)}">🔊 听发音</button>
      </div>`;
    return;
  }

  if (item.type === 'order') {
    const cur = s.current;
    const builtHtml = cur.built.length
      ? cur.built.map((bankIdx, pos) => `<button type="button" class="token placed" data-token-built="${pos}">${esc(item.bank[bankIdx])}</button>`).join('')
      : '<span class="placeholder">点选下方词语，按顺序组成句子</span>';
    body.innerHTML = `
      ${phaseTag(item.phase)}
      <p class="prompt">${esc(item.prompt)}<small>${esc(item.sentence.zh)}</small></p>
      <div class="order-answer" id="order-answer">${builtHtml}</div>
      <div class="order-bank" id="order-bank">
        ${item.bank.map((t, i) => `<button type="button" class="token ${cur.built.includes(i) ? 'used' : ''}" data-token-bank="${i}">${esc(t)}</button>`).join('')}
      </div>`;
    return;
  }

  if (item.type === 'fill') {
    const sn = item.sentence;
    const sentenceHtml = sn.tokens.map((t, i) => i === item.blankIndex ? '<span class="blank">＿＿</span>' : esc(t)).join('');
    body.innerHTML = `
      ${phaseTag(item.phase)}
      <p class="prompt">${esc(item.prompt)}</p>
      <div class="sentence-card">
        <div class="sentence-jp">${sentenceHtml}</div>
        <div class="sentence-zh">${esc(sn.zh)}</div>
      </div>
      <div class="options">
        ${item.options.map((o, i) => `
          <button type="button" class="option ${s.current.selected === i ? 'selected' : ''}" data-opt="${i}">
            <span class="option-key">${i + 1}</span>
            <span class="option-main">${esc(o.main)}</span>
          </button>`).join('')}
      </div>`;
    return;
  }

  let headHtml = '';
  if (item.type === 'mc-jp') {
    headHtml = `<div class="word-show">${esc(item.word.jp)}${cfg.romaji && item.word.romaji ? `<small>${esc(item.word.romaji)}</small>` : ''}</div>`;
  } else if (item.type === 'mc-zh') {
    headHtml = `<div class="word-show zh">${esc(item.word.zh)}<small>选择对应的日语说法</small></div>`;
  } else if (item.type === 'kana') {
    headHtml = `<div class="word-show">${esc(item.word.jp)}<small>选出正确的读音</small></div>`;
  } else if (item.type === 'listen') {
    headHtml = `<button type="button" class="listen-btn" data-speak="${esc(item.word.jp)}"><span class="bubble">🔊</span><span>点击播放 · 可再听一次</span></button>`;
  }

  body.innerHTML = `
    ${phaseTag(item.phase)}
    <p class="prompt">${esc(item.prompt)}</p>
    ${headHtml}
    <div class="options">
      ${item.options.map((o, i) => `
        <button type="button" class="option ${s.current.selected === i ? 'selected' : ''}" data-opt="${i}">
          <span class="option-key">${i + 1}</span>
          <span class="option-main ${item.type === 'mc-zh' ? 'jp' : ''}">${esc(o.main)}</span>
          ${o.sub ? `<span class="option-sub">${esc(o.sub)}</span>` : ''}
        </button>`).join('')}
    </div>`;
}

function hasAnswer(item, cur) {
  if (!cur) return false;
  if (item.type === 'order') return cur.built.length === item.bank.length;
  return cur.selected !== null && cur.selected !== undefined;
}

function evaluate(item, cur) {
  if (item.type === 'order') {
    const builtText = cur.built.map(i => item.bank[i]).join('');
    return builtText === item.answerTokens.join('');
  }
  return cur.selected === item.answer;
}

function answerText(item) {
  if (item.type === 'order') return item.answerTokens.join('');
  const o = item.options[item.answer];
  if (!o) return '';
  return o.main + (o.sub ? `（${o.sub}）` : '');
}

function addWrong(s, item) {
  if (item.type === 'fill' || item.type === 'order') {
    if (item.sentence) {
      s.wrong.push({
        type: 'sentence', key: 's:' + item.sentence.jp,
        jp: item.sentence.jp, kana: item.sentence.kana, zh: item.sentence.zh,
        tokens: item.sentence.tokens, lesson: item.sentence.lesson
      });
    }
  } else if (item.word) {
    s.wrong.push({
      type: 'word', key: item.word.key, jp: item.word.jp, kana: item.word.kana,
      romaji: item.word.romaji, zh: item.word.zh, lesson: item.word.lesson
    });
  }
  s.wrong = uniqBy(s.wrong, w => w.key);
}

function checkAnswer() {
  const s = activeSession;
  if (!s) return;
  const item = s.items[s.index];
  if (!item) return;
  if (item.type === 'teach' || item.type === 'teach-sentence') { nextItem(); return; }
  const cur = s.current || { selected: null, built: [], checked: false };
  if (cur.checked || !hasAnswer(item, cur)) return;

  const ok = evaluate(item, cur);
  cur.checked = true;
  cur.ok = ok;

  if (ok) s.correct++;
  if (item.phase === 'quiz') {
    s.quizTotal = (s.quizTotal || 0) + 1;
    if (ok) s.quizCorrect = (s.quizCorrect || 0) + 1;
  }
  if (item.word) bumpWord(item.word, ok);
  if (user.stats) {
    user.stats.answers = (user.stats.answers || 0) + 1;
    if (ok) user.stats.correct = (user.stats.correct || 0) + 1;
  }
  if (!ok) addWrong(s, item);

  // 选项状态
  if (item.type === 'order') {
    $$('#session-body .token').forEach(b => { b.disabled = true; });
  } else {
    $$('#session-body .option').forEach((btn, i) => {
      btn.disabled = true;
      if (i === item.answer) btn.classList.add('correct');
      else if (i === cur.selected) btn.classList.add('wrong');
      else btn.classList.add('dim');
    });
  }

  const fb = $('#feedback');
  fb.hidden = false;
  fb.classList.toggle('bad', !ok);
  $('#fb-title').textContent = ok ? pick(['答对了！', '漂亮！', '就是它！']) : '再记一下';
  let detail = '';
  if (!ok) {
    detail = '正确答案：' + answerText(item);
    if (item.word) detail += ` · ${item.word.kana} ${item.word.zh}`;
    else if (item.sentence) detail += ` · ${item.sentence.zh}`;
  } else if (item.word) {
    detail = item.word.kana === item.word.jp
      ? item.word.zh
      : `${item.word.kana} · ${item.word.zh}`;
  } else if (item.sentence) {
    detail = item.sentence.zh;
  }
  $('#fb-detail').textContent = detail;
  $('#foot-row').hidden = true;
  $('#btn-continue').textContent = (s.index === s.items.length - 1) ? '完成' : '继续';
  $('#session-progress').style.width = Math.round(((s.index + 1) / Math.max(1, s.items.length)) * 100) + '%';
  saveSession();
}

function nextItem() {
  const s = activeSession;
  if (!s) return;
  s.index++;
  s.current = null;
  if (s.index >= s.items.length) {
    finishSession();
    return;
  }
  saveSession();
  renderSession();
  window.scrollTo(0, 0);
}

function pauseSession() {
  if (!activeSession) return;
  user.activeSession = activeSession;
  saveDB();
  activeSession = null;
  $('#overlay-session').hidden = true;
  document.body.style.overflow = '';
  renderLearn();
  toast('已保存进度，随时可以继续');
}

function resumeSession() {
  if (!user.activeSession) return;
  const s = user.activeSession;
  s.current = null;
  activeSession = s;
  $('#overlay-session').hidden = false;
  document.body.style.overflow = 'hidden';
  renderSession();
}

function finishSession() {
  const s = activeSession;
  if (!s) return;
  user.activeSession = null;
  activeSession = null;
  $('#overlay-session').hidden = true;
  document.body.style.overflow = '';

  user.stats.sessions = (user.stats.sessions || 0) + 1;
  touchDay();
  saveDB();

  if (s.mode === 'lesson' || s.mode === 'quizRetry') finishLesson(s);
  else if (s.mode === 'unitTest') finishUnitTest(s);
  else if (s.mode === 'remedial') finishRemedial(s);
  else if (s.mode === 'finalTest') finishFinalTest(s);
  else if (s.mode === 'review') finishReview(s);
}

/* ---------- 结果页 ---------- */
function showResult(opts) {
  $('#overlay-result').hidden = false;
  document.body.style.overflow = 'hidden';
  $('#result-icon').textContent = opts.icon || '🎉';
  $('#result-title').textContent = opts.title || '';
  $('#result-sub').textContent = opts.sub || '';
  $('#result-stats').innerHTML = (opts.stats || []).map(x => `<span>${esc(x)}</span>`).join('');
  $('#result-extra').innerHTML = opts.extraHtml || '';
  const primary = $('#result-primary');
  const secondary = $('#result-secondary');
  primary.textContent = opts.primary ? opts.primary.label : '继续';
  primary.onclick = () => {
    closeResult();
    if (opts.primary && opts.primary.action) opts.primary.action();
  };
  if (opts.secondary) {
    secondary.hidden = false;
    secondary.textContent = opts.secondary.label;
    secondary.onclick = () => {
      closeResult();
      if (opts.secondary.action) opts.secondary.action();
    };
  } else {
    secondary.hidden = true;
    secondary.onclick = null;
  }
  if (opts.confetti) confetti();
}

function closeResult() {
  $('#overlay-result').hidden = true;
  document.body.style.overflow = '';
}

function confetti() {
  const layer = $('#confetti');
  const colors = ['#3fae86', '#e4573d', '#f0b429', '#4a6fa5', '#2f6f5e'];
  for (let i = 0; i < 28; i++) {
    const p = document.createElement('span');
    p.className = 'confetti-piece';
    p.style.left = Math.random() * 100 + '%';
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = (Math.random() * 0.45) + 's';
    p.style.transform = `rotate(${Math.random() * 360}deg)`;
    layer.appendChild(p);
    setTimeout(() => p.remove(), 2800);
  }
}

function finishLesson(s) {
  const lesson = getLesson(s.lessonId);
  if (!lesson) { renderLearn(); return; }
  const total = s.quizTotal || 0;
  const ok = s.quizCorrect || 0;
  const need = Math.ceil(total * 0.75);

  if (ok < need) {
    showResult({
      icon: '😅',
      title: '随堂测试差一点',
      sub: `答对 ${ok}/${total}，达到 ${need} 题就能通过。再试一次吧。`,
      stats: ['不记录进度', '题目会换一批'],
      primary: { label: '重做随堂测试', action: () => startQuizRetry(lesson.id) },
      secondary: { label: '先回学习路径', action: () => renderLearn() }
    });
    return;
  }

  const first = !(user.lessons[lesson.id] && user.lessons[lesson.id].done);
  lesson.words.forEach(w => {
    const rec = ensureWord(w);
    if (!rec.learned) { rec.learned = true; rec.learnedAt = Date.now(); }
  });
  user.lessons[lesson.id] = {
    done: true,
    doneAt: Date.now(),
    best: Math.max((user.lessons[lesson.id] && user.lessons[lesson.id].best) || 0, ok)
  };
  const xp = first ? 20 : 5;
  addXp(xp);
  saveDB();
  renderShell();

  const answered = s.items.filter(i => i.type !== 'teach' && i.type !== 'teach-sentence').length;
  const acc = answered ? Math.round(s.correct / answered * 100) : 100;
  showResult({
    icon: first ? '🎉' : '🌿',
    title: first ? '课程完成！' : '复习完成！',
    sub: `第 ${lesson.id} 课 · ${lesson.title}`,
    stats: [`随堂测试 ${ok}/${total}`, `正确率 ${acc}%`, `+${xp} XP`],
    primary: { label: '继续学习', action: () => { renderLearn(); } },
    secondary: { label: '看看单词卡', action: () => showView('cards') },
    confetti: first
  });
}

function finishUnitTest(s) {
  const ui = s.unitIndex;
  const total = s.items.length;
  const score = s.correct;
  const wrong = uniqBy(s.wrong || [], w => w.key);
  const prev = user.unitTests[ui] || {};
  const cleared = wrong.length === 0;

  user.unitTests[ui] = {
    taken: true,
    score, total,
    cleared: cleared || prev.cleared === true,
    retryItems: wrong,
    at: Date.now(),
    remedialDone: cleared ? true : (prev.remedialDone || false)
  };
  saveDB();
  renderShell();

  if (cleared) {
    addXp(40);
    saveDB();
    showResult({
      icon: '🏅',
      title: `第 ${ui + 1} 单元通过！`,
      sub: '全部答对，下一单元已经解锁。',
      stats: [`${score}/${total} 正确`, '+40 XP', '单元 +1'],
      primary: { label: '继续下一单元', action: () => renderLearn() },
      secondary: { label: '看看单词卡', action: () => showView('cards') },
      confetti: true
    });
    return;
  }

  showResult({
    icon: '📝',
    title: '有几处需要补一补',
    sub: `答对 ${score}/${total}。先上完这节复习小课，才能继续下一单元。`,
    stats: [`${wrong.length} 处错题`, '复习小课约 1 分钟'],
    extraHtml: wrong.length
      ? `<div class="weak-list">${wrong.slice(0, 6).map(w => `<span>${esc(w.jp)}</span>`).join('')}</div>`
      : '',
    primary: { label: '开始复习小课', action: () => startRemedial(ui) },
    secondary: { label: '稍后再说', action: () => renderLearn() }
  });
}

function finishRemedial(s) {
  const ui = s.unitIndex;
  if (!user.unitTests[ui]) user.unitTests[ui] = { taken: true, cleared: false, retryItems: [] };
  user.unitTests[ui].cleared = true;
  user.unitTests[ui].remedialDone = true;
  addXp(15);
  saveDB();
  renderShell();
  showResult({
    icon: '🌱',
    title: '复习完成',
    sub: `第 ${ui + 1} 单元已通过，下一单元解锁了。`,
    stats: ['+15 XP', '薄弱点已补'],
    primary: { label: '继续学习', action: () => renderLearn() },
    secondary: { label: '看看单词卡', action: () => showView('cards') },
    confetti: true
  });
}

function finishFinalTest(s) {
  const total = s.items.length;
  const score = s.correct;
  const wrong = uniqBy(s.wrong || [], w => w.key);
  user.finalTest = { done: true, score, total, wrongKeys: wrong, at: Date.now() };
  wrong.forEach(x => {
    if (x.type === 'word' && user.words[x.key]) user.words[x.key].priority = true;
  });
  addXp(100);
  saveDB();
  renderShell();

  const pass = score / total >= 0.8;
  showResult({
    icon: pass ? '🏆' : '📚',
    title: pass ? '大测试通过！' : '大测试完成',
    sub: pass
      ? '30 节课的内容掌握得不错，接下来去总复习巩固一下。'
      : '先别急，总复习会重点安排这次的错题。',
    stats: [`${score}/${total} 正确`, '+100 XP', `错题 ${wrong.length} 处`],
    extraHtml: wrong.length
      ? `<div class="weak-list">${wrong.slice(0, 6).map(w => `<span>${esc(w.jp)}</span>`).join('')}</div>`
      : '',
    primary: { label: '进入总复习', action: () => showView('review') },
    secondary: { label: '回到学习路径', action: () => showView('learn') },
    confetti: pass
  });
}

function finishReview(s) {
  user.reviews.count = (user.reviews.count || 0) + 1;
  user.reviews.lastAt = Date.now();
  addXp(15);
  saveDB();
  renderShell();
  const acc = s.items.length ? Math.round(s.correct / s.items.length * 100) : 100;
  showResult({
    icon: '🌿',
    title: '复习完成',
    sub: '薄弱单词又过了一遍，记忆会更牢。',
    stats: [`正确率 ${acc}%`, '+15 XP', `${s.items.length} 题`],
    primary: { label: '再复习一轮', action: () => startReview() },
    secondary: { label: '回到复习页', action: () => showView('review') }
  });
}

/* ==========================================================================
 * 15. 单词卡
 * ==========================================================================*/
function renderCardsUnitOptions() {
  const sel = $('#cards-unit');
  if (!sel) return;
  if (sel.dataset.ready === '1') return;
  sel.innerHTML = `<option value="all">全部单元</option>` +
    curriculum.map((u, i) => `<option value="${i}">第 ${i + 1} 单元 · ${esc(u.title)}</option>`).join('');
  sel.dataset.ready = '1';
}

function getCardList() {
  let list = learnedWords();
  if (cards.unit !== 'all') {
    const ui = Number(cards.unit);
    list = list.filter(w => w.lesson > ui * 5 && w.lesson <= (ui + 1) * 5);
  }
  if (cards.unmastered) list = list.filter(w => !w.mastered);
  list.sort((a, b) => (a.lesson - b.lesson) || a.jp.localeCompare(b.jp, 'ja'));
  return list;
}

function renderCards() {
  cards.list = getCardList();
  if (cards.index >= cards.list.length) cards.index = 0;
  const total = cards.list.length;
  $('#cards-chips').innerHTML = `<span class="chip"><b>${learnedWords().length}</b> 个单词</span><span class="chip green"><b>${learnedWords().filter(w => w.mastered).length}</b> 已掌握</span>`;

  const fc = $('#flashcard');
  fc.classList.remove('flipped');
  cards.flipped = false;

  if (!total) {
    $('#card-tag').textContent = '单词卡';
    $('#card-jp').textContent = '还没有单词';
    $('#card-kana').textContent = '完成第 1 课';
    $('#card-romaji').textContent = '';
    $('#card-zh').textContent = '学过的单词会自动收进这里。';
    $('#card-note').textContent = '去学习路径开始第一课吧';
    $('#card-progress').textContent = '0 张';
    document.querySelector('#view-cards .face-hint').textContent = '完成课程后自动收集';
    ['#card-prev', '#card-next', '#card-speak', '#card-master', '#card-weak'].forEach(sel => { $(sel).disabled = true; });
    return;
  }
  document.querySelector('#view-cards .face-hint').textContent = '点击卡片 / 空格翻面';
  ['#card-prev', '#card-next', '#card-speak', '#card-master', '#card-weak'].forEach(sel => { $(sel).disabled = false; });

  const w = cards.list[cards.index];
  const unit = curriculum[w.lesson ? Math.ceil(w.lesson / 5) - 1 : 0];
  $('#card-tag').textContent = `第 ${w.lesson || '?'} 课${w.scenario ? ' · 场景词' : ''}`;
  $('#card-jp').textContent = w.jp;
  $('#card-kana').textContent = w.kana;
  $('#card-romaji').textContent = w.romaji || '';
  $('#card-zh').textContent = w.zh;
  $('#card-note').textContent = unit ? `${unit.title} · 点击卡片翻回正面` : '点击卡片翻回正面';
  const masteredCount = learnedWords().filter(x => x.mastered).length;
  $('#card-progress').textContent = `${cards.index + 1} / ${total} · 全部已掌握 ${masteredCount} 个`;
}

function flipCard() {
  if (!cards.list.length) return;
  cards.flipped = !cards.flipped;
  $('#flashcard').classList.toggle('flipped', cards.flipped);
}

function moveCard(delta) {
  if (!cards.list.length) return;
  cards.index = (cards.index + delta + cards.list.length) % cards.list.length;
  renderCards();
}

function speakCard() {
  if (!cards.list.length) return;
  speak(cards.list[cards.index].jp);
}

function masterCard() {
  if (!cards.list.length) return;
  const w = cards.list[cards.index];
  const rec = user.words[w.key];
  if (rec) { rec.mastered = true; rec.priority = false; }
  saveDB();
  toast(`「${w.jp}」已标记掌握`);
  if (cards.list.length > 1) {
    cards.index = (cards.index + 1) % cards.list.length;
  }
  renderCards();
}

function weakCard() {
  if (!cards.list.length) return;
  const w = cards.list[cards.index];
  const rec = user.words[w.key];
  if (rec) rec.priority = true;
  saveDB();
  toast(`「${w.jp}」已加入重点复习`);
}

function bindCards() {
  $('#flashcard').addEventListener('click', flipCard);
  $('#flashcard').addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flipCard(); }
  });
  $('#card-prev').addEventListener('click', () => moveCard(-1));
  $('#card-next').addEventListener('click', () => moveCard(1));
  $('#card-speak').addEventListener('click', speakCard);
  $('#card-master').addEventListener('click', masterCard);
  $('#card-weak').addEventListener('click', weakCard);
  $('#cards-unit').addEventListener('change', e => {
    cards.unit = e.target.value;
    cards.index = 0;
    renderCards();
  });
  $('#cards-unmastered').addEventListener('change', e => {
    cards.unmastered = e.target.checked;
    cards.index = 0;
    renderCards();
  });
}

/* ==========================================================================
 * 16. 复习页
 * ==========================================================================*/
function renderReview() {
  const finalTest = user.finalTest;
  $('#review-sub').textContent = finalTest && finalTest.done
    ? `上次复习：${user.reviews && user.reviews.lastAt ? new Date(user.reviews.lastAt).toLocaleDateString('zh-CN') : '还没开始'}`
    : '完成大测试后开放，会根据错题重点安排。';
  $('#review-chips').innerHTML = `<span class="chip"><b>${learnedWords().length}</b> 个单词</span><span class="chip green"><b>${learnedWords().filter(w => w.mastered).length}</b> 已掌握</span>`;

  const body = $('#review-body');
  if (!finalTest || !finalTest.done) {
    body.innerHTML = `
      <div class="panel locked-panel">
        <div class="lock-emoji">🔒</div>
        <h2>总复习还没有解锁</h2>
        <p class="muted">先完成 30 节课、通过 6 个单元小测，再参加大测试。大测试的错题会在这里重点出现。</p>
        <button class="btn soft" data-action="go-final">去学习路径</button>
      </div>`;
    return;
  }

  const wrong = finalTest.wrongKeys || [];
  const wrongWords = wrong.filter(x => x.type === 'word');
  const wrongSentences = wrong.filter(x => x.type === 'sentence');
  const weak = weakWords(8);
  const mastered = learnedWords().filter(w => w.mastered).length;
  const acc = finalTest.total ? Math.round(finalTest.score / finalTest.total * 100) : 0;

  let html = `
    <div class="panel review-cta">
      <div class="review-stats">
        <div><b>${finalTest.score}/${finalTest.total}</b><span>大测试得分（${acc}%）</span></div>
        <div><b>${wrong.length}</b><span>错题</span></div>
        <div><b>${mastered}</b><span>已掌握单词</span></div>
        <div><b>${(user.reviews && user.reviews.count) || 0}</b><span>复习次数</span></div>
      </div>
      <button class="btn primary" data-action="start-review">开始总复习（约 2 分钟）</button>
    </div>`;

  if (wrong.length) {
    html += `<div class="panel final-wrong">
      <div class="panel-head">
        <div><h2>大测试错题</h2><p class="muted">这些内容会在复习里优先出现。</p></div>
        <span class="chip gold"><b>${wrong.length}</b> 处</span>
      </div>
      <div class="word-grid">
        ${wrongWords.slice(0, 12).map(w => `<div class="word-pill weak"><b>${esc(w.jp)}</b><span>${esc(w.zh)}</span><strong>大测试错题</strong></div>`).join('')}
        ${wrongSentences.slice(0, 4).map(s => `<div class="word-pill weak"><b style="font-size:13px">${esc(s.jp)}</b><span>${esc(s.zh)}</span><strong>句型错题</strong></div>`).join('')}
      </div>
    </div>`;
  } else {
    html += `<div class="panel">
      <h2>大测试全对</h2>
      <p class="muted">没有错题。可以继续用下面的薄弱单词做巩固。</p>
    </div>`;
  }

  html += `<div class="panel">
    <div class="panel-head">
      <div><h2>复习覆盖范围</h2><p class="muted">每轮总复习都会从 6 个单元各抽内容，大测试错题优先。</p></div>
    </div>
    <div class="word-grid">
      ${curriculum.map((u, i) => {
        const count = u.lessons.flatMap(l => l.words).filter(w => user.words[w.key] && user.words[w.key].learned).length;
        return `<div class="word-pill"><b>第 ${i + 1} 单元</b><span>${count} 个单词 · ${esc(u.title)}</span></div>`;
      }).join('')}
    </div>
  </div>`;

  html += `<div class="panel">
    <div class="panel-head">
      <div><h2>值得再看的单词</h2><p class="muted">按正确率和最近表现挑出来的。</p></div>
    </div>
    <div class="word-grid">
      ${weak.map(w => `<button type="button" class="word-pill" data-speak="${esc(w.jp)}"><b>${esc(w.jp)}</b><span>${esc(w.zh)}</span></button>`).join('') || '<p class="muted">还没有足够的练习记录。</p>'}
    </div>
  </div>`;

  body.innerHTML = html;
}

/* ==========================================================================
 * 17. 个人中心
 * ==========================================================================*/
function renderProfile() {
  const words = learnedWords();
  const done = lessonDoneCount();
  const units = unitsClearedCount();
  const scenes = curriculum.filter(u => u.lessons.every(l => user.lessons[l.id] && user.lessons[l.id].done)).length;
  const acc = user.stats.answers ? Math.round(user.stats.correct / user.stats.answers * 100) : 0;
  const streak = calcStreak();
  const initial = (user.username || '?').slice(0, 1).toUpperCase();
  const joined = new Date(user.createdAt).toLocaleDateString('zh-CN');
  const finalDone = !!(user.finalTest && user.finalTest.done);
  const legacy = readLegacyDB();
  const legacyNames = legacy ? Object.keys(legacy.users).filter(n => legacy.users[n]) : [];

  const achievements = [
    { icon: '🌱', title: '第一课', desc: '完成任意一节课', on: done >= 1 },
    { icon: '🔥', title: '三日连续', desc: '连续学习 3 天', on: streak >= 3 },
    { icon: '📚', title: '五十词', desc: '学过 50 个单词', on: words.length >= 50 },
    { icon: '🏅', title: '单元通关', desc: '通过一次单元小测', on: units >= 1 },
    { icon: '🏆', title: '六单元全通', desc: '通过全部单元小测', on: units >= 6 },
    { icon: '🎓', title: '完成大测试', desc: '参加 30 课综合测试', on: finalDone }
  ];

  const levelOptions = Object.entries(LEVELS).map(([k, lv]) =>
    `<option value="${k}" ${user.profile.level === k ? 'selected' : ''}>${esc(lv.name)}</option>`).join('');

  $('#profile-body').innerHTML = `
    <div class="profile-hero">
      <div class="avatar">${esc(initial)}</div>
      <div class="profile-id">
        <h2>${esc(user.username)}</h2>
        <p>加入于 ${joined} · 连续学习 ${streak} 天</p>
        <div class="profile-tags">
          <span>${esc(user.profile.scenarioName || '未选择场景')}</span>
          <span>${esc(user.profile.levelName || '未选择难度')}</span>
          <span>${words.length} 个单词</span>
        </div>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-card"><b>${words.length}</b><span>学过的单词</span></div>
      <div class="stat-card"><b>${words.filter(w => w.mastered).length}</b><span>已掌握单词</span></div>
      <div class="stat-card"><b>${done}<em>/30</em></b><span>完成课程</span></div>
      <div class="stat-card"><b>${scenes}<em>/6</em></b><span>完成场景</span></div>
      <div class="stat-card"><b>${user.stats.sessions || 0}</b><span>学习次数</span></div>
      <div class="stat-card"><b>${acc}%</b><span>答题正确率</span></div>
      <div class="stat-card"><b>${streak}</b><span>连续学习天数</span></div>
      <div class="stat-card"><b>${user.stats.xp || 0}</b><span>XP 经验值</span></div>
    </div>

    <div class="panel">
      <div class="panel-head"><div><h2>成就</h2><p class="muted">一点点积累起来的标记。</p></div></div>
      <div class="ach-list">
        ${achievements.map(a => `<div class="ach ${a.on ? 'unlocked' : ''}">
          <span class="ach-icon">${a.icon}</span>
          <div><strong>${a.title}</strong><span>${a.desc}</span></div>
        </div>`).join('')}
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><div><h2>账户</h2><p class="muted">所有学习数据保存在 Supabase 云端。</p></div></div>
      <div class="account-row">
        <div><strong>登录邮箱</strong><p class="muted">${esc(user.email || '')}</p></div>
        <span class="chip green">Supabase 云端</span>
      </div>
      <div class="account-row">
        <div><strong>昵称</strong><p class="muted">${esc(user.username)}（显示在页面上）</p></div>
      </div>
      ${legacyNames.length ? `<div class="account-row">
        <div><strong>导入本机旧进度</strong><p class="muted">发现旧版本地数据：${esc(legacyNames.join('、'))}。导入到当前云端账户后，本地副本会删除。</p></div>
        <button class="btn soft small" data-action="import-local">导入</button>
      </div>` : ''}
      <div class="account-row">
        <div><strong>学习难度</strong><p class="muted">影响提示多少和每节练习数量，可随时调整。</p></div>
        <select id="profile-level" class="profile-select" style="border:2px solid var(--line);border-radius:10px;padding:8px 10px;background:#fff;font-weight:700;font-size:13px">${levelOptions}</select>
      </div>
      <div class="account-row">
        <div><strong>学习场景</strong><p class="muted">${esc(user.profile.scenarioName || '未选择')}（场景决定附加词汇；更换场景需要重置计划，暂不提供）</p></div>
      </div>
      <div class="account-row">
        <div><strong>导出学习数据</strong><p class="muted">下载当前账户的 JSON 备份。</p></div>
        <button class="btn soft small" data-action="export">导出</button>
      </div>
      <div class="account-row">
        <div><strong>退出 / 切换账户</strong><p class="muted">进度会自动保存，下次登录继续。</p></div>
        <div class="account-actions">
          <button class="btn ghost small" data-action="logout">退出登录</button>
          <button class="btn soft small" data-action="switch">切换账号</button>
        </div>
      </div>
    </div>`;

  const levelSel = $('#profile-level');
  if (levelSel) {
    levelSel.addEventListener('change', e => {
      const key = e.target.value;
      user.profile.level = key;
      user.profile.levelName = LEVELS[key].name;
      saveDB();
      toast('难度已更新，下一节课生效');
      renderProfile();
    });
  }
}

/* ==========================================================================
 * 18. 全局操作
 * ==========================================================================*/
async function importLegacyProgress() {
  const legacy = readLegacyDB();
  if (!legacy) { toast('没有找到旧版本地学习数据'); return; }
  const names = Object.keys(legacy.users).filter(n => legacy.users[n]);
  if (!names.length) { toast('没有找到旧版本地学习数据'); return; }

  let name = names[0];
  if (names.length > 1) {
    const answer = window.prompt('本机有多个旧账户，请输入要导入的用户名：\n' + names.join('、'), legacy.lastUser || names[0]);
    if (!answer) return;
    name = answer.trim();
  }
  const src = legacy.users[name];
  if (!src) { toast('没有找到这个本地账户'); return; }
  if (!window.confirm(`将本地账户「${name}」的进度导入当前云端账户？\n当前云端的课程进度会被覆盖，本地副本随后删除。`)) return;

  user.username = src.username || user.username;
  user.profile = Object.assign(defaultProfile(), src.profile || {});
  user.stats = Object.assign(defaultStats(), src.stats || {});
  user.lessons = src.lessons || {};
  user.unitTests = src.unitTests || {};
  user.finalTest = src.finalTest || null;
  user.reviews = src.reviews || { count: 0, lastAt: null };
  user.words = src.words || {};
  user.activeSession = null;
  if (src.createdAt) user.createdAt = Math.min(Number(user.createdAt) || Date.now(), Number(src.createdAt));

  const ok = await saveCloudNow();
  if (!ok) {
    toast('迁移没有写入云端，本地数据仍然保留');
    return;
  }
  localStorage.removeItem(STORE_KEY);
  localStorage.removeItem(SESSION_KEY);
  curriculum = buildCurriculum(user.profile.scenario || 'travel');
  if (!user.profile.onboarded) {
    showOnboarding();
  } else {
    renderProfile();
  }
  toast('旧进度已迁移到 Supabase，本地副本已删除');
}

function exportData() {
  const safeUser = JSON.parse(JSON.stringify(user));
  delete safeUser.pass;
  const payload = {
    app: 'Kotoba',
    exportedAt: new Date().toISOString(),
    user: safeUser
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kotoba-${user.username}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('学习数据已导出');
}

function bindGlobal() {
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const act = el.dataset.action;
    if (act === 'resume') { resumeSession(); return; }
    if (act === 'logout') { logout(); return; }
    if (act === 'switch') { logout(true); toast('请登录另一个账户'); return; }
    if (act === 'export') { exportData(); return; }
    if (act === 'import-local') { importLegacyProgress(); return; }
    if (act === 'start-review') { startReview(); return; }
    if (act === 'go-final') { showView('learn'); return; }
  });

  document.addEventListener('keydown', e => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;

    if (!$('#overlay-session').hidden) {
      const s = activeSession;
      if (!s) return;
      if (e.key === 'Escape') { e.preventDefault(); pauseSession(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!$('#feedback').hidden) $('#btn-continue').click();
        else if (!$('#btn-check').disabled) $('#btn-check').click();
        return;
      }
      if (/^[1-4]$/.test(e.key)) {
        const opt = $$('#session-body .option')[Number(e.key) - 1];
        if (opt && !opt.disabled) opt.click();
      }
      return;
    }
    if (!$('#overlay-result').hidden) {
      if (e.key === 'Enter') $('#result-primary').click();
      return;
    }
    if (currentView === 'cards') {
      if (e.key === ' ') { e.preventDefault(); flipCard(); }
      if (e.key === 'ArrowRight') moveCard(1);
      if (e.key === 'ArrowLeft') moveCard(-1);
    }
  });
}

/* ==========================================================================
 * 19. 上课交互
 * ==========================================================================*/
function bindSession() {
  $('#session-body').addEventListener('click', e => {
    const s = activeSession;
    if (!s) return;
    const cur = s.current || (s.current = { selected: null, built: [], checked: false });
    if (cur.checked) return;

    const opt = e.target.closest('[data-opt]');
    if (opt) {
      cur.selected = Number(opt.dataset.opt);
      renderSession();
      return;
    }

    const bank = e.target.closest('[data-token-bank]');
    if (bank) {
      const idx = Number(bank.dataset.tokenBank);
      if (cur.built.includes(idx)) return;
      cur.built.push(idx);
      renderSession();
      return;
    }

    const placed = e.target.closest('[data-token-built]');
    if (placed) {
      const pos = Number(placed.dataset.tokenBuilt);
      cur.built.splice(pos, 1);
      renderSession();
    }
  });

  $('#btn-check').addEventListener('click', () => {
    const s = activeSession;
    if (!s) return;
    const item = s.items[s.index];
    if (!item) return;
    if (item.type === 'teach' || item.type === 'teach-sentence') { nextItem(); return; }
    checkAnswer();
  });

  $('#btn-continue').addEventListener('click', () => nextItem());
  $('#btn-pause').addEventListener('click', () => pauseSession());
  $('#btn-exit').addEventListener('click', () => pauseSession());
}

/* ==========================================================================
 * 20. 启动
 * ==========================================================================*/
async function startFromConfig() {
  if (!SUPABASE_READY) { showAuth(); return; }
  if (location.protocol === 'file:') { showAuth(); return; }

  try {
    const { data, error } = await sb.auth.getSession();
    if (error) throw error;
    if (data.session && data.session.user) {
      await enterWithSession(data.session.user);
    } else {
      showAuth();
    }
  } catch (e) {
    showAuth();
    const err = $('#login-error');
    if (err) err.textContent = '读取登录状态失败：' + authErrorMessage(e);
  }
}

async function init() {
  bindAuth();
  bindOnboarding();
  bindApp();
  bindSession();
  bindCards();
  bindGlobal();

  applySupaConfig(readSupaConfig());
  await startFromConfig();
}

document.addEventListener('DOMContentLoaded', init);
//（注：内容由AI生成）
