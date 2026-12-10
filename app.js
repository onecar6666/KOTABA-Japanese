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
 * 学习数据（档案、课程进度、单词）只写 user_progress 表；未学完的分课进度只留在内存里。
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

/* 语法小课：和单词课分开，单独一条线 */
const GRAMMAR = [
  {
    id: 'g1', no: 1, title: 'は と が', pattern: 'A は B です ／ だれ が …',
    point: '「は」把已经知道的话题提到前面；「が」指出“是谁、是什么”的新信息，常用来回答疑问词。',
    examples: [
      { jp: 'わたしは学生です。', kana: 'わたしはがくせいです。', zh: '我是学生。', tokens: ['わたし', 'は', '学生', 'です', '。'] },
      { jp: 'だれが先生ですか。', kana: 'だれがせんせいですか。', zh: '谁是老师？', tokens: ['だれ', 'が', '先生', 'です', 'か', '。'] }
    ],
    quiz: [
      { prompt: 'わたし＿学生です。', options: ['は', 'が', 'を', 'に'], answer: 0 },
      { prompt: 'だれ＿先生ですか。', options: ['が', 'は', 'を', 'で'], answer: 0 }
    ]
  },
  {
    id: 'g2', no: 2, title: 'を：动作的对象', pattern: '名词 を 动词',
    point: '「を」放在动词前面，表示动作直接作用的对象，比如“吃什么、读什么”。',
    examples: [
      { jp: 'パンを食べます。', kana: 'パンをたべます。', zh: '吃面包。', tokens: ['パン', 'を', '食べます', '。'] },
      { jp: '本を読みます。', kana: 'ほんをよみます。', zh: '读书。', tokens: ['本', 'を', '読みます', '。'] }
    ],
    quiz: [
      { prompt: 'パン＿食べます。', options: ['を', 'は', 'に', 'が'], answer: 0 },
      { prompt: '本＿読みます。', options: ['を', 'で', 'へ', 'と'], answer: 0 }
    ]
  },
  {
    id: 'g3', no: 3, title: 'に：时间与去处', pattern: '时间 に ／ 地点 に 行く',
    point: '「に」标记时间点，也标记去的地方、动作的对象。',
    examples: [
      { jp: '七時に起きます。', kana: 'しちじにおきます。', zh: '七点起床。', tokens: ['七時', 'に', '起きます', '。'] },
      { jp: '学校に行きます。', kana: 'がっこうにいきます。', zh: '去学校。', tokens: ['学校', 'に', '行きます', '。'] }
    ],
    quiz: [
      { prompt: '七時＿起きます。', options: ['に', 'で', 'を', 'は'], answer: 0 },
      { prompt: '学校＿行きます。', options: ['に', 'を', 'で', 'が'], answer: 0 }
    ]
  },
  {
    id: 'g4', no: 4, title: 'で：地点与手段', pattern: '地点 で 动词 ／ 工具 で 动词',
    point: '「で」表示动作发生的地点，也表示使用的工具或交通手段。',
    examples: [
      { jp: '図書館で勉強します。', kana: 'としょかんでべんきょうします。', zh: '在图书馆学习。', tokens: ['図書館', 'で', '勉強します', '。'] },
      { jp: 'バスで行きます。', kana: 'バスでいきます。', zh: '坐公交去。', tokens: ['バス', 'で', '行きます', '。'] }
    ],
    quiz: [
      { prompt: '図書館＿勉強します。', options: ['で', 'に', 'を', 'へ'], answer: 0 },
      { prompt: 'バス＿行きます。', options: ['で', 'に', 'が', 'を'], answer: 0 }
    ]
  },
  {
    id: 'g5', no: 5, title: 'です ／ じゃありません', pattern: '名词 です ／ 名词 じゃありません',
    point: '名词句：肯定用「です」，否定用「じゃありません」，过去用「でした」。',
    examples: [
      { jp: 'これは本です。', kana: 'これはほんです。', zh: '这是书。', tokens: ['これ', 'は', '本', 'です', '。'] },
      { jp: 'これは本じゃありません。', kana: 'これはほんじゃありません。', zh: '这不是书。', tokens: ['これ', 'は', '本', 'じゃありません', '。'] }
    ],
    quiz: [
      { prompt: 'これは本＿。', options: ['です', 'じゃありません', 'でした', 'ですか'], answer: 0 },
      { prompt: '“这不是书”应该怎么说？', options: ['これは本じゃありません。', 'これは本です。', 'これは本でした。', 'これは本ですか。'], answer: 0 }
    ]
  },
  {
    id: 'g6', no: 6, title: 'ます ／ ません', pattern: '动词ます ／ 动词ません',
    point: '动词礼貌体：现在和将来的肯定用「ます」，否定用「ません」。',
    examples: [
      { jp: '毎日日本語を勉強します。', kana: 'まいにちにほんごをべんきょうします。', zh: '每天学日语。', tokens: ['毎日', '日本語', 'を', '勉強します', '。'] },
      { jp: '今日は勉強しません。', kana: 'きょうはべんきょうしません。', zh: '今天不学习。', tokens: ['今日', 'は', '勉強しません', '。'] }
    ],
    quiz: [
      { prompt: '毎日 日本語を 勉強＿。', options: ['します', 'しません', 'しました', 'して'], answer: 0 },
      { prompt: '今日は 勉強＿。', options: ['しません', 'します', 'しました', 'する'], answer: 0 }
    ]
  },
  {
    id: 'g7', no: 7, title: 'ました ／ ませんでした', pattern: '动词ました ／ 动词ませんでした',
    point: '讲过去：肯定用「ました」，否定用「ませんでした」。',
    examples: [
      { jp: '昨日映画を見ました。', kana: 'きのうえいがをみました。', zh: '昨天看了电影。', tokens: ['昨日', '映画', 'を', '見ました', '。'] },
      { jp: '昨日は来ませんでした。', kana: 'きのうはきませんでした。', zh: '昨天没来。', tokens: ['昨日', 'は', '来ませんでした', '。'] }
    ],
    quiz: [
      { prompt: '昨日 映画を 見＿。', options: ['ました', 'ます', 'ません', 'ましょう'], answer: 0 },
      { prompt: '“昨天没来”应该说：', options: ['昨日は来ませんでした。', '昨日は来ました。', '昨日は来ません。', '昨日は来ます。'], answer: 0 }
    ]
  },
  {
    id: 'g8', no: 8, title: 'て形 ＋ ください', pattern: '动词て形 ＋ ください',
    point: '「て形 + ください」用来请对方做某事，是最常用的请求句型。',
    examples: [
      { jp: 'ちょっと待ってください。', kana: 'ちょっとまってください。', zh: '请稍等。', tokens: ['ちょっと', '待って', 'ください', '。'] },
      { jp: 'ここに名前を書いてください。', kana: 'ここになまえをかいてください。', zh: '请在这里写名字。', tokens: ['ここ', 'に', '名前', 'を', '書いて', 'ください', '。'] }
    ],
    quiz: [
      { prompt: 'ちょっと ＿＿ ください。', options: ['待って', '待ちて', '待つて', '待た'], answer: 0 },
      { prompt: 'ここに 名前を ＿＿ ください。', options: ['書いて', '書きて', '書くて', '書いた'], answer: 0 }
    ]
  },
  {
    id: 'g9', no: 9, title: 'い形容词 ／ な形容词', pattern: 'い形容词 ＋ 名词 ／ な形容词 ＋ な ＋ 名词',
    point: 'い形容词直接接名词；な形容词要先加「な」再接名词，修饰动词时用「に」。',
    examples: [
      { jp: 'この本は面白いです。', kana: 'このほんはおもしろいです。', zh: '这本书很有趣。', tokens: ['この', '本', 'は', '面白い', 'です', '。'] },
      { jp: '静かな部屋です。', kana: 'しずかなへやです。', zh: '是安静的房间。', tokens: ['静かな', '部屋', 'です', '。'] }
    ],
    quiz: [
      { prompt: 'この本は ＿＿ です。', options: ['面白い', '面白な', '面白く', '面白'], answer: 0 },
      { prompt: '＿＿ 部屋です。', options: ['静かな', '静か', '静かに', '静かの'], answer: 0 }
    ]
  },
  {
    id: 'g10', no: 10, title: '疑问词与量词', pattern: 'いくら ／ いくつ ／ 三つ・三人・三本',
    point: '「いくら」问价格，「いくつ」问个数；量词跟着物品变：人用「人」，细长物用「本」，扁平物用「枚」。',
    examples: [
      { jp: 'これはいくらですか。', kana: 'これはいくらですか。', zh: '这个多少钱？', tokens: ['これ', 'は', 'いくら', 'です', 'か', '。'] },
      { jp: 'りんごを三つください。', kana: 'りんごをみっつください。', zh: '请给我三个苹果。', tokens: ['りんご', 'を', '三つ', 'ください', '。'] }
    ],
    quiz: [
      { prompt: 'これは ＿＿ ですか。', options: ['いくら', 'いくつ', 'だれ', 'どこ'], answer: 0 },
      { prompt: 'りんごを ＿＿ ください。', options: ['三つ', '三人', '三本', '三枚'], answer: 0 }
    ]
  }
];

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

function exKanjiForm(word, pool, phase) {
  if (!word || !word.jp || word.jp === word.kana) return null;
  const ds = sample(uniqBy(pool.filter(w => w.jp !== word.jp && w.jp !== w.kana), w => w.jp), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([word, ...ds]);
  return {
    type: 'mc-kanji', phase, word, prompt: '假名对应的汉字是哪一个？',
    head: word.kana, options: opts.map(w => ({ main: w.jp })),
    answer: opts.findIndex(w => w.key === word.key)
  };
}

function exListenJp(word, pool, phase) {
  const ds = sample(uniqBy(pool.filter(w => w.jp !== word.jp), w => w.jp), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([word, ...ds]);
  return {
    type: 'listen-jp', phase, word, prompt: '听发音，选出正确的日语写法',
    options: opts.map(w => ({ main: w.jp, sub: w.kana })),
    answer: opts.findIndex(w => w.key === word.key)
  };
}

function exSentMeaning(sentence, sentences, words, phase) {
  if (!sentence || !sentence.jp) return null;
  const cands = uniqBy((sentences || []).filter(s => s.zh && s.zh !== sentence.zh), s => s.zh);
  const ds = cands.slice(0, 3);
  if (ds.length < 3) {
    (words || []).forEach(w => {
      if (ds.length < 3 && w.zh && w.zh !== sentence.zh && !ds.some(x => x.zh === w.zh)) ds.push({ zh: w.zh, jp: w.jp });
    });
  }
  if (ds.length < 3) return null;
  const opts = shuffle([{ zh: sentence.zh, jp: sentence.jp }, ...ds]);
  return {
    type: 'sent-jp', phase, sentence, prompt: '这句话是什么意思？', head: sentence.jp,
    options: opts.map(o => ({ main: o.zh })), answer: opts.findIndex(o => o.zh === sentence.zh)
  };
}

function exSentZh(sentence, sentences, words, phase) {
  if (!sentence || !sentence.jp) return null;
  const ds = sample(uniqBy((sentences || []).filter(s => s.jp !== sentence.jp), s => s.jp), 3);
  if (ds.length < 3) return null;
  const opts = shuffle([sentence, ...ds]);
  return {
    type: 'sent-zh', phase, sentence, prompt: '这句话的日语怎么说？',
    headZh: sentence.zh,
    options: opts.map(s => ({ main: s.jp, sub: s.kana && s.kana !== s.jp ? s.kana : '' })),
    answer: opts.findIndex(s => s.jp === sentence.jp)
  };
}

function exParticle(sentence, phase) {
  if (!sentence || !sentence.tokens) return null;
  const idxs = sentence.tokens.map((t, i) => i)
    .filter(i => /^(は|が|を|に|で|へ|と|も|から|まで|の)$/.test(sentence.tokens[i]));
  if (!idxs.length) return null;
  const idx = pick(idxs);
  const answer = sentence.tokens[idx];
  const others = sample(['は', 'が', 'を', 'に', 'で', 'へ', 'と', 'も'].filter(x => x !== answer), 3);
  const opts = shuffle([answer, ...others]);
  return {
    type: 'fill', phase, sentence, blankIndex: idx, prompt: '选出正确的助词',
    options: opts.map(t => ({ main: t })), answer: opts.indexOf(answer)
  };
}

function buildWordQuestion(w, type, pool, cfg, phase) {
  if (!w) return null;
  if (type === 'mc-zh') return exMcZh(w, pool, cfg, phase);
  if (type === 'listen') return canSpeak() ? exListen(w, pool, phase) : exMcJp(w, pool, phase);
  if (type === 'listen-jp') return canSpeak() ? exListenJp(w, pool, phase) : exKanjiForm(w, pool, phase);
  if (type === 'kana') return exKana(w, pool, phase) || exKanjiForm(w, pool, phase);
  if (type === 'mc-kanji') return exKanjiForm(w, pool, phase) || exKana(w, pool, phase);
  return exMcJp(w, pool, phase);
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
  const spool = sentencePool(lesson.id);
  const words = shuffle(uniqBy(lesson.words, w => w.key));
  const qtypes = ['mc-zh', 'listen-jp', 'mc-jp', 'kana', 'mc-kanji'];
  const out = [];
  // 前两题：单词（换一种题型，避免和练习重复）
  words.slice(0, 2).forEach((w, i) => {
    const ex = buildWordQuestion(w, qtypes[i % qtypes.length], pool, cfg, 'quiz');
    if (ex) out.push(ex);
  });
  // 句子题：意思 + 日语说法
  const sents = shuffle(lesson.sentences || []);
  if (sents[0]) {
    const ex = exSentMeaning(sents[0], spool, pool, 'quiz');
    if (ex) out.push(ex);
  }
  if (sents[1]) {
    const ex = exOrder(sents[1], 'quiz') || exFill(sents[1], tokenPool(lesson.id), 'quiz');
    if (ex) out.push(ex);
  } else if (sents[0]) {
    const ex = exSentZh(sents[0], spool, pool, 'quiz') || exParticle(sents[0], 'quiz');
    if (ex) out.push(ex);
  }
  // 不足则用不同单词补齐
  let guard = 0;
  for (let i = 2; out.length < Math.max(4, Math.min(count, 5)) && guard < 10; guard++) {
    const w = words[(i + guard) % words.length];
    if (!w) break;
    if (out.some(x => x.word && x.word.key === w.key)) continue;
    const ex = buildWordQuestion(w, qtypes[(i + guard) % qtypes.length], pool, cfg, 'quiz');
    if (ex) out.push(ex);
  }
  return out;
}

function buildLessonItems(lesson, cfg) {
  const pool = wordPool(lesson.id);
  const tPool = tokenPool(lesson.id);
  const spool = sentencePool(lesson.id);
  const items = lesson.words.map(w => ({ type: 'teach', phase: 'learn', word: w }));
  const practice = [];

  // 每个单词至少一道题，题型轮换，同一单词本节只出现一次
  const words = shuffle(uniqBy(lesson.words, w => w.key));
  const wtypes = ['mc-jp', 'mc-zh', 'listen', 'kana', 'mc-kanji', 'listen-jp'];
  words.forEach((w, i) => {
    const ex = buildWordQuestion(w, wtypes[i % wtypes.length], pool, cfg, 'learn');
    if (ex) practice.push(ex);
  });

  // 每个句子一道句型题
  (lesson.sentences || []).forEach((s, i) => {
    const ex = (i % 2 === 0 ? exParticle(s, 'learn') : null)
      || exOrder(s, 'learn') || exFill(s, tPool, 'learn');
    if (ex) practice.push(ex);
  });

  // 句子意思题（有足够干扰句时）
  (lesson.sentences || []).slice(0, 1).forEach(s => {
    const ex = exSentMeaning(s, spool, pool, 'learn');
    if (ex) practice.push(ex);
  });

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
/* 分课进度只存在内存里：同一页面里可以来回切课续学，刷新或关闭就清空。 */
let sessionMemos = {};
let currentView = 'learn';
let ob = { step: 1, scenario: null, level: null };
let cards = { list: [], index: 0, flipped: false, unit: 'all', unmastered: false };
let toastTimer = null;
let saveTimer = null;
let saveChain = Promise.resolve();
let lastSaveOk = true;
let saveErrorShown = false;

function defaultProfile() {
  return { scenario: null, level: null, scenarioName: '', levelName: '', onboarded: false, grammar: {} };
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
    active_session: null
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
    activeSession: null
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
  if (/Invalid login credentials/i.test(msg)) return '昵称或密码不正确（早期用邮箱注册的账号可以直接填邮箱）';
  if (/Email not confirmed/i.test(msg)) return '请先打开邮箱里的验证链接，再回来登录';
  if (/User already registered/i.test(msg)) return '这个昵称已经被占用了，换一个吧';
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
/* 昵称就是账号：Supabase Auth 要邮箱，这里把昵称哈希成一个固定的内部地址。
   同一个昵称永远得到同一个地址，所以注册和登录都对得上，也不会暴露真实邮箱。 */
function nicknameToEmail(nickname) {
  const s = String(nickname || '').trim().toLowerCase();
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = ((h1 ^ c) * 0x01000193) >>> 0;
    h2 = (((h2 + c) * 0x85ebca6b) >>> 0 ^ (((h2 + c) * 0x85ebca6b) >>> 0) >>> 13) >>> 0;
  }
  const hex = (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, 16);
  return 'u_' + hex + '@kotoba.local';
}

function isEmailLike(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
}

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
    const who = $('#login-username').value.trim();
    const pass = $('#login-password').value;
    const err = $('#login-error');
    const keep = $('#login-keep').checked;
    if (!sb) { err.textContent = '尚未连接 Supabase：在登录卡下方的「连接 Supabase」里粘贴 URL 与 anon key'; return; }
    if (!who || !pass) { err.textContent = '请输入昵称和密码'; return; }
    if (isEmailLike(who)) {
      var email = who;                       // 兼容早期用邮箱注册的账号
    } else {
      if (who.length < 2 || who.length > 16) { err.textContent = '昵称需要 2–16 个字符'; return; }
      var email = nicknameToEmail(who);
    }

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
    const name = $('#reg-username').value.trim();
    const pass = $('#reg-password').value;
    const confirm = $('#reg-confirm').value;
    const err = $('#reg-error');
    const keep = $('#reg-keep').checked;
    if (!sb) { err.textContent = '尚未连接 Supabase：在登录卡下方的「连接 Supabase」里粘贴 URL 与 anon key'; return; }
    if (isEmailLike(name)) { err.textContent = '昵称不要写成邮箱，用 2–16 个字符的名字'; return; }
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
      const email = nicknameToEmail(name);
      const { data, error } = await sb.auth.signUp({
        email,
        password: pass,
        options: { data: { username: name } }
      });
      if (error) { err.textContent = authErrorMessage(error); return; }
      if (!data.session || !data.user) {
        err.textContent = '注册已提交。请打开邮箱完成验证，然后回到这里登录。';
        setAuthTab('login');
        $('#login-username').value = name;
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

function gramDone(id) {
  const g = (user.profile && user.profile.grammar) || {};
  return !!(g[id] && g[id].done);
}
function gramDoneCount() {
  return GRAMMAR.filter(g => gramDone(g.id)).length;
}

function gramItems(g) {
  const items = [{ type: 'teach-gram', phase: 'gram', gram: g }];
  g.examples.forEach(e => items.push({ type: 'teach-sentence', phase: 'gram', sentence: e }));
  g.examples.forEach(e => { const ex = exOrder(e, 'gram'); if (ex) items.push(ex); });
  if (g.examples[0]) {
    const ex = exSentMeaning(g.examples[0], g.examples, null, 'gram');
    if (ex) items.push(ex);
  }
  g.quiz.forEach(q => {
    items.push({
      type: 'mc-gram', phase: 'gram', prompt: q.prompt,
      options: q.options.map(t => ({ main: t })), answer: q.answer
    });
  });
  return items;
}

function startGrammar(id) {
  const g = GRAMMAR.find(x => x.id === id);
  if (!g) return;
  const key = 'gram:' + id;
  if (sessionMemos[key]) { const m = sessionMemos[key]; m.current = null; beginSession(m); return; }
  beginSession({
    key,
    mode: 'grammar',
    gramId: id,
    baseTitle: `语法 · ${g.title}`,
    title: `语法 · ${g.title}`,
    items: gramItems(g),
    index: 0, correct: 0, wrong: [], answeredCount: 0,
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function finishGrammar(s) {
  const g = GRAMMAR.find(x => x.id === s.gramId);
  if (!g) { renderLearn(); return; }
  if (!user.profile.grammar) user.profile.grammar = {};
  const first = !user.profile.grammar[g.id] || !user.profile.grammar[g.id].done;
  user.profile.grammar[g.id] = { done: true, at: Date.now() };
  if (first) addXp(10);
  saveDB();
  renderShell();
  const answered = s.answeredCount || 0;
  const acc = answered ? Math.round(s.correct / answered * 100) : 100;
  showResult({
    icon: first ? '📘' : '🌿',
    title: first ? '语法课完成！' : '又练了一遍',
    sub: `语法 ${g.no} · ${g.title}`,
    stats: [`${gramDoneCount()}/${GRAMMAR.length} 个语法点`, `正确率 ${acc}%`, first ? '+10 XP' : '不重复加分'],
    primary: { label: '继续学', action: () => renderGrammar() },
    secondary: { label: '回到学习路径', action: () => { renderLearn(); showView('learn'); } },
    confetti: first
  });
}

function renderGrammar() {
  const done = gramDoneCount();
  const head = $('#grammar-chips');
  if (head) head.innerHTML = `<span class="chip green"><b>${done}</b> / ${GRAMMAR.length} 已完成</span>`;
  const list = $('#grammar-list');
  if (!list) return;
  list.innerHTML = GRAMMAR.map(g => {
    const isDone = gramDone(g.id);
    return `<div class="gram-card ${isDone ? 'done' : ''}">
      <span class="gram-no">${String(g.no).padStart(2, '0')}</span>
      <div class="gram-body">
        <h3>${esc(g.title)}</h3>
        <p class="gram-pattern">${esc(g.pattern)}</p>
        <p class="gram-point">${esc(g.point)}</p>
        <div class="gram-tags">
          <span>${g.examples.length} 个例句</span>
          <span>${g.quiz.length} 道选择题</span>
          ${isDone ? '<span class="ok">已完成</span>' : ''}
        </div>
      </div>
      <button class="btn ${isDone ? 'soft' : 'primary'} small" data-gram="${g.id}">${isDone ? '再练一次' : '开始'}</button>
    </div>`;
  }).join('');
  applyLang(LANG);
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

  const resume = pendingMemo();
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
          <span class="node-label" data-jp>${esc(l.title)}</span>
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
  // 切视图时收掉学习/结果浮层：未完成的课会留在内存 memo 里，可以接着学
  if (typeof activeSession !== 'undefined' && activeSession) {
    rememberSession(activeSession);
    activeSession = null;
  }
  const so = $('#overlay-session'), ro = $('#overlay-result');
  if (so) so.hidden = true;
  if (ro) ro.hidden = true;
  document.body.style.overflow = '';
  currentView = view;
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $$('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'learn') renderLearn();
  if (view === 'cards') { renderCardsUnitOptions(); renderCards(); }
  if (view === 'review') renderReview();
  if (view === 'grammar') renderGrammar();
  if (view === 'profile') renderProfile();
  window.scrollTo(0, 0);
}

function bindApp() {
  document.addEventListener('click', e => {
    const nav = e.target.closest('[data-view]');
    if (nav) showView(nav.dataset.view);
    const gram = e.target.closest('[data-gram]');
    if (gram) { startGrammar(gram.dataset.gram); return; }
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
  $('#overlay-session').hidden = false;
  $('#overlay-result').hidden = true;
  document.body.style.overflow = 'hidden';
  renderSession();
}

/* 分课进度只写内存：整节课学完（finishSession）才会同步到云端。 */
function saveSession() {
  rememberSession(activeSession);
}

function rememberSession(s) {
  if (!s || !s.key) return;
  sessionMemos[s.key] = Object.assign({}, s, { current: null, updatedAt: Date.now() });
}

function forgetSession(s) {
  if (s && s.key) delete sessionMemos[s.key];
}

function latestMemo() {
  const list = Object.values(sessionMemos);
  if (!list.length) return null;
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
}

/* 学习路径上的「继续」条：取本次页面里最近停下的那一课。 */
function pendingMemo() {
  const memo = latestMemo();
  if (!memo) return null;
  if (memo.mode === 'lesson' && !lessonUnlocked(memo.lessonId)) return null;
  return memo;
}

function startLesson(id) {
  const lesson = getLesson(id);
  if (!lesson) return;
  const key = 'lesson:' + id;
  if (sessionMemos[key]) { const memo = sessionMemos[key]; memo.current = null; beginSession(memo); return; }
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildLessonItems(lesson, cfg);
  beginSession({
    key,
    mode: 'lesson',
    lessonId: id,
    baseTitle: `第 ${id} 课 · ${lesson.title}`,
    title: `第 ${id} 课 · ${lesson.title}`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startQuizRetry(id) {
  const lesson = getLesson(id);
  if (!lesson) return;
  const key = 'quiz:' + id;
  if (sessionMemos[key]) { const memo = sessionMemos[key]; memo.current = null; beginSession(memo); return; }
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildQuiz(lesson, cfg, cfg.quiz);
  beginSession({
    key,
    mode: 'quizRetry',
    lessonId: id,
    baseTitle: `第 ${id} 课 · 随堂测试`,
    title: `第 ${id} 课 · 随堂测试`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startUnitTest(ui) {
  const key = 'unit:' + ui;
  if (sessionMemos[key]) { const memo = sessionMemos[key]; memo.current = null; beginSession(memo); return; }
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildUnitTest(ui, cfg);
  beginSession({
    key,
    mode: 'unitTest',
    unitIndex: ui,
    title: `第 ${ui + 1} 单元小测`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startRemedial(ui) {
  const key = 'remedial:' + ui;
  if (sessionMemos[key]) { const memo = sessionMemos[key]; memo.current = null; beginSession(memo); return; }
  const items = buildRemedialItems(ui);
  beginSession({
    key,
    mode: 'remedial',
    unitIndex: ui,
    title: `第 ${ui + 1} 单元 · 复习小课`,
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startFinalTest() {
  if (sessionMemos.final) { const memo = sessionMemos.final; memo.current = null; beginSession(memo); return; }
  const cfg = LEVELS[user.profile.level] || LEVELS.zero;
  const items = buildMixedTest(30, 15, cfg, null, 'final');
  beginSession({
    key: 'final',
    mode: 'finalTest',
    title: '大测试 · 30 节课综合',
    items, index: 0, correct: 0, wrong: [],
    quizTotal: 0, quizCorrect: 0,
    startedAt: Date.now()
  });
}

function startReview() {
  if (!(user.finalTest && user.finalTest.done)) { toast('先完成大测试'); return; }
  if (sessionMemos.review) { const memo = sessionMemos.review; memo.current = null; beginSession(memo); return; }
  const items = buildReviewItems();
  if (items.length < 3) { toast('还没有足够的单词，先去上几节课'); return; }
  beginSession({
    key: 'review',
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

const JP_OPTION_TYPES = { 'mc-zh': 1, 'kana': 1, 'fill': 1, 'mc-kanji': 1, 'listen-jp': 1, 'sent-zh': 1, 'mc-gram': 1 };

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
  const isTeach = item.type === 'teach' || item.type === 'teach-sentence' || item.type === 'teach-gram';
  checkBtn.textContent = isTeach ? '继续' : '检查';
  checkBtn.disabled = !(isTeach || hasAnswer(item, s.current));

  const body = $('#session-body');
  body.innerHTML = '';

  if (item.type === 'teach') {
    const w = item.word;
    body.innerHTML = `
      <div class="teach">
        <span class="teach-tag">${w.scenario ? '场景词' : '新单词'}</span>
        <div class="teach-jp" data-jp>${esc(w.jp)}</div>
        <div class="teach-kana" data-jp>${esc(w.kana)}${cfg.romaji && w.romaji ? ' · ' + esc(w.romaji) : ''}</div>
        <div class="teach-zh">${esc(w.zh)}</div>
        <button type="button" class="speak-btn" data-speak="${esc(w.jp)}">🔊 听发音</button>
        <p class="teach-note">记住它，等会儿会考到。</p>
      </div>`;
    return;
  }

  if (item.type === 'teach-gram') {
    const g = item.gram || {};
    body.innerHTML = `
      <div class="teach gram-teach">
        <span class="teach-tag">语法点</span>
        <div class="teach-jp">${esc(g.title || '')}</div>
        <div class="teach-kana">${esc(g.pattern || '')}</div>
        <p class="gram-point">${esc(g.point || '')}</p>
        <p class="teach-note">看完例句，下面用题目练一遍。</p>
      </div>`;
    return;
  }

  if (item.type === 'teach-sentence') {
    const sn = item.sentence;
    body.innerHTML = `
      <div class="teach">
        <span class="teach-tag">句型复习</span>
        <div class="sentence-jp" data-jp style="font-size:clamp(20px,4vw,26px)">${esc(sn.jp)}</div>
        <div class="sentence-zh">${esc(sn.zh)}</div>
        <button type="button" class="speak-btn" style="margin-top:14px" data-speak="${esc(sn.jp)}">🔊 听发音</button>
      </div>`;
    return;
  }

  if (item.type === 'order') {
    const cur = s.current;
    const builtHtml = cur.built.length
      ? cur.built.map((bankIdx, pos) => `<button type="button" class="token placed" data-jp data-token-built="${pos}">${esc(item.bank[bankIdx])}</button>`).join('')
      : '<span class="placeholder">点选下方词语，按顺序组成句子</span>';
    body.innerHTML = `
      ${phaseTag(item.phase)}
      <p class="prompt">${esc(item.prompt)}<small>${esc(item.sentence.zh)}</small></p>
      <div class="order-answer" id="order-answer">${builtHtml}</div>
      <div class="order-bank" id="order-bank">
        ${item.bank.map((t, i) => `<button type="button" class="token ${cur.built.includes(i) ? 'used' : ''}" data-jp data-token-bank="${i}">${esc(t)}</button>`).join('')}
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
        <div class="sentence-jp" data-jp>${sentenceHtml}</div>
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
    headHtml = `<div class="word-show" data-jp>${esc(item.word.jp)}${cfg.romaji && item.word.romaji ? `<small>${esc(item.word.romaji)}</small>` : ''}</div>`;
  } else if (item.type === 'mc-zh') {
    headHtml = `<div class="word-show zh">${esc(item.word.zh)}<small>选择对应的日语说法</small></div>`;
  } else if (item.type === 'kana') {
    headHtml = `<div class="word-show" data-jp>${esc(item.word.jp)}<small data-jp>选出正确的读音</small></div>`;
  } else if (item.type === 'mc-kanji') {
    headHtml = `<div class="word-show" data-jp>${esc(item.head)}</div>`;
  } else if (item.type === 'listen' || item.type === 'listen-jp') {
    headHtml = `<button type="button" class="listen-btn" data-speak="${esc(item.word.jp)}"><span class="bubble">🔊</span><span>点击播放 · 可再听一次</span></button>`;
  } else if (item.type === 'sent-jp') {
    headHtml = `<div class="sentence-jp" data-jp>${esc(item.head)}</div>`;
  } else if (item.type === 'sent-zh') {
    headHtml = `<div class="sentence-card"><div class="sentence-zh big">${esc(item.headZh)}</div></div>`;
  }

  body.innerHTML = `
    ${phaseTag(item.phase)}
    <p class="prompt" ${item.type === 'mc-gram' ? 'data-jp' : ''}>${esc(item.prompt)}</p>
    ${headHtml}
    <div class="options">
      ${item.options.map((o, i) => `
        <button type="button" class="option ${s.current.selected === i ? 'selected' : ''}" data-opt="${i}">
          <span class="option-key">${i + 1}</span>
          <span class="option-main ${JP_OPTION_TYPES[item.type] ? 'jp' : ''}" ${JP_OPTION_TYPES[item.type] ? 'data-jp' : ''}>${esc(o.main)}</span>
          ${o.sub ? `<span class="option-sub" data-jp>${esc(o.sub)}</span>` : ''}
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
  if (item.sentence && (item.type === 'fill' || item.type === 'order' || item.type === 'sent-jp' || item.type === 'sent-zh')) {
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
  if (item.type === 'teach' || item.type === 'teach-sentence' || item.type === 'teach-gram') { nextItem(); return; }
  const cur = s.current || { selected: null, built: [], checked: false };
  if (cur.checked || !hasAnswer(item, cur)) return;

  const ok = evaluate(item, cur);
  cur.checked = true;
  cur.ok = ok;

  s.answeredCount = (s.answeredCount || 0) + 1;
  if (ok) s.correct++;
  if (item.phase === 'quiz' && !s.noQuizStats) {
    s.quizTotal = (s.quizTotal || 0) + 1;
    if (ok) s.quizCorrect = (s.quizCorrect || 0) + 1;
  }
  if (item.word) bumpWord(item.word, ok);
  if (user.stats) {
    user.stats.answers = (user.stats.answers || 0) + 1;
    if (ok) user.stats.correct = (user.stats.correct || 0) + 1;
  }
  if (!ok) {
    addWrong(s, item);
    s.wrongItems = s.wrongItems || [];
    if (!s.wrongItems.some(x => x.key === itemKey(item))) s.wrongItems.push(item);
  }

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
  const s = activeSession;
  rememberSession(s);
  activeSession = null;
  $('#overlay-session').hidden = true;
  document.body.style.overflow = '';
  renderLearn();
  toast(`停在第 ${Math.min(s.index + 1, s.items.length)} / ${s.items.length} 步 · 本次可以接着学，关掉页面就重来`);
}

function resumeSession() {
  const s = pendingMemo();
  if (!s) { renderLearn(); return; }
  s.current = null;
  activeSession = s;
  $('#overlay-session').hidden = false;
  document.body.style.overflow = 'hidden';
  renderSession();
}

function itemKey(item) {
  if (item.type === 'order') return 'o:' + (item.sentence ? item.sentence.jp : '') + ':' + item.answerTokens.join('');
  if (item.sentence) return (item.type === 'sent-zh' || item.type === 'sent-jp' ? 's:' : 'f:') + item.sentence.jp;
  if (item.word) return 'w:' + item.word.key + ':' + item.type;
  return item.type + ':' + (item.prompt || '');
}

/* 重练时打乱选项顺序，答案位置跟着动，避免「记住位置」 */
function reshuffleItem(item) {
  const copy = Object.assign({}, item);
  if (copy.options) {
    const correct = copy.options[copy.answer];
    const opts = shuffle(copy.options.slice());
    copy.options = opts;
    copy.answer = opts.indexOf(correct);
  }
  if (copy.bank) {
    const answerStr = copy.answerTokens.join('');
    let bank = shuffle(copy.bank.slice());
    let guard = 0;
    while (bank.join('') === answerStr && guard++ < 12) bank = shuffle(bank);
    copy.bank = bank;
  }
  return copy;
}

/* 每节课结尾：把刚做错的题再练一遍，练完才结算 */
function startRetryRound(s) {
  const items = (s.wrongItems || []).map(reshuffleItem).map(x => Object.assign({}, x, { phase: 'retry' }));
  if (!items.length) return false;
  const base = s.baseTitle || s.title || '';
  beginSession({
    key: s.key,
    mode: 'lessonRetry',
    lessonId: s.lessonId,
    baseMode: s.mode,
    title: `错题再练一遍 · ${base}`,
    items,
    index: 0,
    correct: s.correct || 0,
    answeredCount: s.answeredCount || 0,
    wrong: [],
    wrongItems: [],
    quizTotal: s.quizTotal || 0,
    quizCorrect: s.quizCorrect || 0,
    noQuizStats: true,
    isRetry: true,
    startedAt: s.startedAt || Date.now()
  });
  toast('刚才错的 ' + items.length + ' 题，再练一遍');
  return true;
}

function finishSession() {
  const s = activeSession;
  if (!s) return;

  // 有错题先重练一轮，练完再结算（只对单词课生效）
  if (!s.isRetry && (s.mode === 'lesson' || s.mode === 'quizRetry')
      && s.wrongItems && s.wrongItems.length && startRetryRound(s)) {
    return;
  }

  forgetSession(s);
  activeSession = null;
  $('#overlay-session').hidden = true;
  document.body.style.overflow = '';

  if (!s.isRetry) {
    user.stats.sessions = (user.stats.sessions || 0) + 1;
    touchDay();
    saveDB();
  }

  if (s.mode === 'lesson' || s.mode === 'quizRetry' || s.mode === 'lessonRetry') finishLesson(s);
  else if (s.mode === 'unitTest') finishUnitTest(s);
  else if (s.mode === 'remedial') finishRemedial(s);
  else if (s.mode === 'finalTest') finishFinalTest(s);
  else if (s.mode === 'review') finishReview(s);
  else if (s.mode === 'grammar') finishGrammar(s);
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

  const answered = s.answeredCount || s.items.filter(i => !['teach', 'teach-sentence', 'teach-gram'].includes(i.type)).length;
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
      ? `<div class="weak-list">${wrong.slice(0, 6).map(w => `<span data-jp>${esc(w.jp)}</span>`).join('')}</div>`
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
      ? `<div class="weak-list">${wrong.slice(0, 6).map(w => `<span data-jp>${esc(w.jp)}</span>`).join('')}</div>`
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
    $('#card-jp').removeAttribute('data-jp');
    $('#card-kana').textContent = '完成第 1 课';
    $('#card-kana').removeAttribute('data-jp');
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
  $('#card-jp').setAttribute('data-jp', '1');
  $('#card-kana').textContent = w.kana;
  $('#card-kana').setAttribute('data-jp', '1');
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
        ${wrongWords.slice(0, 12).map(w => `<div class="word-pill weak"><b data-jp>${esc(w.jp)}</b><span>${esc(w.zh)}</span><strong>大测试错题</strong></div>`).join('')}
        ${wrongSentences.slice(0, 4).map(s => `<div class="word-pill weak"><b data-jp style="font-size:13px">${esc(s.jp)}</b><span>${esc(s.zh)}</span><strong>句型错题</strong></div>`).join('')}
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
      ${weak.map(w => `<button type="button" class="word-pill" data-speak="${esc(w.jp)}"><b data-jp>${esc(w.jp)}</b><span>${esc(w.zh)}</span></button>`).join('') || '<p class="muted">还没有足够的练习记录。</p>'}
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
  const joined = new Date(user.createdAt).toLocaleDateString(localeOf());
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
        <div><strong>登录昵称</strong><p class="muted">${esc(user.username)}（用它和密码登录，也是页面上显示的名字）</p></div>
        <span class="chip green">Supabase 云端</span>
      </div>
      <div class="account-row">
        <div><strong>界面语言</strong><p class="muted">切换界面和释义语言，日语内容不变。</p></div>
        <select id="profile-lang" class="profile-select" style="border:2px solid var(--line);border-radius:10px;padding:8px 10px;background:#fff;font-weight:700;font-size:13px">${langOptionsHTML()}</select>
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
  document.addEventListener('change', e => {
    const el = e.target;
    if (!el || !el.id) return;
    if (el.id === 'lang-select' || el.id === 'profile-lang') setLang(el.value);
  });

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
  applyLang(readLang());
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

/* ==========================================================================
 * 21. 界面语言：中文 / English / Français / 한국어 / Español
 * 页面文案仍按中文原文渲染，渲染后统一按字典换成目标语言，
 * 所以每一句拼好的话、每个按钮、每条提示都能跟着语言切换。
 * ==========================================================================*/
const LANG_KEY = 'kotoba_lang';
const LANGS = {
  zh: { label: '中文', locale: 'zh-CN' },
  en: { label: 'English', locale: 'en-US' },
  fr: { label: 'Français', locale: 'fr-FR' },
  ko: { label: '한국어', locale: 'ko-KR' },
  es: { label: 'Español', locale: 'es-ES' }
};
let LANG = 'zh';

/* 中文原文 → 译文（由构建脚本生成） */
const I18N = {
  en: {
"A は B です ／ だれ が …": "A は B です ／ who が …",
"名词 を 动词": "noun を verb",
"时间 に ／ 地点 に 行く": "time に ／ place に 行く",
"地点 で 动词 ／ 工具 で 动词": "place で verb ／ tool で verb",
"名词 です ／ 名词 じゃありません": "noun です ／ noun じゃありません",
"动词 ます ／ 动词 ません": "verb ます ／ verb ません",
"动词 ました ／ 动词 ませんでした": "verb ました ／ verb ませんでした",
"动词 て形 ＋ ください": "verb て-form ＋ ください",
"い形容词 名词 ／ な形容词 な 名词": "い-adj + noun ／ な-adj + な + noun",
"いくら ／ いくつ ／ 数词 ＋ 量词": "いくら ／ いくつ ／ number ＋ counter",
"场景": "Everyday scenes",
"基础": "Basics",
"句型复习": "Sentence patterns review",
"疑问词与量词": "Question words & counters",
"い形容词 ／ な形容词": "い-adjectives / な-adjectives",
"で：地点与手段": "で: place and means",
"に：时间与去处": "に: time and destination",
"を：动作的对象": "を: object of the action",
"て形 ＋ ください": "て-form + ください",
"为你生成的 30 节学习计划": "Your 30-lesson study plan",
"场景词汇和例句会被编进 30 节课，练习也会围绕它展开。": "Scenes, vocabulary and example sentences are woven into the 30 lessons, and the practice follows them.",
"开始第 1 课": "Start lesson 1",
"难度只影响提示和练习形式，30 节课的结构不变。": "Difficulty only changes the hints and exercise types; the 30-lesson structure stays the same.",
"语法": "Grammar",
"语法课": "Grammar lessons",
"助词、时态和句型，单独练一遍。": "Particles, tenses and sentence patterns — practise them one at a time.",
"语法点": "Grammar point",
"看完例句，下面用题目练一遍。": "Read the examples, then try the questions.",
"语法课完成！": "Grammar lesson complete!",
"又练了一遍": "Practised again",
"继续学": "Keep learning",
"回到学习路径": "Back to the path",
"开始": "Start",
"再练一次": "Practise again",
"假名对应的汉字是哪一个？": "Which kanji matches these kana?",
"这句话是什么意思？": "What does this sentence mean?",
"这句话的日语怎么说？": "How do you say this in Japanese?",
"听发音，选出正确的日语写法": "Listen and pick the correct Japanese spelling",
"选出正确的助词": "Pick the correct particle",
"「は」把已经知道的话题提到前面；「が」指出“是谁、是什么”的新信息，常用来回答疑问词。": "「は」 puts a known topic up front; 「が」 marks the new information (who or what) and often answers a question word.",
"「を」放在动词前面，表示动作直接作用的对象，比如“吃什么、读什么”。": "「を」 goes right before the verb and marks what the action is done to — what you eat, what you read.",
"「に」标记时间点，也标记去的地方、动作的对象。": "「に」 marks a point in time, and also the place you go to or the target of an action.",
"「で」表示动作发生的地点，也表示使用的工具或交通手段。": "「で」 marks where an action happens, or the tool or transport you use.",
"名词句：肯定用「です」，否定用「じゃありません」，过去用「でした」。": "Noun sentences: 「です」 to affirm, 「じゃありません」 to deny, 「でした」 for the past.",
"动词礼貌体：现在和将来的肯定用「ます」，否定用「ません」。": "Polite verbs: 「ます」 for present and future affirmative, 「ません」 for negative.",
"讲过去：肯定用「ました」，否定用「ませんでした」。": "Past tense: 「ました」 to affirm, 「ませんでした」 to deny.",
"「て形 + ください」用来请对方做某事，是最常用的请求句型。": "「て-form + ください」 is the standard way to ask someone to do something.",
"い形容词直接接名词；な形容词要先加「な」再接名词，修饰动词时用「に」。": "い-adjectives attach straight to nouns; な-adjectives add 「な」 before a noun and 「に」 when they modify a verb.",
"「いくら」问价格，「いくつ」问个数；量词跟着物品变：人用「人」，细长物用「本」，扁平物用「枚」。": "「いくら」 asks the price, 「いくつ」 asks how many; counters change with the object — 人 for people, 本 for long thin things, 枚 for flat things.",
"我是学生。": "I'm a student.",
"谁是老师？": "Who is the teacher?",
"吃面包。": "Eat bread.",
"读书。": "Read a book.",
"七点起床。": "Wake up at seven.",
"去学校。": "Go to school.",
"在图书馆学习。": "Study at the library.",
"坐公交去。": "Go by bus.",
"这是书。": "This is a book.",
"这不是书。": "This isn't a book.",
"每天学日语。": "Study Japanese every day.",
"今天不学习。": "I'm not studying today.",
"昨天看了电影。": "Watched a movie yesterday.",
"昨天没来。": "Didn't come yesterday.",
"请稍等。": "Just a moment, please.",
"请在这里写名字。": "Write your name here, please.",
"这本书很有趣。": "This book is interesting.",
"是安静的房间。": "It's a quiet room.",
"这个多少钱？": "How much is this?",
"请给我三个苹果。": "Three apples, please.",
"“这不是书”应该怎么说？": "How do you say \"this isn't a book\"?",
"“昨天没来”应该说：": "\"Didn't come yesterday\" should be:",
"先完成前一节课，解锁这一课": "Finish the previous lesson to unlock this one",
"先完成大测试": "Finish the final test first",
"先完成本单元的 5 节课": "Finish all 5 lessons in this unit first",
"先通过全部 6 个单元小测": "Pass all six unit tests first",
"学习数据已导出": "Your data has been exported",
"学习计划已生成，开始第 1 课吧": "Your plan is ready — start with lesson 1",
"完成大测试后开放总复习": "Full review unlocks after the final test",
"已连接 Supabase，可以注册或登录了": "Supabase connected — you can sign up or log in now",
"当前浏览器不支持语音朗读": "This browser can't do speech playback",
"旧进度已迁移到 Supabase，本地副本已删除": "Old progress moved to Supabase; the local copy is deleted",
"没有找到旧版本地学习数据": "No old local learning data found",
"没有找到这个本地账户": "No such local account",
"请登录另一个账户": "Please log in with another account",
"迁移没有写入云端，本地数据仍然保留": "Migration didn't reach the cloud — local data is still here",
"还没有足够的单词，先去上几节课": "Not enough words yet — do a few lessons first",
"这个单元已经通过啦": "This unit is already passed",
"难度已更新，下一节课生效": "Level updated — it applies from the next lesson",
"开始总复习": "Start full review",
"约 2 分钟": "about 2 min",
"每轮总复习都会从 6 个单元各抽内容，大测试错题优先。": "Each round pulls from all six units, with final-test mistakes first.",
"复习完成！": "Review complete!",
"至少 8 位": "at least 8 characters",
"答对了！": "Correct!",
"漂亮！": "Nice!",
"就是它！": "That's it!",
"再记一下": "Not quite — remember this",
"正确答案：": "Correct answer: ",
    "听发音，选出它的意思": "Listen and pick the meaning",
    "把词语排成正确的句子": "Put the words in the right order",
    "这个日语是什么意思？": "What does this Japanese mean?",
    "这个词怎么读？": "How do you read this word?",
    "选择正确的日语说法": "Choose the right Japanese",
    "选词填空，补全句子": "Fill the blank to complete the sentence",
    "2–16 个字符，不能有空格": "2–16 characters, no spaces",
    "30 节短课 · 随堂测试 · 单元小测 · 单词卡 · 场景化复习": "30 short lessons · quizzes · unit tests · flashcards · scenario review",
    "30 节课之后，用一次测试检验，再针对错题复习。": "After 30 lessons, take a final test and review what you missed.",
    "Supabase → Project Settings → API：复制 Project URL 与 publishable key（旧界面叫 anon / public）。这里只能放公开钥匙，绝不要填 service_role 或 secret key。": "Supabase → Project Settings → API: copy the Project URL and the publishable key (called anon / public in older dashboards). Only public keys go here — never service_role or a secret key.",
    "Supabase 云端": "Supabase cloud",
    "XP 经验值": "XP",
    "arigatō · 谢谢": "arigatō · thank you",
    "eyJhbGciOi… 或 sb_publishable_…": "eyJhbGciOi… or sb_publishable_…",
    "← 上一张": "← Previous",
    "← 返回上一步": "← Back",
    "一点点积累起来的标记。": "Small marks you collect along the way.",
    "一直保持登录": "Keep me signed in",
    "下一张 →": "Next →",
    "下载当前账户的 JSON 备份。": "Download a JSON backup of this account.",
    "不记录进度": "Progress not recorded",
    "个人中心": "Profile",
    "个单词": " words",
    "中文": "Chinese",
    "主导航": "Main navigation",
    "你主要想在什么场景用日语？": "Where will you use Japanese most?",
    "你好，小明": "Hi, 小明",
    "你现在的日语水平？": "What's your Japanese level?",
    "你的昵称": "Your nickname",
    "值得再看的单词": "Words worth another look",
    "先回学习路径": "Back to the path",
    "先生": "teacher",
    "全部单元": "All units",
    "再测一次": "Take it again",
    "再输入一次": "Type it again",
    "切换界面和释义语言，日语内容不变。": "Switch the interface and meaning language; the Japanese stays the same.",
    "切换账号": "Switch account",
    "创建账户": "Create account",
    "加入复习": "Add to review",
    "单元": "Unit",
    "单元小测": "Unit test",
    "单词": "Words",
    "单词卡": "Flashcards",
    "只填一次": "Fill it once",
    "只看未掌握": "Only not mastered",
    "名前": "name",
    "场景词": "Scenario word",
    "处": " issues",
    "复习": "Review",
    "复习小课": "Review lesson",
    "复习次数": "Review sessions",
    "复习覆盖范围": "What each review covers",
    "大测试与总复习": "Final test & full review",
    "大测试错题": "Final test mistakes",
    "天": " days",
    "学习": "Learn",
    "学习场景": "Scenario",
    "学习次数": "Study sessions",
    "学习路径": "Learning path",
    "学习难度": "Level",
    "学过的单词": "Words learned",
    "学过的单词都会自动收进这里。": "Every word you learn lands here.",
    "完成场景": "Scenarios done",
    "完成课程": "Lessons done",
    "密码": "Password",
    "导出": "Export",
    "导出学习数据": "Export your data",
    "小": "small",
    "小明": "Learner",
    "小明（用它和密码登录，也是页面上显示的名字）": "Learner (use it with your password; it's also the name shown)",
    "已掌握": "Mastered",
    "已掌握单词": "Words mastered",
    "已连接 Supabase：账号与学习进度保存在云端。": "Connected to Supabase: accounts and progress live in the cloud.",
    "底部导航": "Bottom navigation",
    "影响提示多少和每节练习数量，可随时调整。": "Changes how many hints and exercises you get; adjustable anytime.",
    "总复习": "Full review",
    "想一个昵称，它就是你的账号。进度保存到云端。": "Pick a nickname — that's your account. Progress is saved in the cloud.",
    "成就": "Achievements",
    "我的": "Me",
    "我的学习": "My learning",
    "所有学习数据保存在 Supabase 云端。": "All learning data is stored in Supabase.",
    "所有数据都属于当前账户，保存在 Supabase 云端。": "All data belongs to the current account and is stored in Supabase.",
    "把日语学成习惯。": "Make Japanese a daily habit.",
    "把薄弱的地方补上": "Patch up the weak spots",
    "按正确率和最近表现挑出来的。": "Picked by accuracy and recent performance.",
    "新单词": "New word",
    "旅行 · 零基础": "Travel · Beginner",
    "旅行（场景决定附加词汇；更换场景需要重置计划，暂不提供）": "Travel (the scenario adds extra words; changing it would reset your plan, not available yet)",
    "日语小步": "Kotoba",
    "昵称": "Nickname",
    "昵称即账号，不需要邮箱；忘记密码只能重新注册。学习记录写入 Supabase 的 user_progress 表。": "Your nickname is your account — no email needed. If you forget the password you must sign up again. Records go to Supabase's user_progress table.",
    "暂停": "Pause",
    "暂停并退出": "Pause and exit",
    "标记已掌握": "Mark as mastered",
    "检查": "Check",
    "欢迎回来": "Welcome back",
    "每天三分钟，": "Three minutes a day,",
    "注册": "Sign up",
    "注册并开始": "Sign up and start",
    "点击卡片 / 空格翻面": "Tap the card / press space to flip",
    "点击播放 · 可再听一次": "Tap to play · listen again",
    "点选下方词语，按顺序组成句子": "Tap the words below to build the sentence",
    "用昵称和密码登录，不需要邮箱。": "Log in with your nickname and password — no email.",
    "田中": "Tanaka",
    "界面语言": "Interface language",
    "登录": "Log in",
    "登录昵称": "Login nickname",
    "看看单词卡": "See the flashcards",
    "确认密码": "Confirm password",
    "答题正确率": "Accuracy",
    "继续": "Continue",
    "继续学习": "Keep learning",
    "翻卡复习": "Flip to review",
    "翻转卡片": "Flip the card",
    "记住它，等会儿会考到。": "Remember it — you'll be tested on it.",
    "课程完成！": "Lesson complete!",
    "账户": "Account",
    "账户与学习进度保存在 Supabase 云端；本机只缓存登录状态。": "Accounts and progress are saved in Supabase; this device only caches your login.",
    "起步：发音与寒暄 · 点击卡片翻回正面": "Sounds & greetings · tap the card to flip back",
    "输入密码": "Enter password",
    "返回": "Back",
    "返回修改": "Back to edit",
    "这些内容会在复习里优先出现。": "These come up first in review.",
    "进度会自动保存，下次登录继续。": "Progress saves automatically — pick up next time.",
    "连接 Supabase": "Connect Supabase",
    "连接并测试": "Connect and test",
    "连续学习": "Streak",
    "连续学习天数": "Streak days",
    "退出 / 切换账户": "Log out / switch account",
    "退出登录": "Log out",
    "选择对应的日语说法": "Pick the matching Japanese",
    "重做随堂测试": "Retake the quiz",
    "错题": "Mistakes",
    "随堂测试": "Quiz",
    "随堂测试差一点": "Just short on the quiz",
    "题目会换一批": "Questions will change",
    "＿＿": "＿＿",
    "🔊 发音": "🔊 Say it",
    "🔊 听发音": "🔊 Listen",
    "三日连续": "3-day streak",
    "五十词": "Fifty words",
    "六单元全通": "All six units",
    "单元通关": "Unit cleared",
    "参加 30 课综合测试": "Take the 30-lesson final test",
    "学过 50 个单词": "Learn 50 words",
    "完成任意一节课": "Finish any lesson",
    "完成大测试": "Finish the final test",
    "第一课": "First lesson",
    "连续学习 3 天": "Study 3 days in a row",
    "通过一次单元小测": "Pass a unit test",
    "通过全部单元小测": "Pass every unit test",
    "从问候和假名开始，罗马音全程提示，练习以选择为主。": "Starts with greetings and kana, romaji everywhere, mostly multiple choice.",
    "强化听辨、读音和造句，练习更多、节奏更快。": "More listening, reading aloud and sentence building, more practice, faster pace.",
    "有一点基础": "Some basics",
    "能简单交流": "Can chat simply",
    "认识假名，减少罗马音提示，加入读音和造句练习。": "Knows kana, fewer romaji hints, adds reading and sentence building.",
    "零基础": "Beginner",
    "一个人生活、天气、打扫和散步，最贴近每天的表达。": "Living alone, weather, chores and walks — the closest to everyday talk.",
    "从喜欢的动画和角色出发，学更口语、更有情绪的日语。": "Start from anime and characters you love, learn more casual, emotional Japanese.",
    "从拉面店到屋台，用日语点餐、问味道和预约座位。": "From ramen shops to street stalls: order, ask about taste, book seats.",
    "台词 · 声优 · 周边 · 圣地": "Lines · voice actors · merch · anime spots",
    "名片 · 会议 · 报价 · 出差": "Cards · meetings · quotes · trips",
    "商务": "Business",
    "天气 · 家务 · 散步 · 朋友": "Weather · chores · walks · friends",
    "把日语用在下一趟旅行里：车站、旅馆、餐厅和土特产店。": "Use your Japanese on the next trip: stations, inns, restaurants and souvenir shops.",
    "教室、社团、食堂和考试，校园生活里最常用的表达。": "Classrooms, clubs, canteens and exams — the campus basics.",
    "日常": "Daily",
    "校园": "Campus",
    "点餐 · 味道 · 市场 · 预约": "Ordering · taste · markets · booking",
    "美食": "Food",
    "职场里的礼貌表达：名片、会议、拜访客户和写邮件。": "Polite workplace language: cards, meetings, client visits and emails.",
    "课堂 · 社团 · 食堂 · 考试": "Classes · clubs · canteen · exams",
    "问路 · 酒店 · 点餐 · 购物": "Directions · hotels · ordering · shopping",
    "人际与情感": "People & feelings",
    "从第一句问候开始": "Starting with your first greeting",
    "出行与地点": "Getting around",
    "场景实战": "Real scenes",
    "家人、朋友、邀请和心情": "Family, friends, invitations and moods",
    "把 30 节课用到真实对话里": "Put the 30 lessons into real conversation",
    "把一天用日语过一遍": "Live a day in Japanese",
    "时间与日常": "Time & daily life",
    "点单、结账、说味道": "Order, pay, describe taste",
    "购物与餐厅": "Shopping & restaurants",
    "起步：发音与寒暄": "Sounds & greetings",
    "问路、坐车、求助": "Ask the way, ride, ask for help",
    "一天里最常用的寒暄": "The greetings you use every day",
    "买衣服：尺寸、颜色、退货": "Buying clothes: size, colour, returns",
    "介绍家人和朋友": "Introduce family and friends",
    "介绍自己，说出身份": "Introduce yourself and your role",
    "借东西、等待、请求许可": "Borrow, wait, ask permission",
    "发出邀请、接受或拒绝": "Invite, accept or decline",
    "在便利店问支付方式": "Ask about payment at a konbini",
    "在店里指东西、买东西": "Point at things and buy them",
    "换乘、站台、晚点": "Transfers, platforms, delays",
    "旅行中的动作：到达、出发、住宿、拍照": "Travel moves: arrive, leave, stay, take photos",
    "用形容词描述大小、贵贱和味道": "Describe size, price and taste with adjectives",
    "用日语打招呼、道谢和道歉": "Greet, thank and apologise in Japanese",
    "看菜单、点单、结账": "Read the menu, order, pay",
    "礼貌地请求、回应和道歉": "Ask, respond and apologise politely",
    "聊最近、工作、爱好，道别": "Talk about recent life, work, hobbies, then say goodbye",
    "认识常见食物，点数量": "Learn common foods and counts",
    "认识餐桌和家里的常见名词": "Everyday words for the table and home",
    "说交通工具和上下车": "Vehicles, boarding and getting off",
    "说今天、明天和星期": "Today, tomorrow and the weekdays",
    "说出 1 到 5，点东西的数量": "Count 1–5 and order quantities",
    "说出 6 到 10，问多少钱": "Count 6–10 and ask the price",
    "说味道和喜好": "Talk about taste and likes",
    "说开心、难过、累和担心": "Say happy, sad, tired and worried",
    "说方向、远近": "Directions, near and far",
    "说时间和一天的时段": "Tell time and parts of the day",
    "说起床、睡觉、吃、喝、去、看": "Get up, sleep, eat, drink, go, see",
    "迷路、求助、请对方再说一次": "Get lost, ask for help, ask them to repeat",
    "酒店入住、退房、房间设施": "Hotel check-in, check-out, room details",
    "问地点在哪里": "Ask where a place is",
    "listen": "listen",
    "一": "one",
    "一个": "one (piece)",
    "一起": "together",
    "七": "seven",
    "三": "three",
    "上司": "boss",
    "上映": "screening",
    "下车": "get off",
    "不可以做…": "must not do…",
    "不好意思／对不起": "sorry / excuse me",
    "不擅长／不喜欢": "not good at / don't like",
    "不／不是": "no / not",
    "两个人": "two people",
    "乘坐": "ride",
    "九": "nine",
    "买": "buy",
    "二": "two",
    "五": "five",
    "今天": "today",
    "会议": "meeting",
    "住宿": "lodging",
    "体育馆": "gymnasium",
    "作业": "homework",
    "你": "you",
    "你好": "hello",
    "使用": "use",
    "便利店": "convenience store",
    "便宜的": "cheap",
    "借入": "borrow",
    "借出": "lend",
    "免税": "duty-free",
    "入住": "check in",
    "全部": "all",
    "八": "eight",
    "公交": "bus",
    "公司": "company",
    "公园": "park",
    "六": "six",
    "再一次": "once more",
    "再来一碗": "one more bowl",
    "再见": "goodbye",
    "再／又": "again",
    "几号站台": "which platform",
    "出发": "depart",
    "出差": "business trip",
    "出租车": "taxi",
    "分": "minute",
    "到达": "arrive",
    "前": "before / front",
    "动漫": "anime",
    "医院": "hospital",
    "十": "ten",
    "午饭": "lunch",
    "半": "half",
    "卖完了": "sold out",
    "卡": "card",
    "厕所": "toilet",
    "厨房": "kitchen",
    "去": "go",
    "去吧": "let's go",
    "取消": "cancel",
    "可以做…": "may do…",
    "右": "right",
    "吃": "eat",
    "合同": "contract",
    "同事": "colleague",
    "名字": "name",
    "名片": "business card",
    "后": "after / behind",
    "周末": "weekend",
    "周边": "merch",
    "味道": "taste",
    "咖啡": "coffee",
    "咖喱": "curry",
    "哥哥": "older brother",
    "啤酒": "beer",
    "喜欢": "like",
    "喝": "drink",
    "四": "four",
    "图书馆": "library",
    "圣地": "holy spot",
    "地图": "map",
    "声优": "voice actor",
    "多少钱": "how much",
    "多谢款待": "thanks for the meal",
    "多谢／你好（随意）": "thanks / hi (casual)",
    "大的": "big",
    "天妇罗": "tempura",
    "天气": "weather",
    "套餐": "set meal",
    "女朋友": "girlfriend",
    "好吃的": "tasty",
    "姐姐": "older sister",
    "学弟／学妹": "junior student",
    "学校": "school",
    "学生": "student",
    "学长／学姐": "senior student",
    "客户／合作方": "client / partner",
    "家": "home",
    "家人": "family",
    "对不起": "sorry",
    "寿司": "sushi",
    "小卖部": "school shop",
    "小的": "small",
    "小票": "receipt",
    "尺寸": "size",
    "展览会": "exhibition",
    "工作": "work",
    "左": "left",
    "市场": "market",
    "帮助": "help",
    "应援": "support",
    "店": "shop",
    "座位": "seat",
    "开心": "happy",
    "当然": "of course",
    "快乐": "happy",
    "急行": "express",
    "感想": "impressions",
    "慢慢地": "slowly",
    "我": "I",
    "我出门了": "I'm off",
    "我回来了": "I'm home",
    "我开动了": "let's eat",
    "截止日期": "deadline",
    "房间": "room",
    "打包／带走": "takeaway",
    "打扫": "clean",
    "护照": "passport",
    "报价": "quote",
    "担心": "worry",
    "拉面": "ramen",
    "拍（照）": "take (photos)",
    "拜托了": "please",
    "拜访": "visit",
    "挑食": "picky",
    "换乘": "transfer",
    "换钱": "change money",
    "推荐": "recommend",
    "搬家": "move house",
    "播出": "airing",
    "收银台": "cashier",
    "教室": "classroom",
    "散步": "walk",
    "料理": "cooking",
    "旅行": "travel",
    "旅行团": "tour group",
    "无线网络": "wi-fi",
    "日元": "yen",
    "日式旅馆": "ryokan",
    "早上": "morning",
    "早上好": "Good morning",
    "早餐": "breakfast",
    "早饭": "breakfast",
    "明天": "tomorrow",
    "明白": "understand",
    "星期一": "Monday",
    "昨天": "yesterday",
    "是（礼貌体）": "to be (polite)",
    "是／好的": "yes / okay",
    "晚上": "evening / night",
    "晚上好": "good evening",
    "晚安": "good night",
    "晚点": "delay",
    "景点": "sight",
    "最新一集": "latest episode",
    "最近": "recently",
    "有空": "free (time)",
    "朋友": "friend",
    "本命／推的偶像": "favourite idol",
    "机场": "airport",
    "母亲": "mother",
    "每天": "every day",
    "每站停车": "stops at every station",
    "毕业": "graduate",
    "水": "water",
    "水（礼貌说法）": "water (polite)",
    "没关系": "no problem",
    "洗衣服": "do laundry",
    "温泉": "hot spring",
    "满座": "full (seats)",
    "点单": "order",
    "点（钟点）": "o'clock",
    "热的": "hot",
    "照片": "photo",
    "爱好": "hobby",
    "父亲": "father",
    "特产": "souvenir",
    "独居生活": "living alone",
    "现在": "now",
    "现金": "cash",
    "甜的": "sweet",
    "电影": "movie",
    "电车": "train",
    "男朋友": "boyfriend",
    "盘子": "plate",
    "直走": "go straight",
    "看": "see",
    "睡觉": "sleep",
    "社团活动": "club activity",
    "等": "wait",
    "等待时间": "waiting time",
    "筷子": "chopsticks",
    "米饭／饭": "rice / meal",
    "精神好": "energetic",
    "累了": "tired",
    "结账": "pay",
    "老师": "teacher",
    "考试": "exam",
    "苦的": "bitter",
    "茶": "tea",
    "菜单": "menu",
    "行李": "luggage",
    "袋子": "bag",
    "观光": "sightseeing",
    "计划": "plan",
    "试穿": "try on",
    "请": "please",
    "请给我": "please give me",
    "课": "lesson",
    "谢谢": "thank you",
    "贵的／高的": "expensive / tall",
    "资料": "documents",
    "起床": "get up",
    "路边摊": "street stall",
    "车票": "ticket",
    "车站": "station",
    "辛苦了": "good work",
    "辣的": "spicy",
    "近的": "near",
    "这个": "this",
    "迷路": "get lost",
    "退房": "check out",
    "退货": "return goods",
    "邀请": "invite",
    "那个": "that",
    "酒店": "hotel",
    "钥匙": "key",
    "附近／邻居": "nearby / neighbour",
    "限定": "limited",
    "难过": "sad",
    "雨": "rain",
    "非常": "very",
    "面包": "bread",
    "音乐": "music",
    "预约": "reservation",
    "颜色": "colour",
    "食堂": "canteen",
    "食欲": "appetite",
    "一起拍照吧。": "Let's take a photo together.",
    "下个月搬家。": "I'm moving next month.",
    "下周出差。": "I'm on a business trip next week.",
    "下次再见吧。": "See you next time.",
    "今天下雨。": "It's raining today.",
    "今天也辛苦了。": "Good work today too.",
    "今天非常开心。": "I'm really happy today.",
    "会议从三点开始。": "The meeting starts at three.",
    "作业很多。": "There's a lot of homework.",
    "你看最新一集了吗？": "Did you see the latest episode?",
    "初次见面，我是公司的田中。": "Nice to meet you, I'm Tanaka from the company.",
    "初次见面，我是田中。": "Nice to meet you, I'm Tanaka.",
    "到车站怎么走？": "How do I get to the station?",
    "可以拍照吗？": "May I take photos?",
    "可以用卡支付吗？": "Can I pay by card?",
    "可以试穿吗？": "Can I try it on?",
    "吃早饭。": "I eat breakfast.",
    "吃早饭了吗？": "Did you have breakfast?",
    "合同截止日期是明天。": "The contract deadline is tomorrow.",
    "向上司汇报。": "I report to my boss.",
    "和女朋友看电影。": "I watch a movie with my girlfriend.",
    "图书馆很安静。": "The library is quiet.",
    "在公园散步。": "I walk in the park.",
    "在家喝咖啡。": "I drink coffee at home.",
    "在市场买东西。": "I shop at the market.",
    "在食堂吃午饭。": "I have lunch in the canteen.",
    "坐电车。": "I take the train.",
    "想预约两个人的座位。": "I'd like to book a table for two.",
    "我为推的偶像应援。": "I support my favourite idol.",
    "我买了限定周边。": "I bought limited merch.",
    "我喜欢甜的东西。": "I like sweet things.",
    "我喜欢辣的。": "I like spicy food.",
    "我喜欢这部动漫。": "I like this anime.",
    "我想买特产。": "I want to buy souvenirs.",
    "我想去巡圣地。": "I want to visit the anime spots.",
    "我把报价发过去。": "I'll send the quote.",
    "我是学生。": "I'm a student.",
    "我是来旅游的。": "I'm here as a tourist.",
    "打扫房间。": "I clean the room.",
    "找学长商量。": "I'll ask my senior for advice.",
    "早上好，教室见。": "Morning — see you in class.",
    "明天早上出发。": "I leave tomorrow morning.",
    "明天是星期一。": "Tomorrow is Monday.",
    "有什么推荐？": "What do you recommend?",
    "满座了，正在等位。": "It's full, we're waiting.",
    "独居生活很不容易。": "Living alone is tough.",
    "现在是七点。": "It's seven o'clock.",
    "考试结束了。": "The exam is over.",
    "要一起去吗？": "Want to come along?",
    "请借我一支笔。": "Please lend me a pen.",
    "请再说一次。": "Please say that again.",
    "请在涩谷换乘。": "Please transfer at Shibuya.",
    "请直走。": "Go straight, please.",
    "请给我一杯咖啡。": "A coffee, please.",
    "请给我三个苹果。": "Three apples, please.",
    "请给我两个寿司。": "Two sushi, please.",
    "请给我筷子。": "Chopsticks, please.",
    "请给我这个。": "This one, please.",
    "请说说你的感想。": "Tell me what you thought.",
    "车站在哪里？": "Where is the station?",
    "这个可以免税吗？": "Is this duty-free?",
    "这个多少钱？": "How much is this?",
    "这个蛋糕很好吃。": "This cake is delicious.",
    "这是我的朋友。": "This is my friend.",
    "这道菜很好吃。": "This dish is delicious.",
    "麻烦办理入住。": "I'd like to check in.",
    "餐厅预约、座位、打包": "Book a table, seats, takeaway",
    "场景决定附加词汇；更换场景需要重置计划，暂不提供": "the scenario decides the extra words; switching it would reset the plan, not available yet",
    "用它和密码登录，也是页面上显示的名字": "use it with your password — it is also the name shown on screen",
    "30 节课 / 6 次单元小测 / 1 次大测试 / 总复习": "30 lessons / 6 unit tests / 1 final test / full review",
    "本次可以接着学，关掉页面就重来": "you can carry on in this session; closing the page starts over",
    "点击卡片翻回正面": "tap the card to flip back",
    "已加入重点复习": "added to priority review",
    "已标记掌握": "marked as mastered",
    "未选择场景": "no scenario yet",
    "未选择难度": "no level yet",
    "未选择": "not set",
    "学习者": "learner"
  },
  fr: {
"A は B です ／ だれ が …": "A は B です ／ qui が …",
"名词 を 动词": "nom を verbe",
"时间 に ／ 地点 に 行く": "temps に ／ lieu に 行く",
"地点 で 动词 ／ 工具 で 动词": "lieu で verbe ／ outil で verbe",
"名词 です ／ 名词 じゃありません": "nom です ／ nom じゃありません",
"动词 ます ／ 动词 ません": "verbe ます ／ verbe ません",
"动词 ました ／ 动词 ませんでした": "verbe ました ／ verbe ませんでした",
"动词 て形 ＋ ください": "verbe forme て ＋ ください",
"い形容词 名词 ／ な形容词 な 名词": "adj. en い + nom ／ adj. en な + な + nom",
"いくら ／ いくつ ／ 数词 ＋ 量词": "いくら ／ いくつ ／ nombre ＋ classificateur",
"场景": "Situations du quotidien",
"基础": "Bases",
"句型复习": "Révision des structures",
"疑问词与量词": "Mots interrogatifs et classificateurs",
"い形容词 ／ な形容词": "Adjectifs en い / en な",
"で：地点与手段": "で : lieu et moyen",
"に：时间与去处": "に : temps et destination",
"を：动作的对象": "を : objet de l'action",
"て形 ＋ ください": "Forme て + ください",
"为你生成的 30 节学习计划": "Ton programme de 30 leçons",
"场景词汇和例句会被编进 30 节课，练习也会围绕它展开。": "Les situations, le vocabulaire et les exemples sont répartis dans les 30 leçons, et les exercices s'appuient dessus.",
"开始第 1 课": "Commencer la leçon 1",
"难度只影响提示和练习形式，30 节课的结构不变。": "La difficulté ne change que les indices et le type d'exercices ; la structure des 30 leçons reste la même.",
"语法": "Grammaire",
"语法课": "Leçons de grammaire",
"助词、时态和句型，单独练一遍。": "Particules, temps et structures : à travailler un point à la fois.",
"语法点": "Point de grammaire",
"看完例句，下面用题目练一遍。": "Lis les exemples, puis essaie les questions.",
"语法课完成！": "Leçon de grammaire terminée !",
"又练了一遍": "Encore travaillé",
"继续学": "Continuer",
"回到学习路径": "Retour au parcours",
"开始": "Commencer",
"再练一次": "Refaire",
"假名对应的汉字是哪一个？": "Quel kanji correspond à ces kana ?",
"这句话是什么意思？": "Que veut dire cette phrase ?",
"这句话的日语怎么说？": "Comment dit-on cela en japonais ?",
"听发音，选出正确的日语写法": "Écoute et choisis la bonne écriture japonaise",
"选出正确的助词": "Choisis la bonne particule",
"「は」把已经知道的话题提到前面；「が」指出“是谁、是什么”的新信息，常用来回答疑问词。": "« は » place un thème déjà connu ; « が » introduit l'information nouvelle (qui, quoi) et répond souvent à un mot interrogatif.",
"「を」放在动词前面，表示动作直接作用的对象，比如“吃什么、读什么”。": "« を » se place juste devant le verbe et marque l'objet de l'action : ce qu'on mange, ce qu'on lit.",
"「に」标记时间点，也标记去的地方、动作的对象。": "« に » marque un moment précis, ainsi que le lieu où l'on va ou le destinataire de l'action.",
"「で」表示动作发生的地点，也表示使用的工具或交通手段。": "« で » marque le lieu où se déroule l'action, ou l'outil ou le transport utilisé.",
"名词句：肯定用「です」，否定用「じゃありません」，过去用「でした」。": "Phrases nominales : « です » à l'affirmatif, « じゃありません » au négatif, « でした » au passé.",
"动词礼貌体：现在和将来的肯定用「ます」，否定用「ません」。": "Verbes polis : « ます » au présent et futur affirmatif, « ません » au négatif.",
"讲过去：肯定用「ました」，否定用「ませんでした」。": "Passé : « ました » à l'affirmatif, « ませんでした » au négatif.",
"「て形 + ください」用来请对方做某事，是最常用的请求句型。": "« forme て + ください » est la façon habituelle de demander quelque chose à quelqu'un.",
"い形容词直接接名词；な形容词要先加「な」再接名词，修饰动词时用「に」。": "Les adjectifs en い se placent directement devant le nom ; les adjectifs en な prennent « な » devant un nom et « に » devant un verbe.",
"「いくら」问价格，「いくつ」问个数；量词跟着物品变：人用「人」，细长物用「本」，扁平物用「枚」。": "« いくら » demande le prix, « いくつ » la quantité ; le classificateur change selon l'objet — 人 pour les personnes, 本 pour les objets longs, 枚 pour les objets plats.",
"我是学生。": "Je suis étudiant.",
"谁是老师？": "Qui est le professeur ?",
"吃面包。": "Manger du pain.",
"读书。": "Lire un livre.",
"七点起床。": "Se lever à sept heures.",
"去学校。": "Aller à l'école.",
"在图书馆学习。": "Étudier à la bibliothèque.",
"坐公交去。": "Y aller en bus.",
"这是书。": "C'est un livre.",
"这不是书。": "Ce n'est pas un livre.",
"每天学日语。": "Étudier le japonais tous les jours.",
"今天不学习。": "Je n'étudie pas aujourd'hui.",
"昨天看了电影。": "J'ai vu un film hier.",
"昨天没来。": "Je ne suis pas venu hier.",
"请稍等。": "Un instant, s'il vous plaît.",
"请在这里写名字。": "Écrivez votre nom ici, s'il vous plaît.",
"这本书很有趣。": "Ce livre est intéressant.",
"是安静的房间。": "C'est une chambre calme.",
"这个多少钱？": "Combien ça coûte ?",
"请给我三个苹果。": "Trois pommes, s'il vous plaît.",
"“这不是书”应该怎么说？": "Comment dit-on « ce n'est pas un livre » ?",
"“昨天没来”应该说：": "« Je ne suis pas venu hier » se dit :",
"先完成前一节课，解锁这一课": "Termine d'abord la leçon précédente pour débloquer celle-ci",
"先完成大测试": "Termine d'abord le test final",
"先完成本单元的 5 节课": "Termine d'abord les 5 leçons de cette unité",
"先通过全部 6 个单元小测": "Réussis d'abord les six tests d'unité",
"学习数据已导出": "Données exportées",
"学习计划已生成，开始第 1 课吧": "Ton plan est prêt — commence par la leçon 1",
"完成大测试后开放总复习": "La révision complète s'ouvre après le test final",
"已连接 Supabase，可以注册或登录了": "Supabase connecté — tu peux t'inscrire ou te connecter",
"当前浏览器不支持语音朗读": "Ce navigateur ne gère pas la synthèse vocale",
"旧进度已迁移到 Supabase，本地副本已删除": "Ancienne progression migrée vers Supabase ; la copie locale est supprimée",
"没有找到旧版本地学习数据": "Aucune ancienne progression locale trouvée",
"没有找到这个本地账户": "Compte local introuvable",
"请登录另一个账户": "Connecte-toi avec un autre compte",
"迁移没有写入云端，本地数据仍然保留": "La migration n'a pas atteint le cloud — les données locales restent",
"还没有足够的单词，先去上几节课": "Pas encore assez de mots — fais quelques leçons",
"这个单元已经通过啦": "Cette unité est déjà validée",
"难度已更新，下一节课生效": "Niveau mis à jour — à partir de la prochaine leçon",
"开始总复习": "Lancer la révision",
"约 2 分钟": "environ 2 min",
"每轮总复习都会从 6 个单元各抽内容，大测试错题优先。": "Chaque révision pioche dans les six unités, en priorité les erreurs du test final.",
"复习完成！": "Révision terminée !",
"至少 8 位": "au moins 8 caractères",
"答对了！": "Bonne réponse !",
"漂亮！": "Bien joué !",
"就是它！": "C'est ça !",
"再记一下": "Pas tout à fait — retiens bien",
"正确答案：": "Bonne réponse : ",
    "听发音，选出它的意思": "Écoutez et choisissez le sens",
    "把词语排成正确的句子": "Remettez les mots dans le bon ordre",
    "这个日语是什么意思？": "Que signifie ce mot japonais ?",
    "这个词怎么读？": "Comment se lit ce mot ?",
    "选择正确的日语说法": "Choisissez la bonne expression japonaise",
    "选词填空，补全句子": "Complétez la phrase avec le bon mot",
    "2–16 个字符，不能有空格": "2 à 16 caractères, sans espaces",
    "30 节短课 · 随堂测试 · 单元小测 · 单词卡 · 场景化复习": "30 leçons courtes · quiz · tests d'unité · cartes mémo · révision par thème",
    "30 节课之后，用一次测试检验，再针对错题复习。": "Après les 30 leçons, un test final puis une révision ciblée des erreurs.",
    "Supabase → Project Settings → API：复制 Project URL 与 publishable key（旧界面叫 anon / public）。这里只能放公开钥匙，绝不要填 service_role 或 secret key。": "Supabase → Project Settings → API : copiez l'URL du projet et la clé publishable (appelée anon / public dans l'ancienne interface). Mettez uniquement une clé publique, jamais service_role ni secret.",
    "Supabase 云端": "Cloud Supabase",
    "XP 经验值": "XP",
    "arigatō · 谢谢": "arigatō · merci",
    "eyJhbGciOi… 或 sb_publishable_…": "eyJhbGciOi… ou sb_publishable_…",
    "← 上一张": "← Précédente",
    "← 返回上一步": "← Retour",
    "一点点积累起来的标记。": "De petites marques accumulées au fil du temps.",
    "一直保持登录": "Rester connecté",
    "下一张 →": "Suivante →",
    "下载当前账户的 JSON 备份。": "Télécharger une sauvegarde JSON de ce compte.",
    "不记录进度": "Progression non enregistrée",
    "个人中心": "Profil",
    "个单词": "mots",
    "中文": "Chinois",
    "主导航": "Navigation principale",
    "你主要想在什么场景用日语？": "Dans quelles situations utiliserez-vous le japonais ?",
    "你好，小明": "Bonjour, 小明",
    "你现在的日语水平？": "Quel est votre niveau de japonais ?",
    "你的昵称": "Votre pseudo",
    "值得再看的单词": "Mots à revoir",
    "先回学习路径": "Retour au parcours",
    "先生": "professeur",
    "全部单元": "Toutes les unités",
    "再测一次": "Refaire le test",
    "再输入一次": "Retapez-le",
    "切换界面和释义语言，日语内容不变。": "Changez la langue de l'interface et des traductions, le japonais reste identique.",
    "切换账号": "Changer de compte",
    "创建账户": "Créer un compte",
    "加入复习": "Ajouter à la révision",
    "单元": "Unité",
    "单元小测": "Test d'unité",
    "单词": "Mots",
    "单词卡": "Cartes mémo",
    "只填一次": "À remplir une fois",
    "只看未掌握": "Seulement non maîtrisés",
    "名前": "nom",
    "场景词": "Mot du thème",
    "处": "points",
    "复习": "Révision",
    "复习小课": "Leçon de révision",
    "复习次数": "Sessions de révision",
    "复习覆盖范围": "Ce que couvre la révision",
    "大测试与总复习": "Test final et révision générale",
    "大测试错题": "Erreurs du test final",
    "天": "jours",
    "学习": "Apprendre",
    "学习场景": "Thème",
    "学习次数": "Sessions",
    "学习路径": "Parcours",
    "学习难度": "Difficulté",
    "学过的单词": "Mots appris",
    "学过的单词都会自动收进这里。": "Chaque mot appris arrive ici automatiquement.",
    "完成场景": "Thèmes terminés",
    "完成课程": "Leçons terminées",
    "密码": "Mot de passe",
    "导出": "Exporter",
    "导出学习数据": "Exporter les données",
    "小": "petit",
    "小明": "Apprenant",
    "小明（用它和密码登录，也是页面上显示的名字）": "Apprenant (à utiliser avec le mot de passe, c'est aussi le nom affiché)",
    "已掌握": "Maîtrisés",
    "已掌握单词": "Mots maîtrisés",
    "已连接 Supabase：账号与学习进度保存在云端。": "Supabase connecté : comptes et progression dans le cloud.",
    "底部导航": "Navigation du bas",
    "影响提示多少和每节练习数量，可随时调整。": "Modifie le nombre d'indices et d'exercices, réglable à tout moment.",
    "总复习": "Révision générale",
    "想一个昵称，它就是你的账号。进度保存到云端。": "Choisissez un pseudo, c'est votre compte. La progression est sauvegardée dans le cloud.",
    "成就": "Succès",
    "我的": "Moi",
    "我的学习": "Mon apprentissage",
    "所有学习数据保存在 Supabase 云端。": "Toutes les données sont stockées dans Supabase.",
    "所有数据都属于当前账户，保存在 Supabase 云端。": "Toutes les données appartiennent à ce compte et sont stockées dans Supabase.",
    "把日语学成习惯。": "Faites du japonais une habitude.",
    "把薄弱的地方补上": "Renforcez les points faibles",
    "按正确率和最近表现挑出来的。": "Sélectionnés selon la précision et les résultats récents.",
    "新单词": "Nouveau mot",
    "旅行 · 零基础": "Voyage · Débutant",
    "旅行（场景决定附加词汇；更换场景需要重置计划，暂不提供）": "Voyage (le thème ajoute des mots ; en changer réinitialiserait le plan, pas encore disponible)",
    "日语小步": "Kotoba",
    "昵称": "Pseudo",
    "昵称即账号，不需要邮箱；忘记密码只能重新注册。学习记录写入 Supabase 的 user_progress 表。": "Le pseudo est votre compte, sans e-mail. Mot de passe oublié = nouveau compte. Les données vont dans la table user_progress de Supabase.",
    "暂停": "Pause",
    "暂停并退出": "Pause et sortie",
    "标记已掌握": "Marquer comme maîtrisé",
    "检查": "Vérifier",
    "欢迎回来": "Bon retour",
    "每天三分钟，": "Trois minutes par jour,",
    "注册": "S'inscrire",
    "注册并开始": "S'inscrire et commencer",
    "点击卡片 / 空格翻面": "Touchez la carte / espace pour retourner",
    "点击播放 · 可再听一次": "Appuyez pour écouter · à réécouter",
    "点选下方词语，按顺序组成句子": "Touchez les mots ci-dessous pour former la phrase",
    "用昵称和密码登录，不需要邮箱。": "Connectez-vous avec pseudo et mot de passe, sans e-mail.",
    "田中": "Tanaka",
    "界面语言": "Langue de l'interface",
    "登录": "Se connecter",
    "登录昵称": "Pseudo",
    "看看单词卡": "Voir les cartes mémo",
    "确认密码": "Confirmez le mot de passe",
    "答题正确率": "Précision",
    "继续": "Continuer",
    "继续学习": "Continuer",
    "翻卡复习": "Retourner pour réviser",
    "翻转卡片": "Retourner la carte",
    "记住它，等会儿会考到。": "Retenez-le, il sera testé.",
    "课程完成！": "Leçon terminée !",
    "账户": "Compte",
    "账户与学习进度保存在 Supabase 云端；本机只缓存登录状态。": "Comptes et progression dans Supabase ; l'appareil ne garde que la session.",
    "起步：发音与寒暄 · 点击卡片翻回正面": "Sonorités et salutations · touchez la carte pour revenir",
    "输入密码": "Mot de passe",
    "返回": "Retour",
    "返回修改": "Retour pour modifier",
    "这些内容会在复习里优先出现。": "Ces éléments reviennent en priorité dans la révision.",
    "进度会自动保存，下次登录继续。": "La progression est enregistrée automatiquement, on reprend à la prochaine connexion.",
    "连接 Supabase": "Connecter Supabase",
    "连接并测试": "Connecter et tester",
    "连续学习": "Serie",
    "连续学习天数": "Jours d'affilée",
    "退出 / 切换账户": "Se déconnecter / changer de compte",
    "退出登录": "Se déconnecter",
    "选择对应的日语说法": "Choisissez la traduction japonaise",
    "重做随堂测试": "Refaire le quiz",
    "错题": "Erreurs",
    "随堂测试": "Quiz",
    "随堂测试差一点": "Quiz presque réussi",
    "题目会换一批": "Les questions changeront",
    "＿＿": "＿＿",
    "🔊 发音": "🔊 Prononcer",
    "🔊 听发音": "🔊 Écouter",
    "三日连续": "3 jours d'affilée",
    "五十词": "50 mots",
    "六单元全通": "Les six unités",
    "单元通关": "Unité validée",
    "参加 30 课综合测试": "Passer le test final des 30 leçons",
    "学过 50 个单词": "Apprendre 50 mots",
    "完成任意一节课": "Terminer une leçon",
    "完成大测试": "Terminer le test final",
    "第一课": "Première leçon",
    "连续学习 3 天": "3 jours d'affilée",
    "通过一次单元小测": "Réussir un test d'unité",
    "通过全部单元小测": "Réussir tous les tests",
    "从问候和假名开始，罗马音全程提示，练习以选择为主。": "On commence par salutations et kana, romaji partout, surtout des QCM.",
    "强化听辨、读音和造句，练习更多、节奏更快。": "Plus d'écoute, de lecture et de construction, plus d'exercices et un rythme plus rapide.",
    "有一点基础": "Quelques bases",
    "能简单交流": "Conversation simple",
    "认识假名，减少罗马音提示，加入读音和造句练习。": "Connaît les kana, moins de romaji, lecture et construction de phrases.",
    "零基础": "Débutant",
    "一个人生活、天气、打扫和散步，最贴近每天的表达。": "Vivre seul, la météo, le ménage et les balades : le plus proche du quotidien.",
    "从喜欢的动画和角色出发，学更口语、更有情绪的日语。": "Partez des animés et personnages aimés, pour un japonais plus familier et expressif.",
    "从拉面店到屋台，用日语点餐、问味道和预约座位。": "Du restaurant de ramen aux étals de rue : commander, demander le goût, réserver.",
    "台词 · 声优 · 周边 · 圣地": "Répliques · doubleurs · goodies · lieux cultes",
    "名片 · 会议 · 报价 · 出差": "Carte · réunions · devis · déplacements",
    "商务": "Affaires",
    "天气 · 家务 · 散步 · 朋友": "Météo · tâches · balades · amis",
    "把日语用在下一趟旅行里：车站、旅馆、餐厅和土特产店。": "Utilisez le japonais en voyage : gares, auberges, restaurants et boutiques.",
    "教室、社团、食堂和考试，校园生活里最常用的表达。": "Classes, clubs, cantine et examens : l'essentiel du campus.",
    "日常": "Quotidien",
    "校园": "Campus",
    "点餐 · 味道 · 市场 · 预约": "Commander · goût · marchés · réservation",
    "美食": "Food",
    "职场里的礼貌表达：名片、会议、拜访客户和写邮件。": "Politesse au travail : cartes, réunions, visites clients et e-mails.",
    "课堂 · 社团 · 食堂 · 考试": "Cours · clubs · cantine · examens",
    "问路 · 酒店 · 点餐 · 购物": "Orientation · hôtel · commander · achats",
    "人际与情感": "Relations et émotions",
    "从第一句问候开始": "À partir du premier bonjour",
    "出行与地点": "Se déplacer",
    "场景实战": "En situation",
    "家人、朋友、邀请和心情": "Famille, amis, invitations et humeurs",
    "把 30 节课用到真实对话里": "Utiliser les 30 leçons en vrai",
    "把一天用日语过一遍": "Une journée en japonais",
    "时间与日常": "Temps et quotidien",
    "点单、结账、说味道": "Commander, payer, décrire le goût",
    "购物与餐厅": "Achats et restaurants",
    "起步：发音与寒暄": "Sonorités et salutations",
    "问路、坐车、求助": "Demander son chemin, prendre le bus, demander de l'aide",
    "一天里最常用的寒暄": "Les salutations du quotidien",
    "买衣服：尺寸、颜色、退货": "Acheter des vêtements : taille, couleur, retour",
    "介绍家人和朋友": "Présenter famille et amis",
    "介绍自己，说出身份": "Se présenter et dire son rôle",
    "借东西、等待、请求许可": "Emprunter, attendre, demander la permission",
    "发出邀请、接受或拒绝": "Inviter, accepter ou refuser",
    "在便利店问支付方式": "Demander le paiement en supérette",
    "在店里指东西、买东西": "Montrer et acheter en magasin",
    "换乘、站台、晚点": "Changements, quais, retards",
    "旅行中的动作：到达、出发、住宿、拍照": "Gestes du voyage : arriver, partir, loger, photographier",
    "用形容词描述大小、贵贱和味道": "Décrire taille, prix et goût avec des adjectifs",
    "用日语打招呼、道谢和道歉": "Saluer, remercier et s'excuser en japonais",
    "看菜单、点单、结账": "Lire le menu, commander, payer",
    "礼貌地请求、回应和道歉": "Demander, répondre et s'excuser avec politesse",
    "聊最近、工作、爱好，道别": "Parler du quotidien, du travail, des loisirs, puis dire au revoir",
    "认识常见食物，点数量": "Connaître les aliments courants et les quantités",
    "认识餐桌和家里的常见名词": "Mots du repas et de la maison",
    "说交通工具和上下车": "Transports, monter et descendre",
    "说今天、明天和星期": "Hier, demain et les jours",
    "说出 1 到 5，点东西的数量": "Compter de 1 à 5 et commander",
    "说出 6 到 10，问多少钱": "Compter de 6 à 10 et demander le prix",
    "说味道和喜好": "Parler du goût et des préférences",
    "说开心、难过、累和担心": "Dire joie, tristesse, fatigue et inquiétude",
    "说方向、远近": "Directions, près et loin",
    "说时间和一天的时段": "Dire l'heure et les moments",
    "说起床、睡觉、吃、喝、去、看": "Se lever, dormir, manger, boire, aller, voir",
    "迷路、求助、请对方再说一次": "Se perdre, demander de l'aide, faire répéter",
    "酒店入住、退房、房间设施": "Arrivée, départ et équipements",
    "问地点在哪里": "Demander où se trouve un lieu",
    "listen": "écouter",
    "一": "un",
    "一个": "un (objet)",
    "一起": "ensemble",
    "七": "sept",
    "三": "trois",
    "上司": "supérieur",
    "上映": "projection",
    "下车": "descendre",
    "不可以做…": "ne pas pouvoir faire…",
    "不好意思／对不起": "pardon / désolé",
    "不擅长／不喜欢": "pas doué / ne pas aimer",
    "不／不是": "non / pas",
    "两个人": "deux personnes",
    "乘坐": "prendre",
    "九": "neuf",
    "买": "acheter",
    "二": "deux",
    "五": "cinq",
    "今天": "aujourd'hui",
    "会议": "réunion",
    "住宿": "hébergement",
    "体育馆": "gymnase",
    "作业": "devoirs",
    "你": "tu",
    "你好": "bonjour",
    "使用": "utiliser",
    "便利店": "supérette",
    "便宜的": "bon marché",
    "借入": "emprunter",
    "借出": "prêter",
    "免税": "détaxe",
    "入住": "arrivée",
    "全部": "tout",
    "八": "huit",
    "公交": "bus",
    "公司": "entreprise",
    "公园": "parc",
    "六": "six",
    "再一次": "encore une fois",
    "再来一碗": "un autre bol",
    "再见": "au revoir",
    "再／又": "encore",
    "几号站台": "quel quai",
    "出发": "départ",
    "出差": "déplacement",
    "出租车": "taxi",
    "分": "minute",
    "到达": "arriver",
    "前": "avant",
    "动漫": "animé",
    "医院": "hôpital",
    "十": "dix",
    "午饭": "déjeuner",
    "半": "demi",
    "卖完了": "épuisé",
    "卡": "carte",
    "厕所": "toilettes",
    "厨房": "cuisine",
    "去": "aller",
    "去吧": "allons-y",
    "取消": "annuler",
    "可以做…": "pouvoir faire…",
    "右": "droite",
    "吃": "manger",
    "合同": "contrat",
    "同事": "collègue",
    "名字": "nom",
    "名片": "carte de visite",
    "后": "après",
    "周末": "week-end",
    "周边": "goodies",
    "味道": "goût",
    "咖啡": "café",
    "咖喱": "curry",
    "哥哥": "grand frère",
    "啤酒": "bière",
    "喜欢": "aimer",
    "喝": "boire",
    "四": "quatre",
    "图书馆": "bibliothèque",
    "圣地": "lieu culte",
    "地图": "carte",
    "声优": "comédien de doublage",
    "多少钱": "combien",
    "多谢款待": "merci pour le repas",
    "多谢／你好（随意）": "merci / salut (familier)",
    "大的": "grand",
    "天妇罗": "tempura",
    "天气": "météo",
    "套餐": "formule",
    "女朋友": "copine",
    "好吃的": "délicieux",
    "姐姐": "grande sœur",
    "学弟／学妹": "cadet",
    "学校": "école",
    "学生": "étudiant",
    "学长／学姐": "aîné",
    "客户／合作方": "client / partenaire",
    "家": "maison",
    "家人": "famille",
    "对不起": "pardon",
    "寿司": "sushi",
    "小卖部": "petite boutique",
    "小的": "petit",
    "小票": "ticket de caisse",
    "尺寸": "taille",
    "展览会": "exposition",
    "工作": "travail",
    "左": "gauche",
    "市场": "marché",
    "帮助": "aide",
    "应援": "soutien",
    "店": "magasin",
    "座位": "place",
    "开心": "content",
    "当然": "bien sûr",
    "快乐": "joyeux",
    "急行": "express",
    "感想": "impression",
    "慢慢地": "doucement",
    "我": "je",
    "我出门了": "je pars",
    "我回来了": "je suis rentré",
    "我开动了": "bon appétit",
    "截止日期": "date limite",
    "房间": "chambre",
    "打包／带走": "à emporter",
    "打扫": "faire le ménage",
    "护照": "passeport",
    "报价": "devis",
    "担心": "inquiétude",
    "拉面": "ramen",
    "拍（照）": "prendre (en photo)",
    "拜托了": "s'il vous plaît",
    "拜访": "visite",
    "挑食": "mangeur difficile",
    "换乘": "correspondance",
    "换钱": "changer de l'argent",
    "推荐": "recommander",
    "搬家": "déménager",
    "播出": "diffusion",
    "收银台": "caisse",
    "教室": "salle de classe",
    "散步": "promenade",
    "料理": "cuisine",
    "旅行": "voyage",
    "旅行团": "groupe de voyage",
    "无线网络": "wi-fi",
    "日元": "yen",
    "日式旅馆": "ryokan",
    "早上": "matin",
    "早上好": "Bonjour",
    "早餐": "petit-déjeuner",
    "早饭": "petit-déjeuner",
    "明天": "demain",
    "明白": "comprendre",
    "星期一": "lundi",
    "昨天": "hier",
    "是（礼貌体）": "être (poli)",
    "是／好的": "oui / d'accord",
    "晚上": "soir",
    "晚上好": "bonsoir",
    "晚安": "bonne nuit",
    "晚点": "retard",
    "景点": "site touristique",
    "最新一集": "dernier épisode",
    "最近": "récemment",
    "有空": "disponible",
    "朋友": "ami",
    "本命／推的偶像": "idol préféré",
    "机场": "aéroport",
    "母亲": "mère",
    "每天": "chaque jour",
    "每站停车": "omnibus",
    "毕业": "diplôme",
    "水": "eau",
    "水（礼貌说法）": "eau (poli)",
    "没关系": "ce n'est rien",
    "洗衣服": "faire la lessive",
    "温泉": "source chaude",
    "满座": "complet",
    "点单": "commander",
    "点（钟点）": "heure",
    "热的": "chaud",
    "照片": "photo",
    "爱好": "passion",
    "父亲": "père",
    "特产": "souvenir",
    "独居生活": "vie seul",
    "现在": "maintenant",
    "现金": "espèces",
    "甜的": "sucré",
    "电影": "film",
    "电车": "train",
    "男朋友": "petit ami",
    "盘子": "assiette",
    "直走": "tout droit",
    "看": "voir",
    "睡觉": "dormir",
    "社团活动": "activité de club",
    "等": "attendre",
    "等待时间": "temps d'attente",
    "筷子": "baguettes",
    "米饭／饭": "riz / repas",
    "精神好": "en forme",
    "累了": "fatigué",
    "结账": "payer",
    "老师": "professeur",
    "考试": "examen",
    "苦的": "amer",
    "茶": "thé",
    "菜单": "menu",
    "行李": "bagages",
    "袋子": "sac",
    "观光": "tourisme",
    "计划": "plan",
    "试穿": "essayer",
    "请": "s'il vous plaît",
    "请给我": "s'il vous plaît, donnez-moi",
    "课": "leçon",
    "谢谢": "merci",
    "贵的／高的": "cher / haut",
    "资料": "documents",
    "起床": "se lever",
    "路边摊": "étal de rue",
    "车票": "billet",
    "车站": "gare",
    "辛苦了": "bravo",
    "辣的": "épicé",
    "近的": "proche",
    "这个": "ceci",
    "迷路": "se perdre",
    "退房": "départ",
    "退货": "retourner",
    "邀请": "inviter",
    "那个": "cela",
    "酒店": "hôtel",
    "钥匙": "clé",
    "附近／邻居": "proche / voisin",
    "限定": "édition limitée",
    "难过": "triste",
    "雨": "pluie",
    "非常": "très",
    "面包": "pain",
    "音乐": "musique",
    "预约": "réservation",
    "颜色": "couleur",
    "食堂": "cantine",
    "食欲": "appétit",
    "一起拍照吧。": "Prenons une photo ensemble.",
    "下个月搬家。": "Je déménage le mois prochain.",
    "下周出差。": "Je suis en déplacement la semaine prochaine.",
    "下次再见吧。": "À la prochaine.",
    "今天下雨。": "Il pleut aujourd'hui.",
    "今天也辛苦了。": "Bravo pour aujourd'hui aussi.",
    "今天非常开心。": "Je suis très content aujourd'hui.",
    "会议从三点开始。": "La réunion commence à trois heures.",
    "作业很多。": "Il y a beaucoup de devoirs.",
    "你看最新一集了吗？": "Tu as vu le dernier épisode ?",
    "初次见面，我是公司的田中。": "Enchanté, je suis Tanaka de l'entreprise.",
    "初次见面，我是田中。": "Enchanté, je suis Tanaka.",
    "到车站怎么走？": "Comment aller à la gare ?",
    "可以拍照吗？": "Puis-je prendre des photos ?",
    "可以用卡支付吗？": "Puis-je payer par carte ?",
    "可以试穿吗？": "Puis-je l'essayer ?",
    "吃早饭。": "Je prends mon petit-déjeuner.",
    "吃早饭了吗？": "Tu as pris le petit-déjeuner ?",
    "合同截止日期是明天。": "La date limite du contrat est demain.",
    "向上司汇报。": "Je fais un rapport à mon supérieur.",
    "和女朋友看电影。": "Je regarde un film avec ma copine.",
    "图书馆很安静。": "La bibliothèque est calme.",
    "在公园散步。": "Je me promène au parc.",
    "在家喝咖啡。": "Je bois du café à la maison.",
    "在市场买东西。": "Je fais mes courses au marché.",
    "在食堂吃午饭。": "Je déjeune à la cantine.",
    "坐电车。": "Je prends le train.",
    "想预约两个人的座位。": "Je voudrais réserver pour deux personnes.",
    "我为推的偶像应援。": "Je soutiens mon idol préféré.",
    "我买了限定周边。": "J'ai acheté des goodies en édition limitée.",
    "我喜欢甜的东西。": "J'aime les choses sucrées.",
    "我喜欢辣的。": "J'aime ce qui est épicé.",
    "我喜欢这部动漫。": "J'aime cet animé.",
    "我想买特产。": "Je veux acheter des souvenirs.",
    "我想去巡圣地。": "Je veux visiter les lieux cultes.",
    "我把报价发过去。": "J'envoie le devis.",
    "我是学生。": "Je suis étudiant.",
    "我是来旅游的。": "Je suis là pour le tourisme.",
    "打扫房间。": "Je nettoie la chambre.",
    "找学长商量。": "Je demande conseil à mon aîné.",
    "早上好，教室见。": "Bonjour, à tout à l'heure en classe.",
    "明天早上出发。": "Je pars demain matin.",
    "明天是星期一。": "Demain, c'est lundi.",
    "有什么推荐？": "Que recommandez-vous ?",
    "满座了，正在等位。": "C'est complet, nous attendons.",
    "独居生活很不容易。": "Vivre seul, ce n'est pas facile.",
    "现在是七点。": "Il est sept heures.",
    "考试结束了。": "L'examen est terminé.",
    "要一起去吗？": "Tu viens avec nous ?",
    "请借我一支笔。": "Prête-moi un stylo, s'il te plaît.",
    "请再说一次。": "Répétez, s'il vous plaît.",
    "请在涩谷换乘。": "Veuillez changer à Shibuya.",
    "请直走。": "Allez tout droit, s'il vous plaît.",
    "请给我一杯咖啡。": "Un café, s'il vous plaît.",
    "请给我三个苹果。": "Trois pommes, s'il vous plaît.",
    "请给我两个寿司。": "Deux sushi, s'il vous plaît.",
    "请给我筷子。": "Des baguettes, s'il vous plaît.",
    "请给我这个。": "Celui-ci, s'il vous plaît.",
    "请说说你的感想。": "Dites-moi votre impression.",
    "车站在哪里？": "Où est la gare ?",
    "这个可以免税吗？": "Est-ce détaxé ?",
    "这个多少钱？": "Combien ça coûte ?",
    "这个蛋糕很好吃。": "Ce gâteau est délicieux.",
    "这是我的朋友。": "C'est mon ami.",
    "这道菜很好吃。": "Ce plat est délicieux.",
    "麻烦办理入住。": "Je voudrais m'enregistrer.",
    "餐厅预约、座位、打包": "Réserver, places, à emporter",
    "场景决定附加词汇；更换场景需要重置计划，暂不提供": "le thème détermine les mots en plus ; en changer réinitialiserait le plan, pas encore possible",
    "用它和密码登录，也是页面上显示的名字": "à utiliser avec votre mot de passe, c'est aussi le nom affiché",
    "30 节课 / 6 次单元小测 / 1 次大测试 / 总复习": "30 leçons / 6 tests d'unité / 1 test final / révision générale",
    "本次可以接着学，关掉页面就重来": "on peut continuer dans cette session, fermer la page remet à zéro",
    "点击卡片翻回正面": "touchez la carte pour revenir",
    "已加入重点复习": "ajouté à la révision prioritaire",
    "已标记掌握": "marqué comme maîtrisé",
    "未选择场景": "aucun thème",
    "未选择难度": "aucun niveau",
    "未选择": "non défini",
    "学习者": "apprenant"
  },
  ko: {
"A は B です ／ だれ が …": "A は B です ／ 누가 が …",
"名词 を 动词": "명사 を 동사",
"时间 に ／ 地点 に 行く": "시간 に ／ 장소 に 行く",
"地点 で 动词 ／ 工具 で 动词": "장소 で 동사 ／ 도구 で 동사",
"名词 です ／ 名词 じゃありません": "명사 です ／ 명사 じゃありません",
"动词 ます ／ 动词 ません": "동사 ます ／ 동사 ません",
"动词 ました ／ 动词 ませんでした": "동사 ました ／ 동사 ませんでした",
"动词 て形 ＋ ください": "동사 て형 ＋ ください",
"い形容词 名词 ／ な形容词 な 名词": "い형용사 + 명사 ／ な형용사 + な + 명사",
"いくら ／ いくつ ／ 数词 ＋ 量词": "いくら ／ いくつ ／ 수사 ＋ 조수사",
"场景": "일상 장면",
"基础": "기초",
"句型复习": "문형 복습",
"疑问词与量词": "의문사와 조수사",
"い形容词 ／ な形容词": "い형용사 / な형용사",
"で：地点与手段": "で: 장소와 수단",
"に：时间与去处": "に: 시간과 목적지",
"を：动作的对象": "を: 동작의 대상",
"て形 ＋ ください": "て형 + ください",
"为你生成的 30 节学习计划": "당신을 위한 30과 학습 계획",
"场景词汇和例句会被编进 30 节课，练习也会围绕它展开。": "장면 어휘와 예문이 30개 수업에 담기고, 연습도 그것을 중심으로 진행됩니다.",
"开始第 1 课": "1과 시작",
"难度只影响提示和练习形式，30 节课的结构不变。": "난이도는 힌트와 연습 형식에만 영향을 주고, 30개 수업 구조는 그대로입니다.",
"语法": "문법",
"语法课": "문법 수업",
"助词、时态和句型，单独练一遍。": "조사, 시제, 문형을 하나씩 따로 연습합니다.",
"语法点": "문법 포인트",
"看完例句，下面用题目练一遍。": "예문을 본 뒤 문제로 연습하세요.",
"语法课完成！": "문법 수업 완료!",
"又练了一遍": "한 번 더 연습",
"继续学": "계속 배우기",
"回到学习路径": "학습 경로로",
"开始": "시작",
"再练一次": "다시 연습",
"假名对应的汉字是哪一个？": "가나에 해당하는 한자는?",
"这句话是什么意思？": "이 문장은 무슨 뜻인가요?",
"这句话的日语怎么说？": "이 문장은 일본어로 어떻게 말하나요?",
"听发音，选出正确的日语写法": "발음을 듣고 올바른 일본어 표기를 고르세요",
"选出正确的助词": "올바른 조사를 고르세요",
"「は」把已经知道的话题提到前面；「が」指出“是谁、是什么”的新信息，常用来回答疑问词。": "「は」는 이미 알려진 화제를 앞세우고, 「が」는 ‘누가·무엇이’라는 새 정보를 표시하며 의문사에 대한 답에 자주 씁니다.",
"「を」放在动词前面，表示动作直接作用的对象，比如“吃什么、读什么”。": "「を」는 동사 앞에 붙어 동작이 직접 미치는 대상, 즉 ‘무엇을 먹는지, 무엇을 읽는지’를 나타냅니다.",
"「に」标记时间点，也标记去的地方、动作的对象。": "「に」는 시간 지점을 표시하고, 가는 장소나 동작의 대상도 표시합니다.",
"「で」表示动作发生的地点，也表示使用的工具或交通手段。": "「で」는 동작이 일어나는 장소, 또는 사용하는 도구나 교통수단을 나타냅니다.",
"名词句：肯定用「です」，否定用「じゃありません」，过去用「でした」。": "명사문: 긍정은 「です」, 부정은 「じゃありません」, 과거는 「でした」.",
"动词礼貌体：现在和将来的肯定用「ます」，否定用「ません」。": "정중한 동사: 현재와 미래의 긍정은 「ます」, 부정은 「ません」.",
"讲过去：肯定用「ました」，否定用「ませんでした」。": "과거: 긍정은 「ました」, 부정은 「ませんでした」.",
"「て形 + ください」用来请对方做某事，是最常用的请求句型。": "「て형 + ください」는 상대에게 무엇을 해 달라고 부탁하는 가장 기본적인 문형입니다.",
"い形容词直接接名词；な形容词要先加「な」再接名词，修饰动词时用「に」。": "い형용사는 명사 앞에 바로 붙고, な형용사는 명사 앞에서 「な」를, 동사를 꾸밀 때는 「に」를 붙입니다.",
"「いくら」问价格，「いくつ」问个数；量词跟着物品变：人用「人」，细长物用「本」，扁平物用「枚」。": "「いくら」는 가격, 「いくつ」는 개수를 묻습니다. 조수사는 물건에 따라 달라집니다 — 사람은 人, 길쭉한 것은 本, 납작한 것은 枚.",
"我是学生。": "저는 학생입니다.",
"谁是老师？": "누가 선생님입니까?",
"吃面包。": "빵을 먹습니다.",
"读书。": "책을 읽습니다.",
"七点起床。": "7시에 일어납니다.",
"去学校。": "학교에 갑니다.",
"在图书馆学习。": "도서관에서 공부합니다.",
"坐公交去。": "버스로 갑니다.",
"这是书。": "이것은 책입니다.",
"这不是书。": "이것은 책이 아닙니다.",
"每天学日语。": "매일 일본어를 공부합니다.",
"今天不学习。": "오늘은 공부하지 않습니다.",
"昨天看了电影。": "어제 영화를 봤습니다.",
"昨天没来。": "어제는 오지 않았습니다.",
"请稍等。": "잠깐 기다려 주세요.",
"请在这里写名字。": "여기에 이름을 써 주세요.",
"这本书很有趣。": "이 책은 재미있습니다.",
"是安静的房间。": "조용한 방입니다.",
"这个多少钱？": "이것은 얼마입니까?",
"请给我三个苹果。": "사과 세 개 주세요.",
"“这不是书”应该怎么说？": "「이것은 책이 아닙니다」는 어떻게 말할까요?",
"“昨天没来”应该说：": "「어제는 오지 않았습니다」는:",
"先完成前一节课，解锁这一课": "먼저 앞 수업을 끝내야 이 수업이 열립니다",
"先完成大测试": "먼저 종합 시험을 끝내세요",
"先完成本单元的 5 节课": "먼저 이 단원의 5개 수업을 끝내세요",
"先通过全部 6 个单元小测": "먼저 6개 단원 평가를 모두 통과하세요",
"学习数据已导出": "학습 데이터를 내보냈습니다",
"学习计划已生成，开始第 1 课吧": "학습 계획이 준비되었습니다 — 1과부터 시작하세요",
"完成大测试后开放总复习": "종합 시험 후 전체 복습이 열립니다",
"已连接 Supabase，可以注册或登录了": "Supabase 연결됨 — 이제 가입하거나 로그인할 수 있습니다",
"当前浏览器不支持语音朗读": "이 브라우저는 음성 읽기를 지원하지 않습니다",
"旧进度已迁移到 Supabase，本地副本已删除": "이전 진행 상황을 Supabase로 옮겼고, 로컬 사본은 삭제했습니다",
"没有找到旧版本地学习数据": "이전 로컬 학습 데이터를 찾지 못했습니다",
"没有找到这个本地账户": "이 로컬 계정을 찾지 못했습니다",
"请登录另一个账户": "다른 계정으로 로그인하세요",
"迁移没有写入云端，本地数据仍然保留": "이전 데이터가 클라우드에 기록되지 않았습니다 — 로컬 데이터는 그대로입니다",
"还没有足够的单词，先去上几节课": "단어가 아직 부족합니다 — 수업을 몇 개 먼저 하세요",
"这个单元已经通过啦": "이 단원은 이미 통과했습니다",
"难度已更新，下一节课生效": "난이도를 바꿨습니다 — 다음 수업부터 적용됩니다",
"开始总复习": "전체 복습 시작",
"约 2 分钟": "약 2분",
"每轮总复习都会从 6 个单元各抽内容，大测试错题优先。": "매 복습은 6개 단원에서 골고루 뽑고, 종합 시험 오답을 먼저 냅니다.",
"复习完成！": "복습 완료!",
"至少 8 位": "8자 이상",
"答对了！": "정답!",
"漂亮！": "멋져요!",
"就是它！": "바로 그거예요!",
"再记一下": "다시 기억해요",
"正确答案：": "정답: ",
    "听发音，选出它的意思": "듣고 뜻 고르기",
    "把词语排成正确的句子": "단어를 순서대로 배열하기",
    "这个日语是什么意思？": "이 일본어는 무슨 뜻인가요?",
    "这个词怎么读？": "이 단어는 어떻게 읽나요?",
    "选择正确的日语说法": "올바른 일본어 표현 고르기",
    "选词填空，补全句子": "빈칸에 알맞은 말 넣기",
    "2–16 个字符，不能有空格": "2–16자, 공백 없이",
    "30 节短课 · 随堂测试 · 单元小测 · 单词卡 · 场景化复习": "30개 짧은 수업 · 확인 퀴즈 · 단원 평가 · 단어 카드 · 상황별 복습",
    "30 节课之后，用一次测试检验，再针对错题复习。": "30과를 마친 뒤 종합 시험으로 확인하고 틀린 부분을 복습합니다.",
    "Supabase → Project Settings → API：复制 Project URL 与 publishable key（旧界面叫 anon / public）。这里只能放公开钥匙，绝不要填 service_role 或 secret key。": "Supabase → Project Settings → API에서 Project URL과 publishable key(예전 이름 anon / public)를 복사하세요. 여기에는 공개 키만 넣고 service_role이나 secret 키는 절대 넣지 마세요.",
    "Supabase 云端": "Supabase 클라우드",
    "XP 经验值": "XP 경험치",
    "arigatō · 谢谢": "arigatō · 고마워",
    "eyJhbGciOi… 或 sb_publishable_…": "eyJhbGciOi… 또는 sb_publishable_…",
    "← 上一张": "← 이전",
    "← 返回上一步": "← 이전 단계",
    "一点点积累起来的标记。": "하나씩 쌓여 가는 표시들.",
    "一直保持登录": "계속 로그인 상태 유지",
    "下一张 →": "다음 →",
    "下载当前账户的 JSON 备份。": "이 계정의 JSON 백업 다운로드.",
    "不记录进度": "진도에 기록되지 않음",
    "个人中心": "내 정보",
    "个单词": "개 단어",
    "中文": "중국어",
    "主导航": "주 메뉴",
    "你主要想在什么场景用日语？": "일본어를 주로 어디에 쓸 건가요?",
    "你好，小明": "안녕, 小明",
    "你现在的日语水平？": "지금 일본어 수준은?",
    "你的昵称": "닉네임",
    "值得再看的单词": "다시 볼 만한 단어",
    "先回学习路径": "학습 경로로",
    "先生": "선생님",
    "全部单元": "전체 단원",
    "再测一次": "다시 보기",
    "再输入一次": "다시 입력",
    "切换界面和释义语言，日语内容不变。": "화면과 뜻 언어를 바꿉니다. 일본어 내용은 그대로입니다.",
    "切换账号": "계정 전환",
    "创建账户": "계정 만들기",
    "加入复习": "복습에 추가",
    "单元": "단원",
    "单元小测": "단원 평가",
    "单词": "단어",
    "单词卡": "단어 카드",
    "只填一次": "한 번만 입력",
    "只看未掌握": "Sólo 미숙달만",
    "名前": "이름",
    "场景词": "Tema 단어",
    "处": "곳",
    "复习": "복습",
    "复习小课": "복습 수업",
    "复习次数": "복습 횟수",
    "复习覆盖范围": "복습 범위",
    "大测试与总复习": "종합 시험과 총복습",
    "大测试错题": "종합 시험 오답",
    "天": "일",
    "学习": "학습",
    "学习场景": "Tema",
    "学习次数": "학습 횟수",
    "学习路径": "학습 경로",
    "学习难度": "난이도",
    "学过的单词": "학습한 단어",
    "学过的单词都会自动收进这里。": "배운 단어는 자동으로 여기에 들어옵니다.",
    "完成场景": "완료한 테마",
    "完成课程": "완료한 수업",
    "密码": "비밀번호",
    "导出": "내보내기",
    "导出学习数据": "학습 데이터 내보내기",
    "小": "작은",
    "小明": "학습자",
    "小明（用它和密码登录，也是页面上显示的名字）": "학습자 (비밀번호와 함께 로그인하는 이름이며 화면에 표시됩니다)",
    "已掌握": "숙달됨",
    "已掌握单词": "숙달한 단어",
    "已连接 Supabase：账号与学习进度保存在云端。": "Supabase 연결됨: 계정과 학습 진도는 클라우드에 저장됩니다.",
    "底部导航": "하단 메뉴",
    "影响提示多少和每节练习数量，可随时调整。": "힌트와 연습 문제 수에 영향을 줍니다. 언제든 바꿀 수 있습니다.",
    "总复习": "총복습",
    "想一个昵称，它就是你的账号。进度保存到云端。": "닉네임을 정하세요. 닉네임이 곧 계정입니다. 진도는 클라우드에 저장됩니다.",
    "成就": "업적",
    "我的": "내 정보",
    "我的学习": "나의 학습",
    "所有学习数据保存在 Supabase 云端。": "모든 학습 데이터는 Supabase 클라우드에 저장됩니다.",
    "所有数据都属于当前账户，保存在 Supabase 云端。": "모든 데이터는 현재 계정에 속하며 Supabase 클라우드에 저장됩니다.",
    "把日语学成习惯。": "일본어를 습관으로.",
    "把薄弱的地方补上": "약한 부분 채우기",
    "按正确率和最近表现挑出来的。": "정확도와 최근 성적을 기준으로 골랐습니다.",
    "新单词": "새 단어",
    "旅行 · 零基础": "여행 · 입문",
    "旅行（场景决定附加词汇；更换场景需要重置计划，暂不提供）": "여행 (테마가 추가 단어를 정합니다. 테마 변경은 계획을 초기화해야 해서 아직 지원하지 않습니다)",
    "日语小步": "Kotoba",
    "昵称": "닉네임",
    "昵称即账号，不需要邮箱；忘记密码只能重新注册。学习记录写入 Supabase 的 user_progress 表。": "닉네임이 곧 계정이며 이메일은 필요 없습니다. 비밀번호를 잊으면 다시 가입해야 합니다. 기록은 Supabase의 user_progress 표에 저장됩니다.",
    "暂停": "일시정지",
    "暂停并退出": "일시정지하고 나가기",
    "标记已掌握": "숙달 표시",
    "检查": "확인",
    "欢迎回来": "다시 오셨네요",
    "每天三分钟，": "하루 3분,",
    "注册": "가입",
    "注册并开始": "가입하고 시작",
    "点击卡片 / 空格翻面": "카드를 탭하거나 스페이스로 뒤집기",
    "点击播放 · 可再听一次": "눌러서 듣기 · 다시 들을 수 있어요",
    "点选下方词语，按顺序组成句子": "아래 단어를 눌러 문장을 만드세요",
    "用昵称和密码登录，不需要邮箱。": "닉네임과 비밀번호로 로그인합니다. 이메일은 필요 없습니다.",
    "田中": "다나카",
    "界面语言": "화면 언어",
    "登录": "로그인",
    "登录昵称": "로그인 닉네임",
    "看看单词卡": "단어 카드 보기",
    "确认密码": "비밀번호 확인",
    "答题正确率": "정답률",
    "继续": "계속",
    "继续学习": "계속 학습",
    "翻卡复习": "카드 뒤집어 복습",
    "翻转卡片": "카드 뒤집기",
    "记住它，等会儿会考到。": "기억하세요. 곧 문제로 나옵니다.",
    "课程完成！": "수업 완료!",
    "账户": "계정",
    "账户与学习进度保存在 Supabase 云端；本机只缓存登录状态。": "계정과 학습 진도는 Supabase 클라우드에 저장되고, 기기에는 로그인 상태만 남습니다.",
    "起步：发音与寒暄 · 点击卡片翻回正面": "발음과 인사 · 카드를 눌러 앞면으로",
    "输入密码": "비밀번호 입력",
    "返回": "뒤로",
    "返回修改": "수정하러 가기",
    "这些内容会在复习里优先出现。": "이 내용이 복습에서 우선 나옵니다.",
    "进度会自动保存，下次登录继续。": "진도는 자동 저장되고 다음 로그인에 이어집니다.",
    "连接 Supabase": "Supabase 연결",
    "连接并测试": "연결하고 테스트",
    "连续学习": "Série",
    "连续学习天数": "연속 학습일",
    "退出 / 切换账户": "로그아웃 / 계정 전환",
    "退出登录": "로그아웃",
    "选择对应的日语说法": "해당하는 일본어 고르기",
    "重做随堂测试": "확인 퀴즈 다시 보기",
    "错题": "오답",
    "随堂测试": "확인 퀴즈",
    "随堂测试差一点": "퀴즈가 조금 부족했어요",
    "题目会换一批": "문제가 새로 나옵니다",
    "＿＿": "＿＿",
    "🔊 发音": "🔊 말해 보기",
    "🔊 听发音": "🔊 듣기",
    "三日连续": "3일 연속",
    "五十词": "단어 50개",
    "六单元全通": "6단원 모두",
    "单元通关": "단원 통과",
    "参加 30 课综合测试": "30과 종합 시험 보기",
    "学过 50 个单词": "단어 50개 학습",
    "完成任意一节课": "아무 수업이나 완료",
    "完成大测试": "종합 시험 완료",
    "第一课": "첫 수업",
    "连续学习 3 天": "3일 연속 학습",
    "通过一次单元小测": "단원 평가 통과",
    "通过全部单元小测": "모든 단원 평가 통과",
    "从问候和假名开始，罗马音全程提示，练习以选择为主。": "인사와 가나부터 시작해 로마자를 계속 표시하고 주로 선택 문제를 냅니다.",
    "强化听辨、读音和造句，练习更多、节奏更快。": "듣기, 발음, 문장 만들기를 강화하고 연습량과 속도를 높입니다.",
    "有一点基础": "조금 기초 있음",
    "能简单交流": "간단한 대화 가능",
    "认识假名，减少罗马音提示，加入读音和造句练习。": "가나를 알고 로마자 표시를 줄이며 읽기와 문장 만들기를 더합니다.",
    "零基础": "입문",
    "一个人生活、天气、打扫和散步，最贴近每天的表达。": "혼자 살기, 날씨, 청소, 산책 등 매일 쓰는 표현.",
    "从喜欢的动画和角色出发，学更口语、更有情绪的日语。": "좋아하는 애니와 캐릭터에서 출발해 더 구어적이고 감정이 담긴 일본어를 배웁니다.",
    "从拉面店到屋台，用日语点餐、问味道和预约座位。": "라멘집부터 노점까지 주문하고 맛을 묻고 예약합니다.",
    "台词 · 声优 · 周边 · 圣地": "대사 · 성우 · 굿즈 · 성지",
    "名片 · 会议 · 报价 · 出差": "명함 · 회의 · 견적 · 출장",
    "商务": "비즈니스",
    "天气 · 家务 · 散步 · 朋友": "날씨 · 집안일 · 산책 · 친구",
    "把日语用在下一趟旅行里：车站、旅馆、餐厅和土特产店。": "다음 여행에서 써 보세요. 역, 여관, 식당, 특산품점.",
    "教室、社团、食堂和考试，校园生活里最常用的表达。": "교실, 동아리, 급식, 시험 등 학교 생활 표현.",
    "日常": "일상",
    "校园": "학교",
    "点餐 · 味道 · 市场 · 预约": "주문 · 맛 · 시장 · 예약",
    "美食": "음식",
    "职场里的礼貌表达：名片、会议、拜访客户和写邮件。": "직장 예절 표현: 명함, 회의, 고객 방문, 메일.",
    "课堂 · 社团 · 食堂 · 考试": "수업 · 동아리 · 급식 · 시험",
    "问路 · 酒店 · 点餐 · 购物": "길 묻기 · 호텔 · 주문 · 쇼핑",
    "人际与情感": "인간관계와 감정",
    "从第一句问候开始": "첫 인사부터",
    "出行与地点": "이동과 장소",
    "场景实战": "실전 상황",
    "家人、朋友、邀请和心情": "가족, 친구, 초대, 기분",
    "把 30 节课用到真实对话里": "30과를 실제 대화에 쓰기",
    "把一天用日语过一遍": "하루를 일본어로",
    "时间与日常": "시간과 일상",
    "点单、结账、说味道": "주문, 결제, 맛 표현",
    "购物与餐厅": "쇼핑과 식당",
    "起步：发音与寒暄": "발음과 인사",
    "问路、坐车、求助": "길 묻고, 타고, 도움 청하기",
    "一天里最常用的寒暄": "하루 중 가장 자주 쓰는 인사",
    "买衣服：尺寸、颜色、退货": "옷 사기: 사이즈, 색, 반품",
    "介绍家人和朋友": "가족과 친구 소개",
    "介绍自己，说出身份": "자기소개와 신분 말하기",
    "借东西、等待、请求许可": "빌리고, 기다리고, 허락 구하기",
    "发出邀请、接受或拒绝": "초대하고 수락하거나 거절하기",
    "在便利店问支付方式": "편의점에서 결제 방법 묻기",
    "在店里指东西、买东西": "매장에서 손가락으로 가리켜 사기",
    "换乘、站台、晚点": "환승, 승강장, 지연",
    "旅行中的动作：到达、出发、住宿、拍照": "여행 동작: 도착, 출발, 숙박, 사진",
    "用形容词描述大小、贵贱和味道": "형용사로 크기, 가격, 맛 표현",
    "用日语打招呼、道谢和道歉": "일본어로 인사, 감사, 사과",
    "看菜单、点单、结账": "메뉴 보고 주문하고 결제",
    "礼貌地请求、回应和道歉": "공손하게 요청하고 응답하고 사과",
    "聊最近、工作、爱好，道别": "근황, 일, 취미를 나누고 작별 인사",
    "认识常见食物，点数量": "흔한 음식과 개수 세기",
    "认识餐桌和家里的常见名词": "식탁과 집의 기본 명사",
    "说交通工具和上下车": "교통수단과 타고 내리기",
    "说今天、明天和星期": "오늘, 내일, 요일",
    "说出 1 到 5，点东西的数量": "1에서 5까지 세고 개수 주문",
    "说出 6 到 10，问多少钱": "6에서 10까지 세고 가격 묻기",
    "说味道和喜好": "맛과 취향 말하기",
    "说开心、难过、累和担心": "기쁨, 슬픔, 피로, 걱정 말하기",
    "说方向、远近": "방향과 거리 말하기",
    "说时间和一天的时段": "시간과 때 말하기",
    "说起床、睡觉、吃、喝、去、看": "일어나기, 자기, 먹기, 마시기, 가기, 보기",
    "迷路、求助、请对方再说一次": "길 잃고 도움 청하고 다시 말해 달라기",
    "酒店入住、退房、房间设施": "호텔 체크인, 체크아웃, 시설",
    "问地点在哪里": "장소가 어디인지 묻기",
    "listen": "듣기",
    "一": "하나",
    "一个": "하나 (개)",
    "一起": "함께",
    "七": "일곱",
    "三": "셋",
    "上司": "상사",
    "上映": "상영",
    "下车": "하차",
    "不可以做…": "하면 안 되는 것…",
    "不好意思／对不起": "미안합니다 / 실례합니다",
    "不擅长／不喜欢": "잘 못함 / 싫어함",
    "不／不是": "아니요 / 아님",
    "两个人": "두 사람",
    "乘坐": "탑승",
    "九": "아홉",
    "买": "사다",
    "二": "둘",
    "五": "다섯",
    "今天": "오늘",
    "会议": "회의",
    "住宿": "숙박",
    "体育馆": "체육관",
    "作业": "숙제",
    "你": "너",
    "你好": "안녕하세요",
    "使用": "사용",
    "便利店": "편의점",
    "便宜的": "싼",
    "借入": "빌리다",
    "借出": "빌려주다",
    "免税": "면세",
    "入住": "체크인",
    "全部": "전부",
    "八": "여덟",
    "公交": "버스",
    "公司": "회사",
    "公园": "공원",
    "六": "여섯",
    "再一次": "다시 한 번",
    "再来一碗": "한 그릇 더",
    "再见": "안녕히",
    "再／又": "또",
    "几号站台": "몇 번 승강장",
    "出发": "출발",
    "出差": "출장",
    "出租车": "택시",
    "分": "분",
    "到达": "도착",
    "前": "앞",
    "动漫": "애니",
    "医院": "병원",
    "十": "열",
    "午饭": "점심",
    "半": "반",
    "卖完了": "매진",
    "卡": "카드",
    "厕所": "화장실",
    "厨房": "주방",
    "去": "가다",
    "去吧": "갑시다",
    "取消": "취소",
    "可以做…": "할 수 있는 것…",
    "右": "오른쪽",
    "吃": "먹다",
    "合同": "계약",
    "同事": "동료",
    "名字": "이름",
    "名片": "명함",
    "后": "뒤",
    "周末": "주말",
    "周边": "굿즈",
    "味道": "맛",
    "咖啡": "커피",
    "咖喱": "카레",
    "哥哥": "형 / 오빠",
    "啤酒": "맥주",
    "喜欢": "좋아하다",
    "喝": "마시다",
    "四": "넷",
    "图书馆": "도서관",
    "圣地": "성지",
    "地图": "지도",
    "声优": "성우",
    "多少钱": "얼마",
    "多谢款待": "잘 먹었습니다",
    "多谢／你好（随意）": "고마워 / 안녕 (캐주얼)",
    "大的": "큰",
    "天妇罗": "덴푸라",
    "天气": "날씨",
    "套餐": "세트",
    "女朋友": "여자친구",
    "好吃的": "맛있는",
    "姐姐": "누나 / 언니",
    "学弟／学妹": "후배",
    "学校": "학교",
    "学生": "학생",
    "学长／学姐": "선배",
    "客户／合作方": "고객 / 협력사",
    "家": "집",
    "家人": "가족",
    "对不起": "죄송합니다",
    "寿司": "초밥",
    "小卖部": "매점",
    "小的": "작은",
    "小票": "영수증",
    "尺寸": "치수",
    "展览会": "전시회",
    "工作": "일",
    "左": "왼쪽",
    "市场": "시장",
    "帮助": "도움",
    "应援": "응원",
    "店": "가게",
    "座位": "자리",
    "开心": "기쁜",
    "当然": "물론",
    "快乐": "행복한",
    "急行": "급행",
    "感想": "감상",
    "慢慢地": "천천히",
    "我": "나",
    "我出门了": "다녀오겠습니다",
    "我回来了": "다녀왔습니다",
    "我开动了": "잘 먹겠습니다",
    "截止日期": "마감일",
    "房间": "방",
    "打包／带走": "포장",
    "打扫": "청소",
    "护照": "여권",
    "报价": "견적",
    "担心": "걱정",
    "拉面": "라멘",
    "拍（照）": "(사진을) 찍다",
    "拜托了": "부탁합니다",
    "拜访": "방문",
    "挑食": "편식",
    "换乘": "환승",
    "换钱": "환전",
    "推荐": "추천",
    "搬家": "이사",
    "播出": "방영",
    "收银台": "계산대",
    "教室": "교실",
    "散步": "산책",
    "料理": "요리",
    "旅行": "여행",
    "旅行团": "투어",
    "无线网络": "와이파이",
    "日元": "엔",
    "日式旅馆": "료칸",
    "早上": "아침",
    "早上好": "좋은 아침",
    "早餐": "조식",
    "早饭": "아침밥",
    "明天": "내일",
    "明白": "이해",
    "星期一": "월요일",
    "昨天": "어제",
    "是（礼貌体）": "입니다 (정중)",
    "是／好的": "네 / 알겠습니다",
    "晚上": "저녁",
    "晚上好": "좋은 저녁",
    "晚安": "잘 자",
    "晚点": "지연",
    "景点": "관광지",
    "最新一集": "최신 화",
    "最近": "최근",
    "有空": "시간 있음",
    "朋友": "친구",
    "本命／推的偶像": "최애",
    "机场": "공항",
    "母亲": "어머니",
    "每天": "매일",
    "每站停车": "각 역 정차",
    "毕业": "졸업",
    "水": "물",
    "水（礼貌说法）": "물 (정중)",
    "没关系": "괜찮습니다",
    "洗衣服": "빨래",
    "温泉": "온천",
    "满座": "만석",
    "点单": "주문",
    "点（钟点）": "시",
    "热的": "뜨거운",
    "照片": "사진",
    "爱好": "취미",
    "父亲": "아버지",
    "特产": "특산품",
    "独居生活": "혼자 살기",
    "现在": "지금",
    "现金": "현금",
    "甜的": "단",
    "电影": "영화",
    "电车": "전철",
    "男朋友": "남자친구",
    "盘子": "접시",
    "直走": "직진",
    "看": "보다",
    "睡觉": "자다",
    "社团活动": "동아리 활동",
    "等": "기다리다",
    "等待时间": "대기 시간",
    "筷子": "젓가락",
    "米饭／饭": "밥",
    "精神好": "기운찬",
    "累了": "피곤한",
    "结账": "결제",
    "老师": "선생님",
    "考试": "시험",
    "苦的": "쓴",
    "茶": "차",
    "菜单": "메뉴",
    "行李": "짐",
    "袋子": "봉지",
    "观光": "관광",
    "计划": "계획",
    "试穿": "입어 보기",
    "请": "부탁해요",
    "请给我": "주세요",
    "课": "수업",
    "谢谢": "고마워",
    "贵的／高的": "비싼 / 높은",
    "资料": "자료",
    "起床": "일어나기",
    "路边摊": "노점",
    "车票": "승차권",
    "车站": "역",
    "辛苦了": "수고했어요",
    "辣的": "매운",
    "近的": "가까운",
    "这个": "이것",
    "迷路": "길 잃다",
    "退房": "체크아웃",
    "退货": "반품",
    "邀请": "초대",
    "那个": "저것",
    "酒店": "호텔",
    "钥匙": "열쇠",
    "附近／邻居": "근처 / 옆집",
    "限定": "한정",
    "难过": "슬픈",
    "雨": "비",
    "非常": "매우",
    "面包": "빵",
    "音乐": "음악",
    "预约": "예약",
    "颜色": "색",
    "食堂": "급식실",
    "食欲": "식욕",
    "一起拍照吧。": "같이 사진 찍어요.",
    "下个月搬家。": "다음 달에 이사합니다.",
    "下周出差。": "다음 주에 출장합니다.",
    "下次再见吧。": "다음에 또 봐요.",
    "今天下雨。": "오늘은 비가 옵니다.",
    "今天也辛苦了。": "오늘도 수고했어요.",
    "今天非常开心。": "오늘 정말 기뻐요.",
    "会议从三点开始。": "회의는 3시에 시작합니다.",
    "作业很多。": "숙제가 많습니다.",
    "你看最新一集了吗？": "최신 화 봤어요?",
    "初次见面，我是公司的田中。": "처음 뵙겠습니다. 회사 다나카입니다.",
    "初次见面，我是田中。": "처음 뵙겠습니다. 다나카입니다.",
    "到车站怎么走？": "역까지 어떻게 갑니까?",
    "可以拍照吗？": "사진 찍어도 되나요?",
    "可以用卡支付吗？": "카드로 결제할 수 있나요?",
    "可以试穿吗？": "입어 봐도 되나요?",
    "吃早饭。": "아침을 먹습니다.",
    "吃早饭了吗？": "아침 먹었어요?",
    "合同截止日期是明天。": "계약 마감일은 내일입니다.",
    "向上司汇报。": "상사에게 보고합니다.",
    "和女朋友看电影。": "여자친구와 영화를 봅니다.",
    "图书馆很安静。": "도서관은 조용합니다.",
    "在公园散步。": "공원에서 산책합니다.",
    "在家喝咖啡。": "집에서 커피를 마십니다.",
    "在市场买东西。": "시장에서 장을 봅니다.",
    "在食堂吃午饭。": "급식실에서 점심을 먹습니다.",
    "坐电车。": "전철을 탑니다.",
    "想预约两个人的座位。": "두 사람 자리를 예약하고 싶습니다.",
    "我为推的偶像应援。": "최애를 응원합니다.",
    "我买了限定周边。": "한정 굿즈를 샀습니다.",
    "我喜欢甜的东西。": "단 것을 좋아합니다.",
    "我喜欢辣的。": "매운 것을 좋아합니다.",
    "我喜欢这部动漫。": "이 애니를 좋아합니다.",
    "我想买特产。": "특산품을 사고 싶습니다.",
    "我想去巡圣地。": "성지를 돌고 싶습니다.",
    "我把报价发过去。": "견적을 보내겠습니다.",
    "我是学生。": "저는 학생입니다.",
    "我是来旅游的。": "관광하러 왔습니다.",
    "打扫房间。": "방을 청소합니다.",
    "找学长商量。": "선배와 상의합니다.",
    "早上好，教室见。": "좋은 아침, 교실에서 봐요.",
    "明天早上出发。": "내일 아침 출발합니다.",
    "明天是星期一。": "내일은 월요일입니다.",
    "有什么推荐？": "추천해 주실 게 있나요?",
    "满座了，正在等位。": "만석이라 기다리는 중입니다.",
    "独居生活很不容易。": "혼자 사는 건 힘듭니다.",
    "现在是七点。": "지금은 7시입니다.",
    "考试结束了。": "시험이 끝났습니다.",
    "要一起去吗？": "같이 갈래요?",
    "请借我一支笔。": "펜 하나 빌려 주세요.",
    "请再说一次。": "다시 한 번 말해 주세요.",
    "请在涩谷换乘。": "시부야에서 환승하세요.",
    "请直走。": "직진해 주세요.",
    "请给我一杯咖啡。": "커피 한 잔 주세요.",
    "请给我三个苹果。": "사과 세 개 주세요.",
    "请给我两个寿司。": "초밥 두 개 주세요.",
    "请给我筷子。": "젓가락 주세요.",
    "请给我这个。": "이거 주세요.",
    "请说说你的感想。": "감상을 말해 주세요.",
    "车站在哪里？": "역이 어디에 있나요?",
    "这个可以免税吗？": "이거 면세 되나요?",
    "这个多少钱？": "이거 얼마예요?",
    "这个蛋糕很好吃。": "이 케이크는 맛있습니다.",
    "这是我的朋友。": "제 친구입니다.",
    "这道菜很好吃。": "이 요리는 맛있습니다.",
    "麻烦办理入住。": "체크인 부탁드립니다.",
    "餐厅预约、座位、打包": "예약, 자리, 포장",
    "场景决定附加词汇；更换场景需要重置计划，暂不提供": "테마가 추가 단어를 정합니다. 테마를 바꾸려면 계획을 초기화해야 해서 아직 지원하지 않습니다",
    "用它和密码登录，也是页面上显示的名字": "비밀번호와 함께 로그인하며 화면에 표시되는 이름입니다",
    "30 节课 / 6 次单元小测 / 1 次大测试 / 总复习": "30과 / 단원 평가 6회 / 종합 시험 1회 / 총복습",
    "本次可以接着学，关掉页面就重来": "이번 화면에서는 이어서 할 수 있고, 페이지를 닫으면 처음부터입니다",
    "点击卡片翻回正面": "카드를 눌러 앞면으로",
    "已加入重点复习": "중점 복습에 추가됨",
    "已标记掌握": "숙달로 표시됨",
    "未选择场景": "테마 없음",
    "未选择难度": "난이도 없음",
    "未选择": "미설정",
    "学习者": "학습자"
  },
  es: {
"A は B です ／ だれ が …": "A は B です ／ quién が …",
"名词 を 动词": "sustantivo を verbo",
"时间 に ／ 地点 に 行く": "tiempo に ／ lugar に 行く",
"地点 で 动词 ／ 工具 で 动词": "lugar で verbo ／ herramienta で verbo",
"名词 です ／ 名词 じゃありません": "sustantivo です ／ sustantivo じゃありません",
"动词 ます ／ 动词 ません": "verbo ます ／ verbo ません",
"动词 ました ／ 动词 ませんでした": "verbo ました ／ verbo ませんでした",
"动词 て形 ＋ ください": "verbo forma て ＋ ください",
"い形容词 名词 ／ な形容词 な 名词": "adj. en い + sustantivo ／ adj. en な + な + sustantivo",
"いくら ／ いくつ ／ 数词 ＋ 量词": "いくら ／ いくつ ／ número ＋ clasificador",
"场景": "Situaciones cotidianas",
"基础": "Fundamentos",
"句型复习": "Repaso de estructuras",
"疑问词与量词": "Interrogativos y clasificadores",
"い形容词 ／ な形容词": "Adjetivos en い / en な",
"で：地点与手段": "で: lugar y medio",
"に：时间与去处": "に: tiempo y destino",
"を：动作的对象": "を: objeto de la acción",
"て形 ＋ ください": "Forma て + ください",
"为你生成的 30 节学习计划": "Tu plan de 30 lecciones",
"场景词汇和例句会被编进 30 节课，练习也会围绕它展开。": "Las situaciones, el vocabulario y los ejemplos se reparten en las 30 lecciones, y la práctica gira en torno a ellos.",
"开始第 1 课": "Empezar la lección 1",
"难度只影响提示和练习形式，30 节课的结构不变。": "La dificultad solo cambia las pistas y el tipo de ejercicios; la estructura de 30 lecciones no cambia.",
"语法": "Gramática",
"语法课": "Lecciones de gramática",
"助词、时态和句型，单独练一遍。": "Partículas, tiempos y estructuras: practícalos de uno en uno.",
"语法点": "Punto de gramática",
"看完例句，下面用题目练一遍。": "Lee los ejemplos y luego prueba las preguntas.",
"语法课完成！": "¡Lección de gramática completada!",
"又练了一遍": "Practicado otra vez",
"继续学": "Seguir aprendiendo",
"回到学习路径": "Volver al itinerario",
"开始": "Empezar",
"再练一次": "Practicar otra vez",
"假名对应的汉字是哪一个？": "¿Qué kanji corresponde a estas kana?",
"这句话是什么意思？": "¿Qué significa esta frase?",
"这句话的日语怎么说？": "¿Cómo se dice esto en japonés?",
"听发音，选出正确的日语写法": "Escucha y elige la escritura japonesa correcta",
"选出正确的助词": "Elige la partícula correcta",
"「は」把已经知道的话题提到前面；「が」指出“是谁、是什么”的新信息，常用来回答疑问词。": "«は» presenta un tema ya conocido; «が» marca la información nueva (quién o qué) y suele responder a una palabra interrogativa.",
"「を」放在动词前面，表示动作直接作用的对象，比如“吃什么、读什么”。": "«を» va justo antes del verbo y marca el objeto de la acción: qué comes, qué lees.",
"「に」标记时间点，也标记去的地方、动作的对象。": "«に» marca un momento concreto y también el lugar al que se va o el destinatario de la acción.",
"「で」表示动作发生的地点，也表示使用的工具或交通手段。": "«で» marca el lugar donde ocurre la acción, o la herramienta o el transporte que se usa.",
"名词句：肯定用「です」，否定用「じゃありません」，过去用「でした」。": "Frases nominales: «です» para afirmar, «じゃありません» para negar, «でした» para el pasado.",
"动词礼貌体：现在和将来的肯定用「ます」，否定用「ません」。": "Verbos corteses: «ます» para presente y futuro afirmativo, «ません» para negativo.",
"讲过去：肯定用「ました」，否定用「ませんでした」。": "Pasado: «ました» para afirmar, «ませんでした» para negar.",
"「て形 + ください」用来请对方做某事，是最常用的请求句型。": "«forma て + ください» es la manera habitual de pedir a alguien que haga algo.",
"い形容词直接接名词；な形容词要先加「な」再接名词，修饰动词时用「に」。": "Los adjetivos en い van directamente antes del sustantivo; los adjetivos en な añaden «な» antes del nombre y «に» al modificar un verbo.",
"「いくら」问价格，「いくつ」问个数；量词跟着物品变：人用「人」，细长物用「本」，扁平物用「枚」。": "«いくら» pregunta el precio, «いくつ» la cantidad; el clasificador cambia según el objeto: 人 para personas, 本 para objetos alargados, 枚 para objetos planos.",
"我是学生。": "Soy estudiante.",
"谁是老师？": "¿Quién es el profesor?",
"吃面包。": "Comer pan.",
"读书。": "Leer un libro.",
"七点起床。": "Levantarse a las siete.",
"去学校。": "Ir a la escuela.",
"在图书馆学习。": "Estudiar en la biblioteca.",
"坐公交去。": "Ir en autobús.",
"这是书。": "Esto es un libro.",
"这不是书。": "Esto no es un libro.",
"每天学日语。": "Estudiar japonés todos los días.",
"今天不学习。": "Hoy no estudio.",
"昨天看了电影。": "Ayer vi una película.",
"昨天没来。": "Ayer no vine.",
"请稍等。": "Un momento, por favor.",
"请在这里写名字。": "Escribe tu nombre aquí, por favor.",
"这本书很有趣。": "Este libro es interesante.",
"是安静的房间。": "Es una habitación tranquila.",
"这个多少钱？": "¿Cuánto cuesta esto?",
"请给我三个苹果。": "Tres manzanas, por favor.",
"“这不是书”应该怎么说？": "¿Cómo se dice «esto no es un libro»?",
"“昨天没来”应该说：": "«Ayer no vine» se dice:",
"先完成前一节课，解锁这一课": "Termina la lección anterior para desbloquear esta",
"先完成大测试": "Termina primero el examen final",
"先完成本单元的 5 节课": "Termina primero las 5 lecciones de esta unidad",
"先通过全部 6 个单元小测": "Aprueba primero los seis exámenes de unidad",
"学习数据已导出": "Datos exportados",
"学习计划已生成，开始第 1 课吧": "Tu plan está listo: empieza por la lección 1",
"完成大测试后开放总复习": "El repaso completo se abre tras el examen final",
"已连接 Supabase，可以注册或登录了": "Supabase conectado: ya puedes registrarte o entrar",
"当前浏览器不支持语音朗读": "Este navegador no reproduce voz",
"旧进度已迁移到 Supabase，本地副本已删除": "Progreso antiguo movido a Supabase; la copia local se borró",
"没有找到旧版本地学习数据": "No se encontraron datos locales antiguos",
"没有找到这个本地账户": "No se encontró esa cuenta local",
"请登录另一个账户": "Inicia sesión con otra cuenta",
"迁移没有写入云端，本地数据仍然保留": "La migración no llegó a la nube: los datos locales siguen aquí",
"还没有足够的单词，先去上几节课": "Aún no hay palabras suficientes: haz algunas lecciones",
"这个单元已经通过啦": "Esta unidad ya está aprobada",
"难度已更新，下一节课生效": "Nivel actualizado: se aplica desde la próxima lección",
"开始总复习": "Empezar repaso completo",
"约 2 分钟": "unos 2 min",
"每轮总复习都会从 6 个单元各抽内容，大测试错题优先。": "Cada repaso toma de las seis unidades, primero los fallos del examen final.",
"复习完成！": "¡Repaso completado!",
"至少 8 位": "al menos 8 caracteres",
"答对了！": "¡Correcto!",
"漂亮！": "¡Muy bien!",
"就是它！": "¡Eso es!",
"再记一下": "Casi — recuérdalo",
"正确答案：": "Respuesta correcta: ",
    "听发音，选出它的意思": "Escucha y elige el significado",
    "把词语排成正确的句子": "Ordena las palabras",
    "这个日语是什么意思？": "¿Qué significa este japonés?",
    "这个词怎么读？": "¿Cómo se lee esta palabra?",
    "选择正确的日语说法": "Elige la expresión japonesa correcta",
    "选词填空，补全句子": "Completa la frase con la palabra correcta",
    "2–16 个字符，不能有空格": "2–16 caracteres, sin espacios",
    "30 节短课 · 随堂测试 · 单元小测 · 单词卡 · 场景化复习": "30 lecciones cortas · pruebas · exámenes de unidad · tarjetas · repaso temático",
    "30 节课之后，用一次测试检验，再针对错题复习。": "Tras 30 lecciones, un examen final y repaso de los errores.",
    "Supabase → Project Settings → API：复制 Project URL 与 publishable key（旧界面叫 anon / public）。这里只能放公开钥匙，绝不要填 service_role 或 secret key。": "Supabase → Project Settings → API: copia la URL del proyecto y la clave publishable (antes llamada anon / public). Solo claves públicas, nunca service_role ni secret.",
    "Supabase 云端": "Supabase en la nube",
    "XP 经验值": "XP",
    "arigatō · 谢谢": "arigatō · gracias",
    "eyJhbGciOi… 或 sb_publishable_…": "eyJhbGciOi… o sb_publishable_…",
    "← 上一张": "← Anterior",
    "← 返回上一步": "← Volver",
    "一点点积累起来的标记。": "Pequeñas marcas que vas acumulando.",
    "一直保持登录": "Seguir conectado",
    "下一张 →": "Siguiente →",
    "下载当前账户的 JSON 备份。": "Descarga una copia JSON de esta cuenta.",
    "不记录进度": "No cuenta para el progreso",
    "个人中心": "Perfil",
    "个单词": "palabras",
    "中文": "Chino",
    "主导航": "Navegación principal",
    "你主要想在什么场景用日语？": "¿Dónde vas a usar el japonés?",
    "你好，小明": "Hola, 小明",
    "你现在的日语水平？": "¿Cuál es tu nivel de japonés?",
    "你的昵称": "Tu apodo",
    "值得再看的单词": "Palabras que vale repasar",
    "先回学习路径": "Volver al itinerario",
    "先生": "profesor",
    "全部单元": "Todas las unidades",
    "再测一次": "Repetir",
    "再输入一次": "Repítela",
    "切换界面和释义语言，日语内容不变。": "Cambia el idioma de la interfaz y de los significados; el japonés no cambia.",
    "切换账号": "Cambiar de cuenta",
    "创建账户": "Crear cuenta",
    "加入复习": "Añadir al repaso",
    "单元": "Unidad",
    "单元小测": "Examen de unidad",
    "单词": "Palabras",
    "单词卡": "Tarjetas",
    "只填一次": "Rellenar una vez",
    "只看未掌握": "Solo no dominadas",
    "名前": "nombre",
    "场景词": "Palabra del tema",
    "处": "puntos",
    "复习": "Repaso",
    "复习小课": "Lección de repaso",
    "复习次数": "Sesiones de repaso",
    "复习覆盖范围": "Cobertura del repaso",
    "大测试与总复习": "Examen final y repaso general",
    "大测试错题": "Errores del examen final",
    "天": "días",
    "学习": "Aprender",
    "学习场景": "Tema",
    "学习次数": "Sesiones",
    "学习路径": "Itinerario",
    "学习难度": "Dificultad",
    "学过的单词": "Palabras aprendidas",
    "学过的单词都会自动收进这里。": "Cada palabra que aprendes aparece aquí.",
    "完成场景": "Temas completados",
    "完成课程": "Lecciones completadas",
    "密码": "Contraseña",
    "导出": "Exportar",
    "导出学习数据": "Exportar datos",
    "小": "pequeño",
    "小明": "Estudiante",
    "小明（用它和密码登录，也是页面上显示的名字）": "Estudiante (úsalo con tu contraseña; también es el nombre visible)",
    "已掌握": "Dominadas",
    "已掌握单词": "Palabras dominadas",
    "已连接 Supabase：账号与学习进度保存在云端。": "Conectado a Supabase: cuentas y progreso en la nube.",
    "底部导航": "Navegación inferior",
    "影响提示多少和每节练习数量，可随时调整。": "Ajusta cuántas pistas y ejercicios recibes; puedes cambiarlo cuando quieras.",
    "总复习": "Repaso general",
    "想一个昵称，它就是你的账号。进度保存到云端。": "Elige un apodo: ese será tu cuenta. El progreso se guarda en la nube.",
    "成就": "Logros",
    "我的": "Yo",
    "我的学习": "Mi aprendizaje",
    "所有学习数据保存在 Supabase 云端。": "Todos los datos están en Supabase.",
    "所有数据都属于当前账户，保存在 Supabase 云端。": "Todos los datos son de esta cuenta y se guardan en Supabase.",
    "把日语学成习惯。": "Haz del japonés un hábito.",
    "把薄弱的地方补上": "Refuerza lo débil",
    "按正确率和最近表现挑出来的。": "Elegidas por precisión y rendimiento reciente.",
    "新单词": "Palabra nueva",
    "旅行 · 零基础": "Viaje · Principiante",
    "旅行（场景决定附加词汇；更换场景需要重置计划，暂不提供）": "Viaje (el tema añade palabras; cambiarlo reiniciaría el plan, aún no disponible)",
    "日语小步": "Kotoba",
    "昵称": "Apodo",
    "昵称即账号，不需要邮箱；忘记密码只能重新注册。学习记录写入 Supabase 的 user_progress 表。": "El apodo es tu cuenta, sin correo. Si olvidas la contraseña, tendrás que registrarte de nuevo. Los datos van a la tabla user_progress de Supabase.",
    "暂停": "Pausar",
    "暂停并退出": "Pausar y salir",
    "标记已掌握": "Marcar como dominada",
    "检查": "Comprobar",
    "欢迎回来": "Bienvenido",
    "每天三分钟，": "Tres minutos al día,",
    "注册": "Registrarse",
    "注册并开始": "Registrarse y empezar",
    "点击卡片 / 空格翻面": "Toca la tarjeta / barra espaciadora para girar",
    "点击播放 · 可再听一次": "Toca para escuchar · puedes repetir",
    "点选下方词语，按顺序组成句子": "Toca las palabras de abajo para formar la frase",
    "用昵称和密码登录，不需要邮箱。": "Entra con tu apodo y contraseña, sin correo.",
    "田中": "Tanaka",
    "界面语言": "Idioma de la interfaz",
    "登录": "Entrar",
    "登录昵称": "Apodo de acceso",
    "看看单词卡": "Ver las tarjetas",
    "确认密码": "Confirmar contraseña",
    "答题正确率": "Precisión",
    "继续": "Continuar",
    "继续学习": "Seguir aprendiendo",
    "翻卡复习": "Voltea para repasar",
    "翻转卡片": "Girar la tarjeta",
    "记住它，等会儿会考到。": "Recuérdala: te la preguntaré luego.",
    "课程完成！": "¡Lección completada!",
    "账户": "Cuenta",
    "账户与学习进度保存在 Supabase 云端；本机只缓存登录状态。": "Cuentas y progreso se guardan en Supabase; el equipo solo cachea la sesión.",
    "起步：发音与寒暄 · 点击卡片翻回正面": "Sonidos y saludos · toca la tarjeta para volver",
    "输入密码": "Introduce la contraseña",
    "返回": "Volver",
    "返回修改": "Volver a editar",
    "这些内容会在复习里优先出现。": "Esto aparece primero en el repaso.",
    "进度会自动保存，下次登录继续。": "El progreso se guarda solo; sigue la próxima vez.",
    "连接 Supabase": "Conectar Supabase",
    "连接并测试": "Conectar y probar",
    "连续学习": "Racha",
    "连续学习天数": "Días de racha",
    "退出 / 切换账户": "Salir / cambiar de cuenta",
    "退出登录": "Cerrar sesión",
    "选择对应的日语说法": "Elige la forma japonesa",
    "重做随堂测试": "Repetir la prueba",
    "错题": "Errores",
    "随堂测试": "Prueba",
    "随堂测试差一点": "Casi pasaste la prueba",
    "题目会换一批": "Las preguntas cambiarán",
    "＿＿": "＿＿",
    "🔊 发音": "🔊 Pronunciar",
    "🔊 听发音": "🔊 Escuchar",
    "三日连续": "Racha de 3 días",
    "五十词": "Cincuenta palabras",
    "六单元全通": "Las seis unidades",
    "单元通关": "Unidad superada",
    "参加 30 课综合测试": "Hacer el examen final de 30 lecciones",
    "学过 50 个单词": "Aprender 50 palabras",
    "完成任意一节课": "Terminar cualquier lección",
    "完成大测试": "Completar el examen final",
    "第一课": "Primera lección",
    "连续学习 3 天": "Estudiar 3 días seguidos",
    "通过一次单元小测": "Aprobar un examen de unidad",
    "通过全部单元小测": "Aprobar todos los exámenes",
    "从问候和假名开始，罗马音全程提示，练习以选择为主。": "Empieza con saludos y kana, romanización siempre visible y sobre todo opción múltiple.",
    "强化听辨、读音和造句，练习更多、节奏更快。": "Más escucha, lectura y construcción de frases; más práctica y ritmo.",
    "有一点基础": "Algo de base",
    "能简单交流": "Conversación sencilla",
    "认识假名，减少罗马音提示，加入读音和造句练习。": "Conoce kana, menos romanización, añade lectura y frases.",
    "零基础": "Principiante",
    "一个人生活、天气、打扫和散步，最贴近每天的表达。": "Vivir solo, tiempo, limpieza y paseos: lo más cotidiano.",
    "从喜欢的动画和角色出发，学更口语、更有情绪的日语。": "Parte de tus animes y personajes favoritos para un japonés más coloquial y emotivo.",
    "从拉面店到屋台，用日语点餐、问味道和预约座位。": "De la ramen a los puestos callejeros: pedir, preguntar sabores, reservar.",
    "台词 · 声优 · 周边 · 圣地": "Frases · seiyū · merchandising · lugares míticos",
    "名片 · 会议 · 报价 · 出差": "Tarjetas · reuniones · presupuestos · viajes",
    "商务": "Negocios",
    "天气 · 家务 · 散步 · 朋友": "Tiempo · tareas · paseos · amigos",
    "把日语用在下一趟旅行里：车站、旅馆、餐厅和土特产店。": "Usa el japonés en tu próximo viaje: estaciones, posadas, restaurantes y tiendas.",
    "教室、社团、食堂和考试，校园生活里最常用的表达。": "Aulas, clubs, comedor y exámenes: lo básico del campus.",
    "日常": "Cotidiano",
    "校园": "Escuela",
    "点餐 · 味道 · 市场 · 预约": "Pedir · sabor · mercados · reservas",
    "美食": "Comida",
    "职场里的礼貌表达：名片、会议、拜访客户和写邮件。": "Lenguaje cortés en el trabajo: tarjetas, reuniones, visitas y correos.",
    "课堂 · 社团 · 食堂 · 考试": "Clases · clubs · comedor · exámenes",
    "问路 · 酒店 · 点餐 · 购物": "Direcciones · hotel · pedir · compras",
    "人际与情感": "Personas y emociones",
    "从第一句问候开始": "Desde el primer saludo",
    "出行与地点": "Moverse y lugares",
    "场景实战": "En situación real",
    "家人、朋友、邀请和心情": "Familia, amigos, invitaciones y ánimo",
    "把 30 节课用到真实对话里": "Usar las 30 lecciones en conversación real",
    "把一天用日语过一遍": "Un día entero en japonés",
    "时间与日常": "Tiempo y vida diaria",
    "点单、结账、说味道": "Pedir, pagar, describir sabores",
    "购物与餐厅": "Compras y restaurantes",
    "起步：发音与寒暄": "Sonidos y saludos",
    "问路、坐车、求助": "Preguntar el camino, viajar, pedir ayuda",
    "一天里最常用的寒暄": "Los saludos de cada día",
    "买衣服：尺寸、颜色、退货": "Comprar ropa: talla, color, devoluciones",
    "介绍家人和朋友": "Presentar familia y amigos",
    "介绍自己，说出身份": "Presentarte y decir quién eres",
    "借东西、等待、请求许可": "Pedir prestado, esperar, pedir permiso",
    "发出邀请、接受或拒绝": "Invitar, aceptar o rechazar",
    "在便利店问支付方式": "Preguntar cómo pagar en la tienda",
    "在店里指东西、买东西": "Señalar y comprar en la tienda",
    "换乘、站台、晚点": "Transbordos, andenes, retrasos",
    "旅行中的动作：到达、出发、住宿、拍照": "Acciones de viaje: llegar, salir, alojarse, fotografiar",
    "用形容词描述大小、贵贱和味道": "Describir tamaño, precio y sabor",
    "用日语打招呼、道谢和道歉": "Saludar, agradecer y disculparse",
    "看菜单、点单、结账": "Leer el menú, pedir, pagar",
    "礼貌地请求、回应和道歉": "Pedir, responder y disculparse con cortesía",
    "聊最近、工作、爱好，道别": "Hablar de lo reciente, trabajo, aficiones y despedirse",
    "认识常见食物，点数量": "Conocer comidas y cantidades",
    "认识餐桌和家里的常见名词": "Palabras de mesa y casa",
    "说交通工具和上下车": "Transportes, subir y bajar",
    "说今天、明天和星期": "Hoy, mañana y los días",
    "说出 1 到 5，点东西的数量": "Contar del 1 al 5 y pedir cantidades",
    "说出 6 到 10，问多少钱": "Contar del 6 al 10 y preguntar el precio",
    "说味道和喜好": "Hablar de sabores y gustos",
    "说开心、难过、累和担心": "Decir alegre, triste, cansado y preocupado",
    "说方向、远近": "Direcciones, cerca y lejos",
    "说时间和一天的时段": "Decir la hora y momentos",
    "说起床、睡觉、吃、喝、去、看": "Levantarse, dormir, comer, beber, ir, ver",
    "迷路、求助、请对方再说一次": "Perderse, pedir ayuda, pedir que repitan",
    "酒店入住、退房、房间设施": "Entrada, salida y servicios del hotel",
    "问地点在哪里": "Preguntar dónde está un lugar",
    "listen": "escuchar",
    "一": "uno",
    "一个": "uno (objeto)",
    "一起": "juntos",
    "七": "siete",
    "三": "tres",
    "上司": "jefe",
    "上映": "estreno",
    "下车": "bajarse",
    "不可以做…": "no se puede…",
    "不好意思／对不起": "lo siento / disculpe",
    "不擅长／不喜欢": "no se me da / no me gusta",
    "不／不是": "no / no es",
    "两个人": "dos personas",
    "乘坐": "montar",
    "九": "nueve",
    "买": "comprar",
    "二": "dos",
    "五": "cinco",
    "今天": "hoy",
    "会议": "reunión",
    "住宿": "alojamiento",
    "体育馆": "gimnasio",
    "作业": "tareas",
    "你": "tú",
    "你好": "hola",
    "使用": "usar",
    "便利店": "tienda de conveniencia",
    "便宜的": "barato",
    "借入": "tomar prestado",
    "借出": "prestar",
    "免税": "libre de impuestos",
    "入住": "registrarse",
    "全部": "todo",
    "八": "ocho",
    "公交": "autobús",
    "公司": "empresa",
    "公园": "parque",
    "六": "seis",
    "再一次": "otra vez",
    "再来一碗": "otro cuenco",
    "再见": "adiós",
    "再／又": "otra vez",
    "几号站台": "qué andén",
    "出发": "salida",
    "出差": "viaje de trabajo",
    "出租车": "taxi",
    "分": "minuto",
    "到达": "llegada",
    "前": "antes",
    "动漫": "anime",
    "医院": "hospital",
    "十": "diez",
    "午饭": "almuerzo",
    "半": "medio",
    "卖完了": "agotado",
    "卡": "tarjeta",
    "厕所": "aseo",
    "厨房": "cocina",
    "去": "ir",
    "去吧": "vamos",
    "取消": "cancelar",
    "可以做…": "se puede…",
    "右": "derecha",
    "吃": "comer",
    "合同": "contrato",
    "同事": "colega",
    "名字": "nombre",
    "名片": "tarjeta de visita",
    "后": "después",
    "周末": "fin de semana",
    "周边": "merchandising",
    "味道": "sabor",
    "咖啡": "café",
    "咖喱": "curry",
    "哥哥": "hermano mayor",
    "啤酒": "cerveza",
    "喜欢": "gustar",
    "喝": "beber",
    "四": "cuatro",
    "图书馆": "biblioteca",
    "圣地": "lugar mítico",
    "地图": "mapa",
    "声优": "seiyū",
    "多少钱": "cuánto",
    "多谢款待": "gracias por la comida",
    "多谢／你好（随意）": "gracias / hola (informal)",
    "大的": "grande",
    "天妇罗": "tempura",
    "天气": "tiempo",
    "套餐": "set",
    "女朋友": "novia",
    "好吃的": "delicioso",
    "姐姐": "hermana mayor",
    "学弟／学妹": "estudiante menor",
    "学校": "escuela",
    "学生": "estudiante",
    "学长／学姐": "estudiante mayor",
    "客户／合作方": "cliente / socio",
    "家": "casa",
    "家人": "familia",
    "对不起": "lo siento",
    "寿司": "sushi",
    "小卖部": "tienda escolar",
    "小的": "pequeño",
    "小票": "recibo",
    "尺寸": "talla",
    "展览会": "exposición",
    "工作": "trabajo",
    "左": "izquierda",
    "市场": "mercado",
    "帮助": "ayuda",
    "应援": "apoyo",
    "店": "tienda",
    "座位": "asiento",
    "开心": "feliz",
    "当然": "claro",
    "快乐": "feliz",
    "急行": "exprés",
    "感想": "impresión",
    "慢慢地": "despacio",
    "我": "yo",
    "我出门了": "me voy",
    "我回来了": "ya volví",
    "我开动了": "buen provecho",
    "截止日期": "fecha límite",
    "房间": "habitación",
    "打包／带走": "para llevar",
    "打扫": "limpiar",
    "护照": "pasaporte",
    "报价": "presupuesto",
    "担心": "preocupación",
    "拉面": "ramen",
    "拍（照）": "(hacer) fotos",
    "拜托了": "por favor",
    "拜访": "visita",
    "挑食": "quisquilloso",
    "换乘": "transbordo",
    "换钱": "cambiar dinero",
    "推荐": "recomendar",
    "搬家": "mudarse",
    "播出": "emisión",
    "收银台": "caja",
    "教室": "aula",
    "散步": "paseo",
    "料理": "cocina",
    "旅行": "viaje",
    "旅行团": "grupo turístico",
    "无线网络": "wifi",
    "日元": "yen",
    "日式旅馆": "ryokan",
    "早上": "mañana",
    "早上好": "Buenos días",
    "早餐": "desayuno",
    "早饭": "desayuno",
    "明天": "mañana",
    "明白": "entender",
    "星期一": "lunes",
    "昨天": "ayer",
    "是（礼貌体）": "ser (cortés)",
    "是／好的": "sí / vale",
    "晚上": "noche",
    "晚上好": "Buenas tardes",
    "晚安": "buenas noches",
    "晚点": "retraso",
    "景点": "lugar turístico",
    "最新一集": "último episodio",
    "最近": "últimamente",
    "有空": "libre",
    "朋友": "amigo",
    "本命／推的偶像": "idol favorito",
    "机场": "aeropuerto",
    "母亲": "madre",
    "每天": "cada día",
    "每站停车": "para en todas",
    "毕业": "graduarse",
    "水": "agua",
    "水（礼貌说法）": "agua (cortés)",
    "没关系": "no pasa nada",
    "洗衣服": "lavar ropa",
    "温泉": "aguas termales",
    "满座": "lleno",
    "点单": "pedir",
    "点（钟点）": "hora",
    "热的": "caliente",
    "照片": "foto",
    "爱好": "afición",
    "父亲": "padre",
    "特产": "souvenir",
    "独居生活": "vivir solo",
    "现在": "ahora",
    "现金": "efectivo",
    "甜的": "dulce",
    "电影": "película",
    "电车": "tren",
    "男朋友": "novio",
    "盘子": "plato",
    "直走": "todo recto",
    "看": "ver",
    "睡觉": "dormir",
    "社团活动": "actividad de club",
    "等": "esperar",
    "等待时间": "tiempo de espera",
    "筷子": "palillos",
    "米饭／饭": "arroz / comida",
    "精神好": "con energía",
    "累了": "cansado",
    "结账": "pagar",
    "老师": "profesor",
    "考试": "examen",
    "苦的": "amargo",
    "茶": "té",
    "菜单": "menú",
    "行李": "equipaje",
    "袋子": "bolsa",
    "观光": "turismo",
    "计划": "plan",
    "试穿": "probarse",
    "请": "por favor",
    "请给我": "deme por favor",
    "课": "lección",
    "谢谢": "gracias",
    "贵的／高的": "caro / alto",
    "资料": "documentos",
    "起床": "levantarse",
    "路边摊": "puesto callejero",
    "车票": "billete",
    "车站": "estación",
    "辛苦了": "buen trabajo",
    "辣的": "picante",
    "近的": "cercano",
    "这个": "este",
    "迷路": "perderse",
    "退房": "salir del hotel",
    "退货": "devolver",
    "邀请": "invitar",
    "那个": "ese",
    "酒店": "hotel",
    "钥匙": "llave",
    "附近／邻居": "cerca / vecino",
    "限定": "limitado",
    "难过": "triste",
    "雨": "lluvia",
    "非常": "muy",
    "面包": "pan",
    "音乐": "música",
    "预约": "reserva",
    "颜色": "color",
    "食堂": "comedor",
    "食欲": "apetito",
    "一起拍照吧。": "Hagamos una foto juntos.",
    "下个月搬家。": "Me mudaré el mes que viene.",
    "下周出差。": "Viajo por trabajo la semana que viene.",
    "下次再见吧。": "Hasta la próxima.",
    "今天下雨。": "Hoy llueve.",
    "今天也辛苦了。": "Buen trabajo también hoy.",
    "今天非常开心。": "Hoy estoy muy feliz.",
    "会议从三点开始。": "La reunión empieza a las tres.",
    "作业很多。": "Hay muchos deberes.",
    "你看最新一集了吗？": "¿Viste el último episodio?",
    "初次见面，我是公司的田中。": "Encantado, soy Tanaka de la empresa.",
    "初次见面，我是田中。": "Encantado, soy Tanaka.",
    "到车站怎么走？": "¿Cómo voy a la estación?",
    "可以拍照吗？": "¿Puedo hacer fotos?",
    "可以用卡支付吗？": "¿Puedo pagar con tarjeta?",
    "可以试穿吗？": "¿Puedo probármelo?",
    "吃早饭。": "Desayuno.",
    "吃早饭了吗？": "¿Desayunaste?",
    "合同截止日期是明天。": "La fecha límite del contrato es mañana.",
    "向上司汇报。": "Se lo reporto a mi jefe.",
    "和女朋友看电影。": "Veo una película con mi novia.",
    "图书馆很安静。": "La biblioteca es silenciosa.",
    "在公园散步。": "Paseo por el parque.",
    "在家喝咖啡。": "Bebo café en casa.",
    "在市场买东西。": "Compro en el mercado.",
    "在食堂吃午饭。": "Almuerzo en el comedor.",
    "坐电车。": "Tomo el tren.",
    "想预约两个人的座位。": "Quiero reservar para dos personas.",
    "我为推的偶像应援。": "Apoyo a mi idol favorito.",
    "我买了限定周边。": "Compré merchandising limitado.",
    "我喜欢甜的东西。": "Me gustan las cosas dulces.",
    "我喜欢辣的。": "Me gusta lo picante.",
    "我喜欢这部动漫。": "Me gusta este anime.",
    "我想买特产。": "Quiero comprar souvenirs.",
    "我想去巡圣地。": "Quiero visitar los lugares míticos.",
    "我把报价发过去。": "Enviaré el presupuesto.",
    "我是学生。": "Soy estudiante.",
    "我是来旅游的。": "Vengo de turismo.",
    "打扫房间。": "Limpio la habitación.",
    "找学长商量。": "Consulto con mi senior.",
    "早上好，教室见。": "Buenos días, nos vemos en clase.",
    "明天早上出发。": "Salgo mañana por la mañana.",
    "明天是星期一。": "Mañana es lunes.",
    "有什么推荐？": "¿Qué me recomienda?",
    "满座了，正在等位。": "Está lleno, estamos esperando.",
    "独居生活很不容易。": "Vivir solo es duro.",
    "现在是七点。": "Son las siete.",
    "考试结束了。": "El examen terminó.",
    "要一起去吗？": "¿Quieres venir?",
    "请借我一支笔。": "Préstame un bolígrafo.",
    "请再说一次。": "Repítalo, por favor.",
    "请在涩谷换乘。": "Haga transbordo en Shibuya.",
    "请直走。": "Siga recto, por favor.",
    "请给我一杯咖啡。": "Un café, por favor.",
    "请给我三个苹果。": "Tres manzanas, por favor.",
    "请给我两个寿司。": "Dos sushi, por favor.",
    "请给我筷子。": "Palillos, por favor.",
    "请给我这个。": "Este, por favor.",
    "请说说你的感想。": "Cuéntame tu impresión.",
    "车站在哪里？": "¿Dónde está la estación?",
    "这个可以免税吗？": "¿Esto está libre de impuestos?",
    "这个多少钱？": "¿Cuánto cuesta esto?",
    "这个蛋糕很好吃。": "Este pastel está delicioso.",
    "这是我的朋友。": "Este es mi amigo.",
    "这道菜很好吃。": "Este plato está delicioso.",
    "麻烦办理入住。": "Quisiera registrarme.",
    "餐厅预约、座位、打包": "Reservar, asientos, para llevar",
    "场景决定附加词汇；更换场景需要重置计划，暂不提供": "el tema decide las palabras extra; cambiarlo reiniciaría el plan, aún no disponible",
    "用它和密码登录，也是页面上显示的名字": "úsalo con tu contraseña; también es el nombre visible",
    "30 节课 / 6 次单元小测 / 1 次大测试 / 总复习": "30 lecciones / 6 exámenes de unidad / 1 examen final / repaso general",
    "本次可以接着学，关掉页面就重来": "puedes seguir en esta sesión; al cerrar la página empieza de cero",
    "点击卡片翻回正面": "toca la tarjeta para volver",
    "已加入重点复习": "añadido al repaso prioritario",
    "已标记掌握": "marcado como dominado",
    "未选择场景": "sin tema",
    "未选择难度": "sin nivel",
    "未选择": "sin definir",
    "学习者": "estudiante"
  }
};

const I18N_PATTERNS_RAW = {"en": [["^第 (\\d+) 课$", "Lesson $1"], ["^第 (\\d+) 单元$", "Unit $1"], ["^第 (\\d+) 步$", "Step $1"], ["^停在第 (\\d+) / (\\d+) 步$", "Stopped at step $1 of $2"], ["^加入于 (.+)$", "Joined $1"], ["^连续学习 (\\d+) 天$", "$1-day streak"], ["^已完成 (\\d+)/30 课$", "$1/30 lessons done"], ["^(\\d+)/30 课$", "$1/30 lessons"], ["^全部已掌握 (\\d+) 个$", "all $1 mastered"], ["^大测试得分（(\\d+)%）$", "Final score ($1%)"], ["^上次复习：(.+)$", "Last review: $1"], ["^单元小测 (\\d+)/(\\d+)$", "Unit test $1/$2"], ["^随堂测试 (\\d+)/(\\d+)$", "Quiz $1/$2"], ["^正确率 (\\d+)%$", "Accuracy $1%"], ["^答对 (\\d+)/(\\d+)，达到 (\\d+) 题就能通过。再试一次吧。$", "You got $1/$2 — $3 correct answers is the pass mark. Try again."], ["^场景：(.+)$", "Scenario: $1"], ["^难度：(.+)$", "Level: $1"], ["^你好，(.+)$", "Hi, $1"], ["^(\\d+) 处错题$", "$1 mistakes"], ["^标黄的课含「(.+)」场景词$", "Highlighted lessons add “$1” words"], ["^金色课程包含「(.+)」场景词汇和例句；每 5 节课后有一次单元小测，错题会生成单独的复习小课。$", "Gold lessons include “$1” words and sentences; after every 5 lessons there is a unit test, and mistakes get their own review lesson."], ["^(\\d+) 张$", "$1 cards"], ["^(\\d+) 个$", "$1"], ["^(.+)（(.+)）$", "$1 ($2)"]], "fr": [["^第 (\\d+) 课$", "Leçon $1"], ["^第 (\\d+) 单元$", "Unité $1"], ["^第 (\\d+) 步$", "Étape $1"], ["^停在第 (\\d+) / (\\d+) 步$", "Arrêté à l'étape $1 sur $2"], ["^加入于 (.+)$", "Inscrit le $1"], ["^连续学习 (\\d+) 天$", "$1 jours d'affilée"], ["^已完成 (\\d+)/30 课$", "$1/30 leçons terminées"], ["^(\\d+)/30 课$", "$1/30 leçons"], ["^全部已掌握 (\\d+) 个$", "$1 maîtrisés"], ["^大测试得分（(\\d+)%）$", "Score final ($1 %)"], ["^上次复习：(.+)$", "Dernière révision : $1"], ["^单元小测 (\\d+)/(\\d+)$", "Test d'unité $1/$2"], ["^随堂测试 (\\d+)/(\\d+)$", "Quiz $1/$2"], ["^正确率 (\\d+)%$", "Précision $1 %"], ["^答对 (\\d+)/(\\d+)，达到 (\\d+) 题就能通过。再试一次吧。$", "Tu as $1/$2 — il faut $3 bonnes réponses pour valider. Réessaie."], ["^场景：(.+)$", "Thème : $1"], ["^难度：(.+)$", "Niveau : $1"], ["^你好，(.+)$", "Bonjour, $1"], ["^(\\d+) 处错题$", "$1 erreurs"], ["^标黄的课含「(.+)」场景词$", "Les leçons surlignées ajoutent des mots « $1 »"], ["^金色课程包含「(.+)」场景词汇和例句；每 5 节课后有一次单元小测，错题会生成单独的复习小课。$", "Les leçons dorées incluent mots et phrases « $1 » ; après 5 leçons, un test d'unité, et les erreurs donnent une leçon de révision."], ["^(\\d+) 张$", "$1 cartes"], ["^(\\d+) 个$", "$1"], ["^(.+)（(.+)）$", "$1 ($2)"]], "ko": [["^第 (\\d+) 课$", "$1과"], ["^第 (\\d+) 单元$", "$1단원"], ["^第 (\\d+) 步$", "$1단계"], ["^停在第 (\\d+) / (\\d+) 步$", "$1 / $2 단계에서 멈춤"], ["^加入于 (.+)$", "가입 $1"], ["^连续学习 (\\d+) 天$", "$1일 연속"], ["^已完成 (\\d+)/30 课$", "$1/30과 완료"], ["^(\\d+)/30 课$", "$1/30과"], ["^全部已掌握 (\\d+) 个$", "모두 숙달 $1개"], ["^大测试得分（(\\d+)%）$", "종합 시험 점수($1%)"], ["^上次复习：(.+)$", "최근 복습: $1"], ["^单元小测 (\\d+)/(\\d+)$", "단원 평가 $1/$2"], ["^随堂测试 (\\d+)/(\\d+)$", "확인 퀴즈 $1/$2"], ["^正确率 (\\d+)%$", "정답률 $1%"], ["^答对 (\\d+)/(\\d+)，达到 (\\d+) 题就能通过。再试一次吧。$", "$1/$2 정답 — $3문제를 맞히면 통과입니다. 다시 도전해 보세요."], ["^场景：(.+)$", "테마: $1"], ["^难度：(.+)$", "난이도: $1"], ["^你好，(.+)$", "안녕, $1"], ["^(\\d+) 处错题$", "오답 $1개"], ["^标黄的课含「(.+)」场景词$", "노란 수업에 「$1」 테마 단어가 들어 있습니다"], ["^金色课程包含「(.+)」场景词汇和例句；每 5 节课后有一次单元小测，错题会生成单独的复习小课。$", "노란 수업에는 「$1」 테마 단어와 예문이 들어 있습니다. 5과마다 단원 평가가 있고, 오답은 별도의 복습 수업이 됩니다."], ["^(\\d+) 张$", "$1장"], ["^(\\d+) 个$", "$1개"], ["^(.+)（(.+)）$", "$1 ($2)"]], "es": [["^第 (\\d+) 课$", "Lección $1"], ["^第 (\\d+) 单元$", "Unidad $1"], ["^第 (\\d+) 步$", "Paso $1"], ["^停在第 (\\d+) / (\\d+) 步$", "Parado en el paso $1 de $2"], ["^加入于 (.+)$", "Se unió el $1"], ["^连续学习 (\\d+) 天$", "racha de $1 días"], ["^已完成 (\\d+)/30 课$", "$1/30 lecciones hechas"], ["^(\\d+)/30 课$", "$1/30 lecciones"], ["^全部已掌握 (\\d+) 个$", "$1 dominadas"], ["^大测试得分（(\\d+)%）$", "Puntuación final ($1%)"], ["^上次复习：(.+)$", "Último repaso: $1"], ["^单元小测 (\\d+)/(\\d+)$", "Examen de unidad $1/$2"], ["^随堂测试 (\\d+)/(\\d+)$", "Prueba $1/$2"], ["^正确率 (\\d+)%$", "Precisión $1%"], ["^答对 (\\d+)/(\\d+)，达到 (\\d+) 题就能通过。再试一次吧。$", "Acertaste $1/$2 — necesitas $3 para aprobar. Inténtalo otra vez."], ["^场景：(.+)$", "Tema: $1"], ["^难度：(.+)$", "Nivel: $1"], ["^你好，(.+)$", "Hola, $1"], ["^(\\d+) 处错题$", "$1 errores"], ["^标黄的课含「(.+)」场景词$", "Las lecciones doradas añaden palabras de «$1»"], ["^金色课程包含「(.+)」场景词汇和例句；每 5 节课后有一次单元小测，错题会生成单独的复习小课。$", "Las lecciones doradas incluyen palabras y frases de «$1»; cada 5 lecciones hay un examen y los errores generan una lección de repaso."], ["^(\\d+) 张$", "$1 tarjetas"], ["^(\\d+) 个$", "$1"], ["^(.+)（(.+)）$", "$1 ($2)"]]};
const I18N_PATTERNS = { en: [], fr: [], ko: [], es: [] };
Object.keys(I18N_PATTERNS_RAW).forEach(function (k) {
  I18N_PATTERNS[k] = I18N_PATTERNS_RAW[k].map(function (p) { return [new RegExp(p[0]), p[1]]; });
  var EXTRA_PATTERNS = {"en": [["^「(.+)」已标记掌握$", "“$1” marked as mastered"], ["^「(.+)」已加入重点复习$", "“$1” added to priority review"]], "fr": [["^「(.+)」已标记掌握$", "« $1 » marqué comme maîtrisé"], ["^「(.+)」已加入重点复习$", "« $1 » ajouté à la révision prioritaire"]], "ko": [["^「(.+)」已标记掌握$", "「$1」 숙달 표시"], ["^「(.+)」已加入重点复习$", "「$1」 중점 복습에 추가"]], "es": [["^「(.+)」已标记掌握$", "«$1» marcada como dominada"], ["^「(.+)」已加入重点复习$", "«$1» añadida al repaso prioritario"]]};
  Object.keys(EXTRA_PATTERNS).forEach(function (k) {
    I18N_PATTERNS[k] = (I18N_PATTERNS[k] || []).concat(EXTRA_PATTERNS[k].map(function (p) { return [new RegExp(p[0]), p[1]]; }));
  });
  ["en","fr","ko","es"].forEach(function (k) { I18N_PATTERNS[k].push([new RegExp("^正确答案：(.+)$"), "$1"]); });
  var SAVE_ERR = {"en": "Cloud save failed: $1", "fr": "Échec de la sauvegarde : $1", "ko": "클라우드 저장 실패: $1", "es": "Error al guardar en la nube: $1"};
  ["en","fr","ko","es"].forEach(function (k) { I18N_PATTERNS[k].push([new RegExp("^云端保存失败：(.+)$"), SAVE_ERR[k]]); });
  var GRAM_PAT = {
    en: ["Grammar · $1", "Grammar $1 · $2", "$1/$2 grammar points", "$1 / $2 done", "$1 examples", "$1 multiple-choice questions", "Retry what you missed · $1", "The $1 you missed — once more"],
    fr: ["Grammaire · $1", "Grammaire $1 · $2", "$1/$2 points de grammaire", "$1 / $2 terminés", "$1 exemples", "$1 questions à choix", "Refaire les erreurs · $1", "Les $1 ratés — encore une fois"],
    ko: ["문법 · $1", "문법 $1 · $2", "$1/$2 문법 포인트", "$1 / $2 완료", "$1개 예문", "$1문제 선택", "틀린 문제 다시 풀기 · $1", "방금 틀린 $1문제, 한 번 더"],
    es: ["Gramática · $1", "Gramática $1 · $2", "$1/$2 puntos de gramática", "$1 / $2 hechos", "$1 ejemplos", "$1 preguntas de opción", "Repetir los fallos · $1", "Los $1 que fallaste, otra vez"]
  };
  ["en","fr","ko","es"].forEach(function (k) {
    var g = GRAM_PAT[k];
    I18N_PATTERNS[k].push([new RegExp("^语法 · (.+)$"), g[0]]);
    I18N_PATTERNS[k].push([new RegExp("^语法 (\\d+) · (.+)$"), g[1]]);
    I18N_PATTERNS[k].push([new RegExp("^(\\d+)/(\\d+) 个语法点$"), g[2]]);
    I18N_PATTERNS[k].push([new RegExp("^(\\d+)\\s*/\\s*(\\d+) 已完成$"), g[3]]);
    I18N_PATTERNS[k].push([new RegExp("^(\\d+) 个例句$"), g[4]]);
    I18N_PATTERNS[k].push([new RegExp("^(\\d+) 道选择题$"), g[5]]);
    I18N_PATTERNS[k].push([new RegExp("^错题再练一遍 · (.+)$"), g[6]]);
    I18N_PATTERNS[k].push([new RegExp("^刚才错的 (\\d+) 题，再练一遍$"), g[7]]);
    var DONE_SUF = { en: " / $1 done", fr: " / $1 terminés", ko: " / $1 완료", es: " / $1 hechos" };
    I18N_PATTERNS[k].push([new RegExp("^\\s*/\\s*(\\d+) 已完成$"), DONE_SUF[k]]);
  });
  var MORE_PATTERNS = {"en": ["Continue: $1", "Continue: last session"], "fr": ["Reprendre : $1", "Reprendre : la dernière session"], "ko": ["이어서: $1", "이어서: 지난 학습"], "es": ["Continuar: $1", "Continuar: la última sesión"]};
  ["en","fr","ko","es"].forEach(function (k) {
    I18N_PATTERNS[k].push([new RegExp("^继续：(.+)$"), MORE_PATTERNS[k][0]]);
    I18N_PATTERNS[k].push([new RegExp("^继续：$"), MORE_PATTERNS[k][0].replace("$1", "").trim()]);
    I18N_PATTERNS[k].push([new RegExp("^已加入重点复习$"), ({"en":"Already in priority review","fr":"Déjà dans la révision prioritaire","ko":"이미 중점 복습에 있음","es":"Ya está en el repaso prioritario"})[k]]);
  });
});

function readLang() {
  try {
    const v = localStorage.getItem(LANG_KEY);
    if (v && LANGS[v]) return v;
  } catch (e) {}
  if (user && user.profile && LANGS[user.profile.lang]) return user.profile.lang;
  return 'zh';
}

function localeOf() {
  return (LANGS[LANG] || LANGS.zh).locale;
}

function translateCore(core, depth) {
  depth = depth || 0;
  const table = I18N[LANG];
  if (!table) return core;
  if (Object.prototype.hasOwnProperty.call(table, core)) return table[core];
  const pats = I18N_PATTERNS[LANG] || [];
  for (let i = 0; i < pats.length; i++) {
    const hit = pats[i][0].exec(core);
    if (!hit) continue;
    if (hit.length === 1) return core.replace(pats[i][0], pats[i][1]);
    let out = pats[i][1];
    for (let g = 1; g < hit.length; g++) {
      const part = hit[g] == null ? '' : String(hit[g]);
      out = out.split('$' + g).join(translateCore(part, depth + 1));
    }
    return out;
  }
  if (depth < 2) {
    // 「A · B」并列句：逐段翻译
    if (core.indexOf(' · ') > 0) {
      const parts = core.split(' · ');
      const tr = parts.map(p => translateCore(p, depth + 1));
      if (tr.some((v, i) => v !== parts[i])) return tr.join(' · ');
    }
    // 「…（补充）」括号句
    const paren = /^(.+)（(.+)）$/.exec(core);
    if (paren) {
      const a = translateCore(paren[1], depth + 1);
      const b = translateCore(paren[2], depth + 1);
      if (a !== paren[1] || b !== paren[2]) return a + ' (' + b + ')';
    }
    // 「数字 + 单位」：单位用词典翻，数字原样保留
    const nu = /^([0-9][0-9.,\/]*)\s*([^0-9].*)$/.exec(core);
    if (nu) {
      const unit = translateCore(nu[2], depth + 1);
      if (unit !== nu[2]) return nu[1] + ' ' + unit.trim();
    }
  }
  return core;
}

function trText(raw) {
  if (typeof raw !== 'string' || !raw) return raw;
  if (!/[\u4e00-\u9fff]/.test(raw)) return raw;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
  const lead = m[1], core = m[2], trail = m[3];
  if (!core) return raw;
  const out = translateCore(core);
  return out === core ? raw : lead + out + trail;
}

const langNodeCache = new WeakMap();
function localizeTextNode(node) {
  const cur = node.nodeValue;
  const rec = langNodeCache.get(node);
  const src = (rec && rec.out === cur) ? rec.src : cur;
  const next = trText(src);
  langNodeCache.set(node, { src: src, out: next });
  if (next !== cur) node.nodeValue = next;
}

const LANG_ATTRS = ['placeholder', 'aria-label', 'title'];
function localizeAttrs(el) {
  for (let i = 0; i < LANG_ATTRS.length; i++) {
    const name = LANG_ATTRS[i];
    const raw = el.getAttribute(name);
    if (raw == null || !/[\u4e00-\u9fff]/.test(raw)) continue;
    const bag = el.__lang || (el.__lang = {});
    const rec = bag[name];
    const src = (rec && rec.out === raw) ? rec.src : raw;
    const next = trText(src);
    bag[name] = { src: src, out: next };
    if (next !== raw) el.setAttribute(name, next);
  }
}

const LANG_SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1 };
function localizeNode(node) {
  if (!node) return;
  if (node.nodeType === 3) { localizeTextNode(node); return; }
  if (node.nodeType !== 1) return;
  if (LANG_SKIP[node.tagName]) return;
  if (node.hasAttribute && node.hasAttribute('data-jp')) return;
  localizeAttrs(node);
  let child = node.firstChild;
  while (child) {
    const next = child.nextSibling;
    localizeNode(child);
    child = next;
  }
}

let langObserver = null, langQueued = false;
function localizeNow() {
  const root = document.getElementById('app');
  if (root) localizeNode(root);
}
function queueLocalize() {
  if (langQueued) return;
  langQueued = true;
  const run = () => { langQueued = false; localizeNow(); };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else setTimeout(run, 16);
}

function syncLangPickers() {
  const a = document.getElementById('lang-select');
  if (a) a.value = LANG;
  const b = document.getElementById('profile-lang');
  if (b) b.value = LANG;
}

function applyLang(code) {
  LANG = LANGS[code] ? code : 'zh';
  document.documentElement.setAttribute('lang', LANG);
  localizeNow();
  syncLangPickers();
  if (langObserver) { langObserver.disconnect(); langObserver = null; }
  const root = document.getElementById('app');
  if (root && typeof MutationObserver === 'function') {
    langObserver = new MutationObserver(queueLocalize);
    langObserver.observe(root, { childList: true, subtree: true, characterData: true });
  }
}

function setLang(code) {
  const next = LANGS[code] ? code : 'zh';
  try { localStorage.setItem(LANG_KEY, next); } catch (e) {}
  if (user && user.profile) { user.profile.lang = next; saveDB(); }
  applyLang(next);
  const appScreen = document.getElementById('screen-app');
  if (user && user.profile && user.profile.onboarded && appScreen && !appScreen.hidden) {
    showView(currentView);
  }
}

/* 界面语言的选项（个人中心用） */
function langOptionsHTML() {
  return Object.keys(LANGS).map(k =>
    `<option value="${k}" ${LANG === k ? 'selected' : ''}>${LANGS[k].label}</option>`).join('');
}
//（注：内容由AI生成）

