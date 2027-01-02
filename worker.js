/**
 * Trae + WorkBuddy + Qoder 每日签到 —— Cloudflare Worker（单文件）
 *
 * 一个 Worker 同时管理三个平台的每日签到：一套部署、一个控制台、一条定时任务。
 * 三个平台各自独立完成登录态维护与签到，账号数据存在同一个 KV 里，
 * 按 trae: / wb: / qoder: 前缀隔离，互不干扰。
 *
 * 代码结构（四段）：
 *   1. Trae 模块      设备身份、抖音扫码授权、签到与积分查询
 *   2. WorkBuddy 模块 扫码授权、令牌轮换、签到
 *   3. Qoder 模块     设备授权（PKCE）、令牌续期、活动领取（国内版）
 *   4. 外壳           绑定适配 + 路由分发 + 控制台页面
 *
 * 环境绑定（三个平台共用一个 KV，按 trae: / wb: / qoder: 前缀隔离）：
 *
 *   KV 绑定    KV            （一个命名空间即可）
 *   Secret     MASTER_KEY    32 字节随机值的 base64，三个平台共用
 *   Secret     ADMIN_TOKEN   控制台登录密码
 *   Secret     CRON_SECRET   （可选）/cron 独立口令，缺省回落到 ADMIN_TOKEN
 *
 * 只认这几个名字，不需要按平台拆成多份绑定。
 *
 * 路由：
 *   /                     控制台（Trae / WorkBuddy / Qoder 三个标签页）
 *   /cron                 定时入口，三个平台依次签到
 *   /api/ping             密码校验
 *   /api/run-all          三个平台一起签
 *   /trae/api/*           Trae 的管理接口
 *   /wb/api/*             WorkBuddy 的管理接口
 *   /qoder/api/*          Qoder 的管理接口
 *   /oauth/callback       Trae 扫码回调（授权链接里写死这个路径，必须在根）
 *
 * Cron 配置（Cloudflare 的 cron 走 UTC，比北京时间慢 8 小时）：
 *   北京 08:10 = UTC 00:10    crons = ["10 0 * * *"]
 *   北京 10:20 = UTC 02:20    crons = ["20 2 * * *"]   ← 给 Qoder 补的一轮
 * 第一轮把三个平台各跑一遍；Qoder 的活动每天 10:00 后才下发，
 * 所以第二轮专门兜它，前两个平台当天已签会自动跳过。
 * 签到本身是幂等的（今天签过就跳过），想多兜几次只是在数组里多加一条时间。
 */


/* ================================================================== */
/* 模块一：Trae —— 设备身份 / 扫码授权 / 签到 */
/* ================================================================== */

const Trae = (() => {
const API = 'https://api.trae.cn';

const EP = {
  claim: '/trae/api/v2/ug/checkin_credits/claim',
  status: '/trae/api/v2/ug/checkin_credits/status',
  entitle: '/trae/api/v2/pay/user_current_entitlement_list',
  entitleGlobal: '/trae/api/v1/pay/user_current_entitlement_list',
  exchange: '/trae/api/v3/oauth/ExchangeToken',
  exchangeLegacy: 'https://api.trae.com.cn/cloudide/api/v3/trae/oauth/ExchangeToken',
  globalExchange: '/cloudide/api/v3/trae/oauth/ExchangeToken',
};

/* 国内版 / 国际版（trae.ai）：域名、授权页、版本号、设备号长度都不同。
   国际版走 SG / US 两套部署，续期和余额查询分别有各自的 host。
   注意：官方国际版目前没有每日签到页面（状态接口 404），
   hasCheckin=false 时只刷新令牌、查余额，不硬刷签到接口。 */
const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    api: API,
    authorize: 'https://www.trae.cn',
    userRegion: 'CN',
    appVersion: '3.3.100',
    pluginVersion: '2.3.83560',
    deviceDigits: 15,
    hasCheckin: true,
    authHosts: ['https://api.trae.cn'],
    usageHosts: ['https://api.trae.cn'],
  },
  intl: {
    key: 'intl',
    name: '国际版',
    api: 'https://api-sg-central.trae.ai',
    authorize: 'https://www.trae.ai',
    userRegion: '',
    appVersion: '3.5.51',
    pluginVersion: '2.3.62834',
    deviceDigits: 19,
    hasCheckin: false,
    authHosts: ['https://growsg-normal.trae.ai', 'https://api-sg-central.trae.ai', 'https://api-us-east.trae.ai'],
    usageHosts: ['https://api-sg-central.trae.ai', 'https://api-us-east.trae.ai'],
  },
};
const regionOf = (key) => REGIONS[key] || REGIONS.cn;

const CLIENT_ID_IDE = 'ono9krqynydwx5';
const CLIENT_ID_OLD = 'en1oxy7wnw8j9n';
const IDE_VERSION = '1.107.1';
const UA = 'Trae/' + IDE_VERSION;

/* 扫码登录（网页授权）用到的固定参数，随官网版本更新而变 */
const AUTHORIZE_BASE = 'https://www.trae.cn';
const OAUTH_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
const OAUTH_APP_VERSION = '3.3.100';
const OAUTH_PLUGIN_VERSION = '2.3.83560';

/* 回调地址：官网只认 http://127.0.0.1:<端口>，换成域名（包括 localhost、https、无端口）
   都会让登录页立刻显示「登录失败 · 网络错误」，与扫码无关。
   所以固定指向本机一个没有服务的端口：登录完成后浏览器会停在一个打不开的页面，
   用户把地址栏里的整段链接粘回控制台即可完成绑定。 */
const CALLBACK_LOCAL = 'http://127.0.0.1:17388/authorize';
/* Trae 产品线的授权参数：client_id 与 platform 必须成对，随官网版本更新而变 */
const TRAE_LINE = { authFrom: 'trae', clientId: 'ono9krqynydwx5', platform: 'IDE_PC', label: 'Trae' };
const LOGIN_TTL = 900; // 登录会话 15 分钟
const LOGIN_LATEST = 'login:latest';

const REQ_BODY = '{"req_source": 1}';
const CODE_OK = 0;
const CODE_ALREADY = 9095;
const CODE_RATE = 9074;
const AUTH_FAIL_CODES = [1001, 1002, 401, 403];
const COOLDOWN_MIN = 55;
const PEAK_COOLDOWN_MIN = 12;

/* ------------------------------------------------------------------ */
/* 编码工具                                                            */
/* ------------------------------------------------------------------ */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64encode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(String(str).replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncode(buf) {
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

function randomId(bytes = 12) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomHex(bytes = 16) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

/** 定长比较，避免口令被时序侧信道猜出来 */
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a ?? ''));
  const y = enc.encode(String(b ?? ''));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/* 加密：AES-256-GCM + 每条记录随机 salt，密钥由主密钥 HKDF 派生        */
/* ------------------------------------------------------------------ */

async function deriveKey(env, salt) {
  const raw = env.TRAE_MASTER_KEY;
  if (!raw) throw new Error('缺少 MASTER_KEY');

  let master;
  try {
    master = b64decode(raw.trim());
  } catch {
    throw new Error('MASTER_KEY 不是合法 base64');
  }
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节（base64 后 44 字符）');

  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('trae-signin/v1/account') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function sealRecord(env, obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(env, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, s: b64encode(salt), i: b64encode(iv), d: b64encode(ct) });
}

async function openRecord(env, text) {
  const box = JSON.parse(text);
  if (box.v !== 1) throw new Error('不认识的记录版本');
  const key = await deriveKey(env, b64decode(box.s));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(box.i) }, key, b64decode(box.d));
  return JSON.parse(dec.decode(pt));
}

/* ------------------------------------------------------------------ */
/* ECDSA：P-256 / SHA-256，输出 base64(DER)，低 s 归一化               */
/* ------------------------------------------------------------------ */

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function pemToDer(pem) {
  const body = String(pem)
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s+/g, '');
  return b64decode(body);
}

function bytesToBig(bytes) {
  let h = '';
  for (const b of bytes) h += b.toString(16).padStart(2, '0');
  return h ? BigInt('0x' + h) : 0n;
}

function bigToBytes(x) {
  let h = x.toString(16);
  if (h.length % 2) h = '0' + h;
  const out = [];
  for (let i = 0; i < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2), 16));
  return Uint8Array.from(out);
}

/** DER INTEGER：去前导零，最高位为 1 时补 0x00 保证正整数 */
function derInt(bytes) {
  const arr = Array.from(bytes);
  let i = 0;
  while (i < arr.length - 1 && arr[i] === 0) i++;
  let v = arr.slice(i);
  if (v.length === 0 || (v[0] & 0x80)) v = [0, ...v];
  return [0x02, v.length, ...v];
}

/** DER SEQUENCE { INTEGER r, INTEGER s } —— 长度均 < 128，单字节长度即可 */
function derSig(rBytes, sBytes) {
  const body = derInt(rBytes).concat(derInt(sBytes));
  return Uint8Array.from([0x30, body.length, ...body]);
}

/** 简易 DER TLV 读取，只解决本文件需要的结构 */
function derNext(buf, i) {
  const tag = buf[i++];
  let len = buf[i++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let k = 0; k < n; k++) len = len * 256 + buf[i++];
  }
  return { tag, val: buf.subarray(i, i + len), next: i + len };
}

/** 从 SEC1（BEGIN EC PRIVATE KEY）里取私钥标量 */
function sec1Scalar(pem) {
  const der = pemToDer(pem);
  const outer = derNext(der, 0);
  if (outer.tag !== 0x30) throw new Error('SEC1 私钥结构异常');
  let i = 0;
  let d = null;
  while (i < outer.val.length) {
    const node = derNext(outer.val, i);
    if (node.tag === 0x04 && !d) d = node.val;
    i = node.next;
  }
  if (!d) throw new Error('SEC1 私钥里没找到私钥标量');
  return d;
}

/** 从 SPKI 公钥里取 P-256 的 x / y */
function spkiPoint(pem) {
  const der = pemToDer(pem);
  const outer = derNext(der, 0);
  if (outer.tag !== 0x30) throw new Error('公钥结构异常');
  const alg = derNext(outer.val, 0);
  const bits = derNext(outer.val, alg.next);
  if (bits.tag !== 0x03 || bits.val[0] !== 0 || bits.val[1] !== 0x04) {
    throw new Error('公钥不是未压缩的 P-256 点');
  }
  return { x: bits.val.subarray(2, 34), y: bits.val.subarray(34, 66) };
}

const ecdsaAlg = { name: 'ECDSA', namedCurve: 'P-256' };

/** 导入设备私钥：优先 PKCS#8，失败则按 SEC1 + 公钥补 x/y 走 JWK */
async function importPrivateKey(pem, pubPem) {
  if (!pem) throw new Error('缺少设备私钥');
  try {
    return await crypto.subtle.importKey('pkcs8', pemToDer(pem), ecdsaAlg, false, ['sign']);
  } catch (e) {
    if (!pubPem) throw new Error('私钥不是 PKCS#8，且没有公钥可用于 SEC1 转换');
    const d = sec1Scalar(pem);
    const { x, y } = spkiPoint(pubPem);
    return crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', d: b64urlEncode(d), x: b64urlEncode(x), y: b64urlEncode(y), ext: true },
      ecdsaAlg,
      false,
      ['sign']
    );
  }
}

/** 签名 canonical 串，返回 base64(DER)。低 s 归一化，与官方客户端的算法对齐。 */
async function ecSign(pem, data, pubPem) {
  const key = await importPrivateKey(pem, pubPem);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data));
  let r = bytesToBig(raw.subarray(0, 32));
  let s = bytesToBig(raw.subarray(32));
  if (s > P256_N >> 1n) s = P256_N - s; // 低 s 归一化
  return b64encode(derSig(bigToBytes(r), bigToBytes(s)));
}

/* ------------------------------------------------------------------ */
/* 与 Trae 服务端交互                                                   */
/* ------------------------------------------------------------------ */

async function traeFetch(path, { method = 'POST', headers = {}, body = '{}', timeout = 20000 } = {}) {
  const url = path.startsWith('http') ? path : API + path;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : body,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON 响应留给调用方从 text 里看 */
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/** 签到/积分接口通用头：缺设备头会被服务端拒成 9074 */
function ugHeaders(token, acct) {
  const region = regionOf(acct?.region);
  const h = {
    Authorization: 'Cloud-IDE-JWT ' + token,
    'User-Agent': UA,
    'Content-Type': 'application/json',
  };
  if (region.userRegion) h['X-User-Region'] = region.userRegion;
  const did = String(acct?.deviceId ?? '').trim();
  if (did) h['x-device-id'] = did;
  h['x-device-type'] = String(acct?.deviceType || 'Windows');
  h['x-os-version'] = String(acct?.osVersion || '10.0.19045');
  h['x-app-version'] = region.key === 'cn' ? IDE_VERSION : region.appVersion;
  const brand = String(acct?.deviceBrand ?? '').trim();
  if (brand) h['x-device-brand'] = brand;
  return h;
}

/** 国际版余额查询头：IDE 的整套设备/应用头，和官网网页端一致 */
function globalHeaders(token, acct) {
  const region = regionOf(acct?.region);
  const h = {
    ...ugHeaders(token, acct),
    'X-Cloudide-Token': token,
    'x-ide-token': token,
    'x-app-id': OAUTH_APP_ID,
    'x-ide-version': region.appVersion,
    'x-ide-version-code': '20260401',
    'x-ide-version-type': 'stable',
    'x-system-type': 'Windows',
  };
  const uid = String(acct?.uid || '').trim();
  if (uid) h['x-uid'] = uid;
  const mid = String(acct?.machineId || '').trim();
  if (mid) h['x-machine-id'] = mid;
  return h;
}

/** 从 JWT 里取过期时间（秒）。兼容自定义声明 TokenExpireAt（秒/毫秒都可能） */
function jwtExp(token) {
  try {
    const json = JSON.parse(dec.decode(b64urlDecode(String(token).split('.')[1])));
    let v = Number(json.exp || json.TokenExpireAt || 0) || 0;
    if (v > 1e12) v = Math.floor(v / 1000); // 毫秒归一化
    return v;
  } catch {
    return 0;
  }
}

/** 构造设备证明 (DeviceProof, DeviceInfo) */
async function buildProof(acct, path, clientId, platformCode, refreshToken) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = randomHex(16);
  const canonical = ['POST', path, clientId, refreshToken, String(ts), nonce].join('\n');
  const signature = await ecSign(acct.privateKeyPem, enc.encode(canonical), acct.publicKeyPem);
  return {
    proof: { Timestamp: ts, Nonce: nonce, Signature: signature },
    info: {
      DeviceID: String(acct.deviceId || ''),
      MachineID: String(acct.machineId || ''),
      PlatformCode: platformCode,
      DeviceType: 'PC',
      DeviceName: String(acct.deviceName || 'PC'),
      DeviceModel: String(acct.deviceModel || ''),
      ClientVersion: IDE_VERSION,
      DevicePublicKey: String(acct.publicKeyPem || ''),
      DeviceBrand: String(acct.deviceBrand || ''),
      DeviceCPU: '',
      OSInfo: String(acct.osInfo || 'Windows'),
      OSVersion: String(acct.osVersion || '10.0.19045'),
    },
  };
}

function explainRefreshErr(json, text) {
  const err = (json?.ResponseMetadata?.Error) || {};
  const code = err.Code;
  const msg = (err.Data && err.Data['__Message.error']) || err.Message || String(text).slice(0, 200);
  const hint =
    {
      20101: 'refreshToken 已失效或被别处轮换，请删掉该账号重新扫码登录',
      10101: 'refreshToken 与当前产品线不匹配，请用对应按钮重新扫码登录',
      20405: '服务端要求设备证明，但该账号缺少设备密钥，请删掉后重新扫码登录',
      20403: '设备密钥与令牌不匹配，请删掉该账号重新扫码登录',
    }[code] || '';
  return `code=${code ?? '?'} ${msg}${hint ? '（' + hint + '）' : ''}`;
}

/**
 * 用 refreshToken 换新的双令牌。
 * 主接口要求设备证明，按「钥匙 × 产品线」三组组合依次尝试；
 * 账号没有设备材料时只能走备用端点（大概率失败，但报错更具体）。
 */
async function refreshTokens(acct) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) throw new Error('账号没有 refreshToken');
  const region = regionOf(acct.region);
  if (region.key === 'intl') return refreshGlobalTokens(acct, region, rt);

  const hasKeys = !!(acct.privateKeyPem && acct.publicKeyPem);

  if (!hasKeys) {
    const body = JSON.stringify({
      ClientID: CLIENT_ID_OLD,
      RefreshToken: rt,
      ClientSecret: '-',
      UserID: '',
    });
    const r = await traeFetch(EP.exchangeLegacy, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      body,
    });
    const token = r.json?.Result?.Token;
    if (r.status >= 400 || !token) throw new Error('刷新令牌失败: ' + explainRefreshErr(r.json, r.text));
    return {
      accessToken: token,
      refreshToken: r.json.Result.RefreshToken || rt,
    };
  }

  const combos = [
    [acct.clientId || CLIENT_ID_IDE, acct.platformCode || 'IDE_PC'],
    [CLIENT_ID_OLD, 'IDE_PC'],
    [CLIENT_ID_OLD, 'SOLO_PC'],
  ].filter((v, i, arr) => arr.findIndex((x) => x[0] === v[0] && x[1] === v[1]) === i);

  let lastErr = null;
  for (const [clientId, platformCode] of combos) {
    let built;
    try {
      built = await buildProof(acct, EP.exchange, clientId, platformCode, rt);
    } catch (e) {
      throw new Error('设备签名失败（检查设备私钥）: ' + e.message);
    }
    const body = JSON.stringify({
      ClientID: clientId,
      ClientSecret: '',
      RefreshToken: rt,
      DeviceInfo: built.info,
      DeviceProof: built.proof,
      IDEVersion: IDE_VERSION,
    });
    const r = await traeFetch(EP.exchange, {
      headers: { 'x-cloudide-token': '' },
      body,
    });
    const token = r.json?.Result?.Token;
    if (r.status < 400 && token) {
      return { accessToken: token, refreshToken: r.json.Result.RefreshToken || rt };
    }
    lastErr = explainRefreshErr(r.json, r.text);
    // 只有「不匹配」类错误才值得换一组钥匙，其它错误直接抛
    const raw = String(r.text || '');
    if (!raw.includes('10101') && !raw.includes('20403')) break;
  }
  throw new Error('刷新令牌失败: ' + (lastErr || '未知错误'));
}

/**
 * 国际版续期：没有设备绑定的 ExchangeToken，直接走 /cloudide/api/v3/trae/oauth/ExchangeToken。
 * 每次续期都会换发新的 refreshToken，旧的同时作废，调用方必须立刻落盘。
 */
async function refreshGlobalTokens(acct, region, rt) {
  const hosts = [];
  if (acct.authHost) hosts.push(hostBase(acct.authHost));
  for (const h of region.authHosts) if (!hosts.includes(h)) hosts.push(h);

  let lastErr = null;
  for (const host of hosts) {
    const body = JSON.stringify({
      ClientID: acct.clientId || CLIENT_ID_IDE,
      RefreshToken: rt,
      ClientSecret: '-',
      UserID: '',
    });
    const r = await traeFetch(host + EP.globalExchange, {
      headers: { Accept: 'application/json', 'User-Agent': 'Trae/' + region.appVersion },
      body,
    });
    const res = r.json?.Result || r.json?.result || r.json || {};
    const token = res.Token || res.token;
    if (r.status < 400 && token) {
      const info = res.UserInfo || res.userInfo || {};
      return {
        accessToken: token,
        refreshToken: res.RefreshToken || res.refreshToken || rt,
        regionInfo: String(info.AIRegion || info.Region || info.region || ''),
        uid: String(info.UserID || info.userId || ''),
        name: String(info.ScreenName || info.screenName || ''),
      };
    }
    lastErr = explainRefreshErr(r.json, r.text);
    // 401/403/10101 这类才是令牌本身失效；其它错误继续换区域 host 试
    const raw = String(r.text || '');
    if (r.status === 401 || raw.includes('20101')) break;
  }
  throw new Error('刷新令牌失败: ' + (lastErr || '未知错误'));
}

/** 提交签到：0 成功 / 9095 今日已签 / 9074 限流 */
async function claim(token, acct) {
  const region = regionOf(acct?.region);
  const url = (region.key === 'cn' ? API : region.api) + EP.claim;
  const r = await traeFetch(url, { headers: ugHeaders(token, acct), body: REQ_BODY });
  if (!r.json) return { status: r.status, code: '?', msg: String(r.text).slice(0, 160), points: null };
  const data = r.json.data;
  const points = data && typeof data === 'object' ? data.points ?? null : null;
  return {
    status: r.status,
    code: r.json.code ?? -1,
    msg: r.json.message || String(r.text).slice(0, 160),
    points,
  };
}

/** 查询今日签到状态：checked_in / credits */
async function statusOf(token, acct) {
  const region = regionOf(acct?.region);
  const url = (region.key === 'cn' ? API : region.api) + EP.status;
  const r = await traeFetch(url, { headers: ugHeaders(token, acct), body: REQ_BODY });
  if (!r.json) return { ok: false, code: '?', raw: String(r.text).slice(0, 160) };
  if (r.status >= 400) return { ok: false, code: r.json.code ?? -1, raw: String(r.text).slice(0, 160) };
  return {
    ok: true,
    checked: r.json.checked_in === true,
    credits: typeof r.json.credits === 'number' ? r.json.credits : null,
    enable: r.json.enable ?? null,
    code: r.json.code ?? -1,
  };
}

/** 国际版余额：美元计费包里 basic+bonus 减去已用 */
function dollarBalance(d) {
  const root = d?.data || d || {};
  const packs = root.user_entitlement_pack_list || [];
  const pack = packs.find((p) => p?.usage || p?.entitlement_base_info?.quota);
  const quota = pack?.entitlement_base_info?.quota || {};
  const basic = Number(quota.basic_usage_limit || 0);
  const bonus = Number(quota.bonus_usage_limit || 0);
  const used = Number(pack?.usage?.basic_usage_amount || 0);
  const usedBonus = Number(pack?.usage?.bonus_usage_amount || 0);
  if (basic + bonus > 0) return Math.max(basic + bonus - used - usedBonus, 0);
  return null;
}

/** 查积分余额：国内版优先 usage_summary，再按 entitlement 包求和兜底；国际版查美元计费包 */
async function creditsOf(token, acct) {
  const region = regionOf(acct?.region);
  if (region.key === 'intl') {
    for (const host of region.usageHosts) {
      try {
        const r = await traeFetch(host + EP.entitleGlobal, {
          headers: globalHeaders(token, acct),
          body: '{}',
        });
        if (!r.json || r.status >= 400) continue;
        if (r.json.code && String(r.json.code) !== '0') continue;
        const bal = dollarBalance(r.json);
        if (bal != null) return bal;
      } catch {
        /* 换下一个区域 host */
      }
    }
    return null;
  }
  const r = await traeFetch(EP.entitle, { headers: ugHeaders(token, acct), body: '{"require_usage": true}' });
  const d = r.json;
  if (!d) return null;
  const root = d.data || d;
  const us = root.usage_summary || {};
  const total = Number(us.total_amount || 0);
  const used = Number(us.consumed_amount || 0);
  if (total > 0) return total - used;
  const packs = root.user_entitlement_pack_list || [];
  let sum = 0;
  let found = false;
  for (const p of packs) {
    const limit = Number(p?.entitlement_base_info?.quota?.credits_limit || 0);
    const consumed = Number(p?.usage?.credits_amount || 0);
    if (limit > 0) {
      found = true;
      sum += Math.max(limit - consumed, 0);
    }
  }
  return found ? sum : null;
}

/* ------------------------------------------------------------------ */
/* KV 读写                                                             */
/* ------------------------------------------------------------------ */

const acctKey = (id) => `acct:${id}`;
const INDEX_KEY = 'index:accounts';

async function listAccounts(env) {
  const raw = await env.TRAE_KV.get(INDEX_KEY);
  return raw ? JSON.parse(raw) : [];
}

async function saveIndex(env, list) {
  await env.TRAE_KV.put(INDEX_KEY, JSON.stringify(list));
}

async function getAccount(env, id) {
  const raw = await env.TRAE_KV.get(acctKey(id));
  if (!raw) return null;
  return openRecord(env, raw);
}

async function putAccount(env, acct) {
  await env.TRAE_KV.put(acctKey(acct.id), await sealRecord(env, acct));
}

/* ------------------------------------------------------------------ */
/* 时间与账号状态辅助                                                   */
/* ------------------------------------------------------------------ */

const bjDay = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const bjHour = (ms = Date.now()) => new Date(ms + 8 * 3600e3).getUTCHours();

/** 早窗（北京时间 0 点）冷却更短，好让下一轮还能在窗口里补签 */
function cooldownMinutes() {
  return bjHour() === 0 ? PEAK_COOLDOWN_MIN : COOLDOWN_MIN;
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false } = {}) {
  const now = Date.now();
  const today = bjDay(now);
  const base = { id: acct.id, label: acct.label };

  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.ceil((acct.cooldownUntil - now) / 60000);
    return { ...base, state: 'cooldown', msg: `限流冷却中，约 ${left} 分钟` };
  }

  if (!force && acct.lastOkDate === today) {
    return { ...base, state: 'skipped', msg: '今日已完成' };
  }

  // 1) 拿一个可用的 accessToken：还没过期就直接用，避免无谓轮换
  let token = String(acct.accessToken || '');
  const exp = jwtExp(token);
  const usable = token && (!exp || exp * 1000 - now > 120000);

  if (!usable) {
    try {
      const t = await refreshTokens(acct);
      token = t.accessToken;
      acct.refreshToken = t.refreshToken;
      acct.accessToken = token;
      acct.accessExp = jwtExp(token);
      acct.tokenRefreshedAt = now;
      if (t.regionInfo) acct.regionInfo = t.regionInfo;
      if (t.uid && !acct.uid) acct.uid = t.uid;
      await putAccount(env, acct); // 先落盘：令牌链不能断
    } catch (e) {
      acct.lastState = 'token_dead';
      acct.lastMsg = e.message;
      acct.lastRun = now;
      await putAccount(env, acct);
      return { ...base, state: 'token_dead', msg: e.message };
    }
  }

  // 国际版目前官方没有每日签到：先探一次状态接口，通了就按正常流程走，404 就只查余额
  const region = regionOf(acct.region);
  if (!region.hasCheckin) {
    const st = await statusOf(token, acct).catch(() => null);
    if (!st || !st.ok || st.enable === false) {
      const bal = await creditsOf(token, acct).catch(() => null);
      acct.lastRun = now;
      acct.lastState = 'unavailable';
      acct.lastMsg = 'Trae 国际版未提供每日签到';
      acct.credits = bal ?? acct.credits ?? null;
      acct.cooldownUntil = 0;
      await putAccount(env, acct);
      return { ...base, state: 'unavailable', msg: acct.lastMsg, credits: acct.credits ?? null };
    }
    if (st.checked === true) {
      acct.lastRun = now;
      acct.lastState = 'already';
      acct.lastMsg = '今日已签';
      acct.lastOkDate = today;
      acct.credits = st.credits ?? acct.credits ?? null;
      acct.checkedIn = true;
      acct.cooldownUntil = 0;
      await putAccount(env, acct);
      return { ...base, state: 'already', msg: '今日已签', credits: acct.credits ?? null };
    }
  }

  // 2) 提交签到（鉴权类错误刷新一次再试）
  let res = await claim(token, acct);

  if (AUTH_FAIL_CODES.includes(res.code)) {
    try {
      const t = await refreshTokens(acct);
      token = t.accessToken;
      acct.refreshToken = t.refreshToken;
      acct.accessToken = token;
      acct.accessExp = jwtExp(token);
      if (t.regionInfo) acct.regionInfo = t.regionInfo;
      if (t.uid && !acct.uid) acct.uid = t.uid;
      await putAccount(env, acct);
      res = await claim(token, acct);
    } catch (e) {
      acct.lastState = 'token_dead';
      acct.lastMsg = e.message;
      acct.lastRun = now;
      await putAccount(env, acct);
      return { ...base, state: 'token_dead', msg: e.message };
    }
  }

  acct.lastRun = now;

  // 3) 限流：换个假设备号也没用，9074 会原样返回，按账号冷却等下轮
  if (res.code === CODE_RATE || res.status === 429 || res.status >= 500) {
    const mins = cooldownMinutes();
    acct.cooldownUntil = now + mins * 60000;
    acct.lastState = 'rate';
    acct.lastMsg = `限流 9074，冷却 ${mins} 分钟`;
    await putAccount(env, acct);
    return { ...base, state: 'rate', msg: acct.lastMsg };
  }

  // 4) 今日已签
  if (res.code === CODE_ALREADY) {
    acct.lastState = 'already';
    acct.lastMsg = '今日已签';
    acct.lastOkDate = today;
    acct.cooldownUntil = 0;
    const st = await statusOf(token, acct).catch(() => null);
    if (st?.ok) {
      acct.credits = st.credits ?? acct.credits ?? null;
      acct.checkedIn = true;
    }
    await putAccount(env, acct);
    return { ...base, state: 'already', msg: '今日已签', credits: acct.credits ?? null };
  }

  // 5) 其它失败
  if (res.code !== CODE_OK) {
    acct.lastState = 'error';
    acct.lastMsg = `签到失败 code=${res.code} ${res.msg ?? ''}`.trim();
    await putAccount(env, acct);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }

  // 6) code=0 未必真到账：用同一 deviceId 回查 checked_in 是否翻转
  let confirmed = false;
  let credits = null;
  try {
    const st = await statusOf(token, acct);
    if (st.ok) {
      confirmed = st.checked === true;
      credits = st.credits;
    }
  } catch {
    /* 回查失败按未确认处理，交给下轮 cron */
  }

  if (!confirmed) {
    const bal = await creditsOf(token, acct).catch(() => null);
    acct.lastState = 'pending';
    acct.lastMsg = '已提交，但回查未确认，等下轮再试';
    acct.credits = bal ?? credits ?? acct.credits ?? null;
    acct.cooldownUntil = now + 12 * 60000;
    await putAccount(env, acct);
    return { ...base, state: 'pending', msg: acct.lastMsg, credits: acct.credits ?? null };
  }

  const bal = await creditsOf(token, acct).catch(() => null);
  acct.lastState = 'checked';
  acct.lastMsg = res.points ? `+${res.points} 积分` : '签到成功';
  acct.lastOkDate = today;
  acct.lastCredit = res.points ?? null;
  acct.totalCredit = (acct.totalCredit ?? 0) + (Number(res.points) || 0);
  acct.totalSigned = (acct.totalSigned ?? 0) + 1;
  acct.credits = bal ?? credits ?? acct.credits ?? null;
  acct.checkedIn = true;
  acct.cooldownUntil = 0;
  await putAccount(env, acct);

  return {
    ...base,
    state: 'checked',
    msg: acct.lastMsg,
    credits: acct.credits ?? null,
    points: res.points ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 页面与鉴权辅助                                                       */
/* ------------------------------------------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function requireAdmin(request, env) {
  const url = new URL(request.url);
  const given =
    request.headers.get('X-Admin-Token') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    url.searchParams.get('token');
  if (!env.ADMIN_TOKEN) return { ok: false, res: json({ error: '未配置 ADMIN_TOKEN' }, 500) };
  if (!timingSafeEqual(given, env.ADMIN_TOKEN)) return { ok: false, res: json({ error: '登录密码不正确' }, 401) };
  return { ok: true };
}

function requireCron(request, env) {
  const secret = env.CRON_SECRET || env.ADMIN_TOKEN;
  const url = new URL(request.url);
  const given = request.headers.get('X-Cron-Secret') || url.searchParams.get('key');
  if (!secret) return { ok: false, res: json({ error: '未配置 CRON_SECRET / ADMIN_TOKEN' }, 500) };
  if (!timingSafeEqual(given, secret)) return { ok: false, res: json({ error: '口令不对' }, 401) };
  return { ok: true };
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function handleRemove(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  await env.TRAE_KV.delete(acctKey(id));
  const list = (await listAccounts(env)).filter((x) => x.id !== id);
  await saveIndex(env, list);
  return json({ ok: true, removed: id });
}

/** 禁用 / 启用账号：禁用的账号不参与签到与播报，数据保留 */
async function handleDisable(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  const acct = await getAccount(env, id);
  if (!acct) return json({ error: '账号不存在' }, 404);
  acct.disabled = body.disabled === undefined ? !acct.disabled : !!body.disabled;
  await putAccount(env, acct);
  return json({ ok: true, id, disabled: !!acct.disabled });
}

/** 改备注：昵称取不到时就靠这个，改成什么由用户定 */
async function handleRename(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  const label = String(body.label ?? '').trim().slice(0, 40);
  if (!id) return json({ error: '缺少 id' }, 400);
  if (!label) return json({ error: '备注不能为空' }, 400);

  const acct = await getAccount(env, id);
  if (!acct) return json({ error: '账号不存在' }, 404);
  acct.label = label;
  await putAccount(env, acct);

  const list = await listAccounts(env);
  await saveIndex(env, list.map((x) => (x.id === id ? { ...x, label } : x)));
  return json({ ok: true, id, label });
}

async function handleList(request, env) {
  const list = await listAccounts(env);
  const out = [];
  const now = Date.now();
  const today = bjDay(now);

  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (!a) continue;
    out.push({
      id: a.id,
      label: a.label,
      region: regionOf(a.region).key,
      regionName: regionOf(a.region).name,
      lastState: a.lastState,
      lastMsg: a.lastMsg,
      lastRun: a.lastRun ? new Date(a.lastRun + 8 * 3600e3).toISOString().replace('Z', ' +08:00') : null,
      lastOkDate: a.lastOkDate ?? null,
      lastCredit: a.lastCredit ?? null,
      credits: typeof a.credits === 'number' ? Math.round(a.credits * 100) / 100 : null,
      totalCredit: a.totalCredit ?? 0,
      totalSigned: a.totalSigned ?? 0,
      cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
      disabled: !!a.disabled,
      hasKeys: !!(a.privateKeyPem && a.publicKeyPem),
      hasDevice: !!String(a.deviceId || '').trim(),
      // 服务端当场判定，避免前端拿历史状态跨天残留
      today,
      signedToday: a.lastOkDate === today,
      ranToday: a.lastRun ? bjDay(a.lastRun) === today : false,
      // 令牌与私钥永不下发
    });
  }
  return json({ count: out.length, today, accounts: out });
}

async function handleRun(request, env, force) {
  const list = await listAccounts(env);
  const results = [];
  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (!a || a.disabled) continue;
    try {
      const r = await signinOne(env, a, { force });
      results.push({ ...r, credits: r.credits ?? a.credits ?? null });
    } catch (e) {
      results.push({ id: a.id, label: a.label, state: 'error', msg: e.message, credits: a.credits ?? null });
    }
  }
  return json({
    at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => ['already', 'skipped'].includes(r.state)).length,
    failed: results.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
    cooling: results.filter((r) => ['rate', 'cooldown', 'pending'].includes(r.state)).length,
    results,
  });
}

/* ------------------------------------------------------------------ */
/* 扫码登录（网页授权 → 换令牌）                                        */
/*                                                                     */
/* 账号只能通过扫码添加，不涉及任何本地客户端：                         */
/*   1. 现场生成 P-256 设备密钥对 + 随机 deviceId                       */
/*   2. 拼 /authorization 链接，回调地址固定为 127.0.0.1:<端口>          */
/*   3. 用户用抖音扫码；官网只往本机地址回送 AuthCode                    */
/*   4. 把那段回调链接粘回控制台，用 AuthCode + PKCE + 设备公钥换令牌    */
/*                                                                     */
/* 设备身份由 Worker 自己生成，续期时的设备证明也由自己签名。            */
/* ------------------------------------------------------------------ */

const b64std = (buf) => b64encode(buf);

function toPem(der, label) {
  const b = b64std(der);
  const lines = b.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

/** 生成一套全新的设备身份（私钥 PKCS#8、公钥 SPKI） */
async function genDeviceIdentity() {
  const kp = await crypto.subtle.generateKey(ecdsaAlg, true, ['sign', 'verify']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', kp.privateKey);
  const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
  return {
    privateKeyPem: toPem(pkcs8, 'PRIVATE KEY'),
    publicKeyPem: toPem(spki, 'PUBLIC KEY'),
  };
}

/** 数字设备号，首位非 0，与客户端 device_id 形态一致（国内 15 位，国际 19 位） */
function genDeviceId(digits = 15) {
  const n = digits === 19 ? 19 : 15;
  const a = crypto.getRandomValues(new Uint8Array(n));
  let s = String(1 + (a[0] % 9));
  for (let i = 1; i < n; i++) s += String(a[i] % 10);
  return s;
}

/** PKCE：verifier 用 64 位 hex，challenge = base64url(SHA256(verifier)) */
async function pkcePair() {
  const verifier = randomHex(32);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return { verifier, challenge: b64urlEncode(digest) };
}

/** URL 编码：保留 '/'，空格转成 %20 */
function qsQuote(v) {
  return encodeURIComponent(String(v)).replace(/%2F/g, '/');
}

function buildAuthorizeUrl(o, region) {
  const reg = region || regionOf(o.region);
  const params = [
    ['login_version', '1'],
    ['auth_from', o.authFrom],
    ['login_channel', 'native_ide'],
    ['plugin_version', reg.pluginVersion || OAUTH_PLUGIN_VERSION],
    ['auth_type', 'local'],
    ['client_id', o.clientId],
    ['redirect', '0'],
    ['login_trace_id', o.trace],
    ['auth_callback_url', o.callback],
    ['machine_id', o.machineId],
    ['device_id', o.deviceId],
    ['x_device_id', o.deviceId],
    ['x_machine_id', o.machineId],
    ['x_device_brand', 'PC'],
    ['x_device_type', 'Windows'],
    ['x_os_version', '10.0.19045'],
    ['x_env', ''],
    ['x_app_version', reg.appVersion || OAUTH_APP_VERSION],
    ['x_app_type', 'stable'],
    ['code_challenge', o.challenge],
    ['code_challenge_method', 'S256'],
    ['channel_name', 'common'],
  ];
  return (reg.authorize || AUTHORIZE_BASE) + '/authorization?' + params.map(([k, v]) => k + '=' + qsQuote(v)).join('&');
}

function hostBase(h) {
  const s = String(h || '').trim();
  if (!s) return 'https://api.trae.cn';
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, '');
  return 'https://' + s.replace(/\/+$/, '');
}

/** 递归找 token 字段：兑换响应外层结构各版本不一致 */
function deepFind(obj, keys, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return '';
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const v of Object.values(obj)) {
    const r = deepFind(v, keys, depth + 1);
    if (r) return r;
  }
  return '';
}

const ACCESS_KEYS = ['AccessToken', 'access_token', 'token', 'Jwt', 'JWT'];
const REFRESH_KEYS = ['RefreshToken', 'refresh_token'];

/* 用户资料的字段名各版本不统一，按可能性从高到低找昵称 */
const NICK_KEYS = [
  'Nickname', 'nickname', 'NickName', 'nick_name',
  'UserName', 'userName', 'user_name', 'username',
  'ScreenName', 'screen_name',
  'DisplayName', 'displayName', 'display_name',
  'Name', 'name',
];

/** 递归找昵称：只认上面这些字段，避免误抓 DeviceName 之类的值 */
function pickNickname(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  for (const k of NICK_KEYS) {
    const v = obj[k];
    if (typeof v === 'string') {
      const s = v.trim();
      // 跳过设备/平台口径的通用值，它们不是昵称
      if (s && s.length <= 32 && !/^(pc|windows|web|ide|trae|unknown)$/i.test(s)) return s;
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const r = pickNickname(v, depth + 1);
      if (r) return r;
    }
  }
  return '';
}

/** 令牌是 JWT 时，载荷里常常带昵称；只取来当备注，不校验签名 */
function nicknameFromJwt(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return '';
  try {
    return pickNickname(JSON.parse(dec.decode(b64urlDecode(parts[1]))));
  } catch {
    return '';
  }
}

function describeExchangeErr(json, text, status) {
  const err = json?.ResponseMetadata?.Error || json?.error || {};
  const code = err.Code ?? json?.code;
  const msg =
    (err.Data && err.Data['__Message.error']) ||
    err.Message ||
    json?.message ||
    json?.msg ||
    String(text || '').slice(0, 160);
  return `code=${code ?? '?'} ${msg} (HTTP ${status})`;
}

/**
 * AuthCode → 双令牌。后端有几套不同版本的兑换端点，按下面顺序逐个尝试：
 *   主端点 DeviceInfo → 备用端点 AuthCode → 备用端点 Code
 * 这几步都不需要设备私钥，只要设备公钥已登记。
 */
async function exchangeAuthCode({ authCode, verifier, device, clientId, platform, host, region }) {
  const reg = region || regionOf('cn');
  const dev = {
    DeviceID: String(device.deviceId || ''),
    MachineID: String(device.machineId || ''),
    PlatformCode: platform,
    DeviceType: 'PC',
    DeviceName: 'PC',
    DeviceModel: '',
    ClientVersion: reg.appVersion || OAUTH_APP_VERSION,
    DevicePublicKey: String(device.publicKeyPem || ''),
    DeviceBrand: '',
    DeviceCPU: '',
    OSInfo: 'Windows',
    OSVersion: '10.0.19045',
  };

  const baseHeaders = {
    Accept: '*/*',
    'User-Agent': 'Trae/' + (reg.appVersion || OAUTH_APP_VERSION),
    'x-device-id': dev.DeviceID,
    'x-app-id': OAUTH_APP_ID,
    'x-platform-code': platform,
  };

  if (reg.key === 'intl') {
    const hosts = [];
    if (host) hosts.push(hostBase(host));
    for (const h of reg.authHosts) if (!hosts.includes(h)) hosts.push(h);
    const errors = [];
    for (const h of hosts) {
      const body = JSON.stringify({
        ClientID: clientId,
        AuthCode: authCode,
        CodeVerifier: verifier,
        DeviceInfo: dev,
        IDEVersion: reg.appVersion,
      });
      const r = await traeFetch(h + EP.exchange, {
        method: 'POST',
        headers: { ...baseHeaders, 'x-cloudide-token': '' },
        body,
      });
      const refreshToken = deepFind(r.json, REFRESH_KEYS);
      const accessToken = deepFind(r.json, ACCESS_KEYS);
      if (refreshToken) {
        return { tokens: { refreshToken, accessToken }, tag: 'GlobalDeviceInfo', name: pickNickname(r.json) || nicknameFromJwt(accessToken) };
      }
      errors.push(`GlobalDeviceInfo(${h}): ${describeExchangeErr(r.json, r.text, r.status)}`);
    }
    throw new Error('登录失败 → ' + errors.join(' | '));
  }

  const variants = [
    {
      tag: 'DeviceInfo',
      url: hostBase(host) + EP.exchange,
      headers: { ...baseHeaders, 'x-cloudide-token': '' },
      body: {
        ClientID: clientId,
        AuthCode: authCode,
        CodeVerifier: verifier,
        DeviceInfo: dev,
        IDEVersion: OAUTH_APP_VERSION,
      },
    },
    {
      tag: 'AuthCode',
      url: EP.exchangeLegacy,
      headers: baseHeaders,
      body: {
        ClientID: clientId,
        AuthCode: authCode,
        CodeVerifier: verifier,
        DeviceID: dev.DeviceID,
        PlatformCode: platform,
      },
    },
    {
      tag: 'Code',
      url: EP.exchangeLegacy,
      headers: baseHeaders,
      body: {
        ClientID: clientId,
        Code: authCode,
        CodeVerifier: verifier,
        DeviceID: dev.DeviceID,
        PlatformCode: platform,
      },
    },
  ];

  const errors = [];
  for (const v of variants) {
    const { status, json, text } = await traeFetch(v.url, {
      method: 'POST',
      headers: v.headers,
      body: JSON.stringify(v.body),
    });
    const refreshToken = deepFind(json, REFRESH_KEYS);
    const accessToken = deepFind(json, ACCESS_KEYS);
    if (refreshToken) {
      // 兑换响应偶尔带用户资料，能拿到昵称就直接当备注
      return { tokens: { refreshToken, accessToken }, tag: v.tag, name: pickNickname(json) || nicknameFromJwt(accessToken) };
    }
    if (accessToken) {
      errors.push(`${v.tag}: 响应只有 AccessToken，没有 RefreshToken（无法续期）${describeExchangeErr(json, text, status)}`);
    } else {
      errors.push(`${v.tag}: ${describeExchangeErr(json, text, status)}`);
    }
  }
  throw new Error('登录失败 → ' + errors.join(' | '));
}

const loginKey = (trace) => `login:${trace}`;

async function putLoginSession(env, sess) {
  await env.TRAE_KV.put(loginKey(sess.trace), await sealRecord(env, sess), { expirationTtl: LOGIN_TTL });
  await env.TRAE_KV.put(LOGIN_LATEST, sess.trace, { expirationTtl: LOGIN_TTL });
}

async function getLoginSession(env, trace) {
  const raw = await env.TRAE_KV.get(loginKey(trace));
  if (!raw) return null;
  try {
    return await openRecord(env, raw);
  } catch {
    return null;
  }
}

/** 把扫码换到的令牌落成账号（设备密钥随账号一起加密保存，供续期签名） */
async function saveScannedAccount(env, { label, refreshToken, accessToken, device, clientId, platform, region, regionInfo, authHost, uid }) {
  const rt = String(refreshToken || '').trim();
  if (!rt) throw new Error('登录响应里没有 refreshToken');

  const id = randomId(9);
  const reg = regionOf(region);
  const at = String(accessToken || '').trim();
  const acct = {
    id,
    label: String(label || '').trim().slice(0, 40) || `Trae-${String(device.deviceId || '').slice(-4)}`,
    region: reg.key,
    regionInfo: String(regionInfo || ''),
    refreshToken: rt,
    accessToken: at,
    accessExp: jwtExp(at),
    uid: String(uid || ''),
    authHost: String(authHost || '') || reg.authHosts[0],
    deviceId: String(device.deviceId || ''),
    machineId: String(device.machineId || ''),
    privateKeyPem: String(device.privateKeyPem || ''),
    publicKeyPem: String(device.publicKeyPem || ''),
    deviceName: 'PC',
    deviceModel: '',
    deviceBrand: '',
    deviceType: 'Windows',
    osInfo: 'Windows',
    osVersion: '10.0.19045',
    clientId: String(clientId || ''),
    platformCode: String(platform || ''),
    source: 'scan',
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '扫码登录，尚未运行',
    cooldownUntil: 0,
  };
  await putAccount(env, acct);

  const list = await listAccounts(env);
  list.push({ id, label: acct.label, createdAt: acct.createdAt });
  await saveIndex(env, list);
  return acct;
}

/** 回调参数解析：AuthCode 可能在 authCodeInfo JSON 里，也可能直接是 code */
function parseCallbackParams(url) {
  const q = url.searchParams;
  const parseJson = (k) => {
    const raw = q.get(k);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };
  const jwt = parseJson('userJwt') || {};
  const info = parseJson('userInfo') || {};

  let authCode = '';
  const raw = q.get('authCodeInfo');
  if (raw) {
    try {
      authCode = String(JSON.parse(raw).AuthCode || '').trim();
    } catch {
      /* 不是 JSON 就继续找 code */
    }
  }
  if (!authCode) authCode = String(q.get('code') || q.get('AuthCode') || '').trim();

  let refreshToken = '';
  for (const k of ['refreshToken', 'refresh_token', 'RefreshToken']) {
    const v = String(q.get(k) || '').trim().replace(/^"+|"+$/g, '');
    if (v) {
      refreshToken = v;
      break;
    }
  }
  if (!refreshToken) refreshToken = String(jwt.RefreshToken || jwt.refreshToken || '').trim();
  const accessToken = String(jwt.Token || jwt.token || '').trim();

  return {
    authCode,
    refreshToken,
    accessToken,
    trace: String(q.get('loginTraceID') || q.get('login_trace_id') || q.get('state') || '').trim(),
    host: String(q.get('host') || info.Host || '').trim(),
    authHost: String(q.get('authHost') || q.get('auth_host') || info.AuthHost || info.authHost || '').trim(),
    clientId: String(jwt.ClientID || jwt.clientId || q.get('clientId') || '').trim(),
    regionInfo: String(info.AIRegion || info.aiRegion || info.Region || info.region || q.get('region') || '').trim(),
    name: String(info.ScreenName || info.screenName || q.get('name') || q.get('nickname') || q.get('userName') || '').trim(),
    uid: String(info.UserID || info.userId || q.get('uid') || '').trim(),
    error: String(q.get('error') || '').trim(),
  };
}

/** 完成一次登录：换取令牌 → 落库 → 回写会话状态 */
async function completeLogin(env, sess, p) {
  if (sess.status === 'ok') return { ok: true, label: sess.label, id: sess.accountId, repeat: true };

  const region = regionOf(sess.region);
  let refreshToken = p.refreshToken;
  let accessToken = p.accessToken || '';
  let via = 'callback';
  // 昵称来源：回调参数 → 令牌载荷 → 兑换响应，取到第一个算数
  let nick = p.name || nicknameFromJwt(p.refreshToken);
  if (!refreshToken) {
    if (!p.authCode) throw new Error('回调里既没有 AuthCode 也没有 refreshToken');
    const r = await exchangeAuthCode({
      authCode: p.authCode,
      verifier: sess.verifier,
      device: sess,
      clientId: sess.clientId,
      platform: sess.platform,
      host: p.host,
      region,
    });
    refreshToken = r.tokens.refreshToken;
    accessToken = accessToken || r.tokens.accessToken || '';
    via = r.tag;
    nick = nick || r.name;
  }

  // 都拿不到就回落到设备后缀，用户可在控制台点「备注」自己改
  const label = String(nick || p.uid || '').trim() || `Trae-${String(sess.deviceId || '').slice(-4)}`;
  const acct = await saveScannedAccount(env, {
    label,
    refreshToken,
    accessToken,
    device: sess,
    clientId: p.clientId || sess.clientId,
    platform: sess.platform,
    region: region.key,
    regionInfo: p.regionInfo,
    authHost: p.authHost || sess.authHost,
    uid: p.uid,
  });

  sess.status = 'ok';
  sess.label = acct.label;
  sess.accountId = acct.id;
  sess.via = via;
  sess.error = '';
  await putLoginSession(env, sess);
  return { ok: true, label: acct.label, id: acct.id, via };
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** 回调落地页：同源窗口可 postMessage 通知控制台，然后自动关窗 */
function oauthPage(title, detail, ok, label = '') {
  const payload = JSON.stringify({ type: 'trae-login', ok: !!ok, label: String(label || '') }).replace(/</g, '\\u003c');
  const color = ok ? '#0d8a61' : '#bf3529';
  const bg = ok ? 'rgba(13,138,97,.10)' : 'rgba(191,53,41,.10)';
  const icon = ok
    ? '<path d="M4.5 12.6l4.6 4.6L19.5 6.8"/>'
    : '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>';
  const html =
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtml(title) + '</title>' +
    '<style>*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;' +
    'font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;' +
    'background:#eef1f5;color:#0c141d;padding:24px}' +
    '.c{width:min(420px,92vw);background:#fff;border:1px solid rgba(15,23,42,.09);border-radius:18px;' +
    'padding:28px;text-align:center;box-shadow:0 18px 44px -24px rgba(15,23,42,.35)}' +
    '.m{width:52px;height:52px;margin:0 auto 16px;border-radius:16px;display:grid;place-items:center;' +
    'background:' + bg + '}.m svg{width:26px;height:26px;fill:none;stroke:' + color + ';stroke-width:2.6;' +
    'stroke-linecap:round;stroke-linejoin:round}h1{font-size:19px;margin:0 0 8px;letter-spacing:-.01em}' +
    'p{margin:0;color:#5e6a78;font-size:13.5px;word-break:break-word}' +
    '.tip{margin-top:18px;font-size:12px;color:#8b98a7}</style></head><body>' +
    '<div class="c"><div class="m"><svg viewBox="0 0 24 24">' + icon + '</svg></div>' +
    '<h1>' + escHtml(title) + '</h1><p>' + escHtml(detail) + '</p>' +
    '<div class="tip">' + (ok ? '窗口将自动关闭' : '可以关闭此窗口，回到控制台重试') + '</div></div>' +
    '<script>try{if(window.opener)window.opener.postMessage(' + payload + ",'*')}catch(e){}" +
    (ok ? 'setTimeout(function(){try{window.close()}catch(e){}},1400);' : '') +
    '</' + 'script></body></html>';
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** 第一步：生成设备身份 + PKCE + 授权链接 */
async function handleLoginStart(request, env) {
  const callback = CALLBACK_LOCAL;
  const body = await readBody(request);
  const region = regionOf(String(body.region || 'cn'));

  const device = await genDeviceIdentity();
  const deviceId = genDeviceId(region.deviceDigits);
  const machineId = randomHex(16);
  const { verifier, challenge } = await pkcePair();
  const trace = randomHex(8);

  const authUrl = buildAuthorizeUrl(
    {
      authFrom: TRAE_LINE.authFrom,
      clientId: TRAE_LINE.clientId,
      trace,
      callback,
      deviceId,
      machineId,
      challenge,
    },
    region
  );

  const sess = {
    trace,
    line: 'trae',
    region: region.key,
    authHost: region.authHosts[0],
    verifier,
    callback,
    deviceId,
    machineId,
    privateKeyPem: device.privateKeyPem,
    publicKeyPem: device.publicKeyPem,
    clientId: TRAE_LINE.clientId,
    platform: TRAE_LINE.platform,
    status: 'pending',
    createdAt: Date.now(),
  };
  await putLoginSession(env, sess);

  return json({
    ok: true,
    trace,
    authUrl,
    callback,
    deviceId,
    line: 'trae',
    region: region.key,
    regionName: region.name,
    label: TRAE_LINE.label,
  });
}

/** 第二步（自动）：官网把浏览器送到这里，带 AuthCode */
async function handleOauthCallback(request, env) {
  const url = new URL(request.url);
  const p = parseCallbackParams(url);

  // 无凭据也无 trace：多半是官网在探测「客户端是否在线」，直接 200 即可
  if (!p.authCode && !p.refreshToken && !p.accessToken && !p.error && !p.trace) {
    return new Response('ok', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
  }

  if (p.error) return oauthPage('授权未完成', p.error, false);

  let trace = p.trace;
  if (!trace) trace = String((await env.TRAE_KV.get(LOGIN_LATEST)) || '');
  if (!trace) return oauthPage('登录会话丢失', '找不到对应的登录会话，请回到控制台重新发起', false);

  const sess = await getLoginSession(env, trace);
  if (!sess) return oauthPage('登录会话已过期', '二维码有效期 15 分钟，请回到控制台重新获取', false);

  try {
    const r = await completeLogin(env, sess, p);
    return oauthPage(r.repeat ? '这个二维码已经用过了' : '登录成功', `已保存为「${r.label}」`, true, r.label);
  } catch (e) {
    sess.status = 'error';
    sess.error = e.message;
    await putLoginSession(env, sess);
    return oauthPage('换取令牌失败', e.message, false);
  }
}

/** 轮询：控制台查这次扫码有没有完成 */
async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const trace = String(url.searchParams.get('trace') || '').trim();
  if (!trace) return json({ error: '缺少 trace' }, 400);
  const sess = await getLoginSession(env, trace);
  if (!sess) return json({ status: 'expired' });
  return json({
    status: sess.status || 'pending',
    label: sess.label || '',
    error: sess.error || '',
    accountId: sess.accountId || '',
    via: sess.via || '',
  });
}

/**
 * 第二步：官网只把 AuthCode 回送到 127.0.0.1，用户把那段地址粘回来，
 * 这里解析出 AuthCode 后换取令牌并绑定账号。
 */
async function handleLoginClaim(request, env) {
  const body = await readBody(request);
  const text = String(body.url || body.text || '').trim();
  if (!text) return json({ error: '请粘贴回调地址' }, 400);

  let u;
  try {
    u = new URL(text);
  } catch {
    try {
      const tail = text.startsWith('?') ? text : text.replace(/^[?/]+/, '');
      u = new URL('https://placeholder.local/' + tail);
    } catch {
      return json({ error: '这不像是回调地址' }, 400);
    }
  }

  const p = parseCallbackParams(u);
  if (!p.authCode && !p.refreshToken && !p.accessToken) {
    return json({ error: '地址里没找到 authCodeInfo / code，请复制完整地址（含 ? 之后的部分）' }, 400);
  }

  let trace = p.trace || String((await env.TRAE_KV.get(LOGIN_LATEST)) || '');
  if (!trace) return json({ error: '没有待完成的登录会话，请先点「添加账号」' }, 400);

  const sess = await getLoginSession(env, trace);
  if (!sess) return json({ error: '登录会话已过期，请重新发起' }, 400);

  try {
    const r = await completeLogin(env, sess, p);
    return json({ ok: true, label: r.label, id: r.id, via: r.via });
  } catch (e) {
    sess.status = 'error';
    sess.error = e.message;
    await putLoginSession(env, sess);
    return json({ error: e.message }, 502);
  }
}

const PAGE = '<!DOCTYPE html><meta charset="utf-8"><title>控制台</title><p>控制台在根路径 <a href="/">/</a>。</p>';

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const __mod = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      if (path === '/' || path === '/index.html') {
        return new Response(PAGE, {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }

      // 定时任务入口：口令走 header/query，不需要登录密码
      if (path === '/cron') {
        const c = requireCron(request, env);
        if (!c.ok) return c.res;
        return handleRun(request, env, false);
      }

      // 扫码登录回调：由浏览器跳转过来，带不了 admin token，只能靠 state 校验
      if (path === '/oauth/callback' && method === 'GET') return handleOauthCallback(request, env);
      if (path === '/oauth/probe' && (method === 'GET' || method === 'HEAD')) {
        return new Response('ok', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
      }

      if (!path.startsWith('/api/')) return json({ error: 'not found' }, 404);

      const a = requireAdmin(request, env);
      if (!a.ok) return a.res;

      if (path === '/api/login/start' && method === 'POST') return handleLoginStart(request, env);
      if (path === '/api/login/poll' && method === 'GET') return handleLoginPoll(request, env);
      if (path === '/api/login/claim' && method === 'POST') return handleLoginClaim(request, env);

      if (path === '/api/list' && method === 'GET') return handleList(request, env);
      if (path === '/api/accounts/remove' && method === 'POST') return handleRemove(request, env);
      if (path === '/api/accounts/disable' && method === 'POST') return handleDisable(request, env);
      if (path === '/api/rename' && method === 'POST') return handleRename(request, env);
      if (path === '/api/run' && method === 'POST') {
        const force = url.searchParams.get('force') === '1';
        return handleRun(request, env, force);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  },

  /** Cloudflare Cron Trigger 到点自动跑 */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const list = await listAccounts(env);
        for (const meta of list) {
          const acct = await getAccount(env, meta.id);
          if (!acct || acct.disabled) continue;
          try {
            await signinOne(env, acct, { force: false });
          } catch {
            /* 单账号失败不影响其他账号 */
          }
        }
      })()
    );
  },
};

/** 内部函数，供自检代码验证签名流程，不参与运行时逻辑 */
const __internal = { ecSign, importPrivateKey, derSig, jwtExp, buildProof, PEM_TEST: true };


return { fetch: __mod.fetch, scheduled: __mod.scheduled, __internal };
})();


/* ================================================================== */
/* 模块二：WorkBuddy —— 扫码授权 / 令牌续期 / 签到 */
/* ================================================================== */

const WorkBuddy = (() => {
const API = 'https://copilot.tencent.com';

/* 国内版（copilot.tencent.com）/ 国际版（workbuddy.ai）：接口路径完全同构，
   只有域名和登录方式不同（国内微信扫码，国际版 Google / GitHub / X / 邮箱）。 */
const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    api: 'https://copilot.tencent.com',
    domain: 'copilot.tencent.com',
    loginHint: '微信扫码',
  },
  intl: {
    key: 'intl',
    name: '国际版',
    api: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
    loginHint: 'Google / GitHub / X / 邮箱',
  },
};
const regionOf = (key) => REGIONS[key] || REGIONS.cn;

/* ------------------------------------------------------------------ */
/* 编码工具                                                            */
/* ------------------------------------------------------------------ */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64encode(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncode(buf) {
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

function randomId(bytes = 12) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** 定长比较，避免口令被时序侧信道猜出来 */
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a ?? ''));
  const y = enc.encode(String(b ?? ''));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/* 加密：AES-256-GCM + 每条记录随机 salt，密钥由主密钥 HKDF 派生        */
/* ------------------------------------------------------------------ */

async function deriveKey(env, salt) {
  const raw = env.WB_MASTER_KEY;
  if (!raw) throw new Error('缺少 MASTER_KEY');

  let master;
  try {
    master = b64decode(raw.trim());
  } catch {
    throw new Error('MASTER_KEY 不是合法 base64');
  }
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节（base64 后 44 字符）');

  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('wb-signin/v1/account') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function sealRecord(env, obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(env, salt);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(JSON.stringify(obj))
  );
  return JSON.stringify({ v: 1, s: b64encode(salt), i: b64encode(iv), d: b64encode(ct) });
}

async function openRecord(env, text) {
  const box = JSON.parse(text);
  if (box.v !== 1) throw new Error('不认识的记录版本');
  const key = await deriveKey(env, b64decode(box.s));
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(box.i) },
    key,
    b64decode(box.d)
  );
  return JSON.parse(dec.decode(pt));
}

/* ------------------------------------------------------------------ */
/* KV 读写                                                             */
/* ------------------------------------------------------------------ */

const acctKey = (id) => `acct:${id}`;
const INDEX_KEY = 'index:accounts';

async function listAccounts(env) {
  const raw = await env.WB_KV.get(INDEX_KEY);
  return raw ? JSON.parse(raw) : [];
}

async function saveIndex(env, list) {
  await env.WB_KV.put(INDEX_KEY, JSON.stringify(list));
}

async function getAccount(env, id) {
  const raw = await env.WB_KV.get(acctKey(id));
  if (!raw) return null;
  return openRecord(env, raw);
}

async function putAccount(env, acct) {
  await env.WB_KV.put(acctKey(acct.id), await sealRecord(env, acct));
}

/* ------------------------------------------------------------------ */
/* 与 WorkBuddy 服务端交互                                              */
/* ------------------------------------------------------------------ */

async function wbFetch(region, path, { method = 'POST', headers = {}, body = '{}', timeout = 20000, base } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch((base || region.api) + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'workbuddy-signin-worker/1.0',
        'X-Domain': region.domain,
        ...headers,
      },
      body: method === 'GET' ? undefined : body,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON（网关 401/404 之类）留给调用方按 HTTP 状态处理 */
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用 refresh_token 换新的双令牌。
 * 注意：refreshToken 会轮换，先前签发的随即失效，调用方必须立刻保存新的。
 */
async function refreshTokens(region, refreshToken) {
  const { status, json, text } = await wbFetch(region, '/v2/plugin/auth/token/refresh', {
    headers: {
      'X-Refresh-Token': refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
    },
  });

  if (json?.code !== 0 || !json?.data) {
    const err = new Error(
      `刷新令牌失败 code=${json?.code ?? '?'} ${json?.msg ?? String(text || '').slice(0, 120)} (HTTP ${status})`
    );
    err.code = json?.code;
    err.fatal = status === 401 || status === 403 || json?.code != null; // 令牌链路断了，需要人工重新抓
    throw err;
  }

  const d = json.data;
  return {
    accessToken: d.accessToken,
    refreshToken: d.refreshToken || refreshToken,
    expiresIn: Number(d.expiresIn) || 0,
    refreshExpiresIn: Number(d.refreshExpiresIn) || 0,
  };
}

/**
 * 扫码登录第一步：向服务端申请一个登录态。
 * 返回的 authUrl 就是官方登录页（国内微信扫码，国际版 Google / GitHub / X / 邮箱），state 用来轮询结果。
 */
async function requestLoginState(region) {
  const { status, json, text } = await wbFetch(region, '/v2/plugin/auth/state?platform=workbuddy', {
    headers: {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
    },
  });
  if (json?.code !== 0 || !json?.data?.state) {
    throw new Error(`申请登录态失败 code=${json?.code ?? '?'} ${json?.msg ?? String(text || '').slice(0, 120)} (HTTP ${status})`);
  }
  return { state: json.data.state, authUrl: json.data.authUrl };
}

/**
 * 扫码登录第二步：轮询这个 state 有没有被授权。
 *   code 11217 → 还在等扫码/确认
 *   code 0     → 已经拿到令牌
 */
async function pollLoginToken(region, state) {
  const { status, json, text } = await wbFetch(
    region,
    `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
    {
      method: 'GET',
      headers: {
        'X-No-Authorization': 'true',
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'X-No-Department-Info': 'true',
      },
    }
  );
  if (json?.code === 11217) return { pending: true };
  if (json?.code === 0 && json?.data?.accessToken) return { tokens: json.data };
  throw new Error(`轮询登录结果失败 code=${json?.code ?? '?'} ${json?.msg ?? String(text || '').slice(0, 120)} (HTTP ${status})`);
}

/** 尽量取一个昵称当备注名，取不到就算了，不影响登录 */
async function fetchNickname(region, at) {
  try {
    const { json } = await wbFetch(region, '/v2/accounts', {
      method: 'GET',
      headers: authHeader(at),
    });
    const list = json?.data?.accounts ?? json?.data;
    const first = Array.isArray(list) ? list[0] : null;
    return String(first?.nickname ?? first?.nickName ?? '').trim();
  } catch {
    return '';
  }
}

/** 取登录资料（uid / 昵称 / 域）：插件令牌走 /v2/plugin/login/account，失败返回 null */
async function wbProfileOf(region, at) {
  try {
    const { json } = await wbFetch(region, '/v2/plugin/login/account', {
      method: 'GET',
      headers: authHeader(at),
    });
    if (!json || Number(json.code ?? 0) !== 0) return null;
    const d = json.data && typeof json.data === 'object' ? json.data : json;
    const pick = (...keys) => {
      for (const k of keys) {
        const v = d?.[k];
        if (typeof v === 'string' && v.trim() !== '') return v.trim();
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      }
      return '';
    };
    return {
      uid: pick('uid', 'Uid', 'userId', 'UserID', 'accountUid'),
      nickname: pick('nickname', 'NickName', 'ScreenName', 'name'),
      domain: pick('domain', 'Domain'),
      enterpriseId: pick('enterpriseId', 'EnterpriseId'),
    };
  } catch {
    return null;
  }
}

/** 老账号没存 uid 时补一次资料；uid 是余额接口的请求头 */
async function ensureWbUid(region, acct, at) {
  if (acct.uid) return;
  const p = await wbProfileOf(region, at);
  if (!p) return;
  if (p.uid) acct.uid = p.uid;
  if (p.domain) acct.domain = p.domain;
  if (p.enterpriseId) acct.enterpriseId = p.enterpriseId;
}

/** 把一条令牌落成账号记录（加密存 KV + 更新索引） */
async function persistAccount(env, { region, refreshToken, label, accessToken }) {
  const reg = regionOf(region);
  const id = randomId(9);
  const profile = accessToken ? await wbProfileOf(reg, accessToken) : null;
  let name = String(label ?? '').trim().slice(0, 40);
  if (!name && profile?.nickname) name = profile.nickname;
  if (!name && accessToken) name = await fetchNickname(reg, accessToken);
  if (!name) name = `账号-${id.slice(0, 4)}`;

  const acct = {
    id,
    label: name,
    region: reg.key,
    refreshToken,
    ...(profile?.uid ? { uid: profile.uid } : {}),
    ...(profile?.domain ? { domain: profile.domain } : {}),
    ...(profile?.enterpriseId ? { enterpriseId: profile.enterpriseId } : {}),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '尚未运行',
    verified: true,
    tokenRefreshedAt: Date.now(),
  };
  await putAccount(env, acct);

  const list = await listAccounts(env);
  list.push({ id, label: acct.label, createdAt: acct.createdAt });
  await saveIndex(env, list);
  return acct;
}

const authHeader = (at) => ({ Authorization: `Bearer ${at}` });

async function checkinStatus(region, at) {
  const { json, status, text } = await wbFetch(region, '/v2/billing/meter/checkin-activity-status', {
    headers: authHeader(at),
  });
  if (json?.code !== 0 || !json?.data) {
    return { ok: false, code: json?.code ?? status, msg: json?.msg ?? String(text || '').slice(0, 120) };
  }
  return { ok: true, data: json.data };
}

/** summary 响应里取剩余积分：data.TotalCredits 与客户端「我的积分 · 可用积分」一致 */
function wbSummaryBalance(json) {
  const numOf = (obj, keys) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    }
    return null;
  };
  const root = json && typeof json === 'object' ? json : {};
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const layers = [data, data.Data, data.Response && data.Response.Data, root];
  for (const layer of layers) {
    const v = numOf(layer, ['TotalCredits', 'totalCredits', 'TotalCredit', 'total_credit', 'RemainingCredits', 'remainingCredits']);
    if (v != null) return Math.round(Math.max(0, v) * 100) / 100;
  }
  return null;
}

/** 资源包明细里求和剩余积分（/v2/billing/meter/get-user-resource） */
function wbResourceBalance(json) {
  const data = json && json.data && typeof json.data === 'object' ? json.data : json;
  const resp = data && data.Response && typeof data.Response === 'object' ? data.Response : data;
  const inner = resp && typeof resp === 'object' && resp.Data && typeof resp.Data === 'object' ? resp.Data : null;
  if (!inner) return null;
  const accounts = Array.isArray(inner.Accounts) ? inner.Accounts : null;
  if (!accounts) return null;
  let total = 0;
  for (const raw of accounts) {
    if (!raw || typeof raw !== 'object') continue;
    const precise = (key) => {
      const pv = raw[key + 'Precise'];
      if (typeof pv === 'string' && pv.trim() !== '' && Number.isFinite(Number(pv))) return Number(pv);
      if (typeof pv === 'number' && Number.isFinite(pv)) return pv;
      const iv = raw[key];
      if (typeof iv === 'number' && Number.isFinite(iv)) return iv;
      if (typeof iv === 'string' && iv.trim() !== '' && Number.isFinite(Number(iv))) return Number(iv);
      return 0;
    };
    const hasCycle = raw.CycleCapacityRemain !== undefined || raw.CycleCapacityRemainPrecise !== undefined;
    total += Math.max(0, precise(hasCycle ? 'CycleCapacityRemain' : 'CapacityRemain'));
  }
  return Math.round(total * 100) / 100;
}

/**
 * 查钱包里还能花多少积分（与客户端「我的积分 · 可用积分」一致）。
 * 先试 summary（data.TotalCredits），再回落资源包明细求和；全失败返回 { balance: null, err }。
 */
async function wbCreditsOf(region, at, acct = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => `${String(d.getFullYear()).padStart(4, '0')} ${pad(d.getMonth() + 1)} ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const now = new Date();
  const resourceBody = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: stamp(now),
    PackageEndTimeRangeEnd: stamp(new Date(now.getTime() + 101 * 365 * 24 * 3600 * 1000)),
  });
  const uid = String(acct.uid || '').trim();
  const bases = region.key === 'intl'
    ? [region.api]
    : ['https://www.workbuddy.cn', 'https://www.codebuddy.cn', 'https://copilot.tencent.com'];
  const tries = [];
  for (const base of bases) {
    tries.push({ base, path: '/billing/meter/get-user-resource-summary', kind: 'summary', body: '{}' });
  }
  for (const base of bases) {
    if (region.key !== 'intl' && base === 'https://www.workbuddy.cn') continue;
    tries.push({ base, path: '/v2/billing/meter/get-user-resource', kind: 'detail', body: resourceBody });
  }
  let err = '';
  for (const t of tries) {
    let host = region.domain;
    try {
      host = new URL(t.base).hostname;
    } catch {
      /* 保持默认域 */
    }
    const headers = { Authorization: `Bearer ${at}`, Accept: 'application/json' };
    if (uid) {
      headers['X-User-Id'] = uid;
      headers['X-Account-Uid'] = uid;
    }
    headers['X-Domain'] = host;
    try {
      const { status, json } = await wbFetch(region, t.path, { base: t.base, headers, body: t.body, timeout: 12000 });
      if (!json) {
        err = `HTTP ${status} 非 JSON`;
        continue;
      }
      const code = json.code;
      if (code !== undefined && Number(code) !== 0) {
        err = `code=${code} ${String(json.msg ?? json.message ?? '').slice(0, 60)}`.trim();
        continue;
      }
      const bal = t.kind === 'summary' ? wbSummaryBalance(json) : wbResourceBalance(json);
      if (bal != null) return { balance: bal, err: '' };
      err = '响应里没有积分字段';
    } catch (e) {
      err = e && e.message ? String(e.message).slice(0, 80) : '请求失败';
    }
  }
  return { balance: null, err };
}

async function doCheckin(region, at) {
  const { json, status, text } = await wbFetch(region, '/v2/billing/meter/daily-checkin', {
    headers: authHeader(at),
  });
  if (json?.code === 0) {
    return { state: 'checked', credit: json.data?.credit ?? (region.key === 'intl' ? 25 : 100), raw: json.data };
  }
  if (json?.code === 10001) {
    return { state: 'already', credit: 0 };
  }
  return { state: 'error', code: json?.code ?? status, msg: json?.msg ?? String(text || '').slice(0, 120) };
}

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false } = {}) {
  const now = Date.now();
  const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10); // 按北京时间算日期
  const region = regionOf(acct.region);

  // 今天已成功过、且没要求强制，直接跳过签到；但仍顺手刷新一次可用积分
  if (!force && acct.lastOkDate === today && acct.lastState !== 'error') {
    try {
      const tokens = await refreshTokens(region, acct.refreshToken);
      acct.refreshToken = tokens.refreshToken;
      acct.tokenRefreshedAt = now;
      await ensureWbUid(region, acct, tokens.accessToken);
      const b = await wbCreditsOf(region, tokens.accessToken, acct);
      if (b.balance != null) {
        acct.balance = b.balance;
        acct.balanceErr = '';
      } else if (b.err) {
        acct.balanceErr = b.err;
      }
      await putAccount(env, acct);
    } catch {
      /* 刷新余额失败不影响跳过 */
    }
    return {
      id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成',
      streak: acct.streak ?? null, total: acct.total ?? null, balance: acct.balance ?? null,
      balanceErr: acct.balance == null ? (acct.balanceErr ?? null) : null,
    };
  }

  let tokens;
  try {
    tokens = await refreshTokens(region, acct.refreshToken);
  } catch (e) {
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: e.message };
  }

  // 先落盘新令牌。哪怕后面签到失败，令牌链也不能断。
  acct.refreshToken = tokens.refreshToken;
  acct.tokenRefreshedAt = now;

  let result;
  try {
    result = await doCheckin(region, tokens.accessToken);
  } catch (e) {
    acct.lastState = 'error';
    acct.lastMsg = `签到请求异常: ${e.message}`;
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: 'error', msg: acct.lastMsg };
  }

  let streak = null;
  let total = null;
  try {
    const st = await checkinStatus(region, tokens.accessToken);
    if (st.ok) {
      streak = st.data.streak_days ?? null;
      total = st.data.total_credits ?? null;
      // 顺手把最新 accessToken 的服务端视图对上，用于判断是否真的已签
      if (st.data.checked_in_today === true && result.state === 'error') {
        result = { state: 'already', credit: 0 };
      }
    }
  } catch {
    /* 状态查询失败不影响主流程 */
  }

  let balance = null;
  let balanceErr = '';
  try {
    await ensureWbUid(region, acct, tokens.accessToken);
    const b = await wbCreditsOf(region, tokens.accessToken, acct);
    balance = b.balance;
    balanceErr = b.err || '';
  } catch {
    /* 余额查询失败不影响签到 */
  }

  acct.lastRun = now;
  acct.streak = streak;
  acct.total = total;
  acct.balance = balance ?? acct.balance ?? null;
  acct.balanceErr = balance != null ? '' : (balanceErr || acct.balanceErr || '');

  if (result.state === 'error') {
    acct.lastState = 'error';
    acct.lastMsg = `签到失败 code=${result.code} ${result.msg ?? ''}`;
  } else {
    acct.lastState = result.state; // 'checked' | 'already'
    acct.lastMsg = result.state === 'checked' ? `+${result.credit} 积分` : '今日已签';
    acct.lastOkDate = today;
    if (result.state === 'checked') {
      acct.lastCredit = result.credit;
      acct.totalSigned = (acct.totalSigned ?? 0) + 1;
    }
  }

  await putAccount(env, acct);
  return {
    id: acct.id,
    label: acct.label,
    state: acct.lastState,
    msg: acct.lastMsg,
    streak,
    total,
    balance: acct.balance ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 页面与鉴权辅助                                                       */
/* ------------------------------------------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function requireAdmin(request, env) {
  const url = new URL(request.url);
  const given =
    request.headers.get('X-Admin-Token') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    url.searchParams.get('token');
  if (!env.ADMIN_TOKEN) return { ok: false, res: json({ error: '未配置 ADMIN_TOKEN' }, 500) };
  if (!timingSafeEqual(given, env.ADMIN_TOKEN)) {
    return { ok: false, res: json({ error: '登录密码不正确' }, 401) };
  }
  return { ok: true };
}

function requireCron(request, env) {
  const secret = env.CRON_SECRET || env.ADMIN_TOKEN;
  const url = new URL(request.url);
  const given = request.headers.get('X-Cron-Secret') || url.searchParams.get('key');
  if (!secret) return { ok: false, res: json({ error: '未配置 CRON_SECRET / ADMIN_TOKEN' }, 500) };
  if (!timingSafeEqual(given, secret)) return { ok: false, res: json({ error: '口令不对' }, 401) };
  return { ok: true };
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

/** 扫码登录：申请二维码（其实是一个官方登录页地址） */
async function handleLoginStart(request, env) {
  const body = await readBody(request);
  const region = regionOf(String(body.region || 'cn'));
  const { state, authUrl } = await requestLoginState(region);
  // 记一下 state 是我们发出去的，避免有人拿别人的 state 来轮询
  await env.WB_KV.put(`login:${state}`, JSON.stringify({ region: region.key, at: Date.now() }), { expirationTtl: 900 });
  return json({ ok: true, state, authUrl, region: region.key, regionName: region.name });
}

/** 扫码登录：轮询授权结果，拿到令牌就顺手存成账号 */
async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const state = String(url.searchParams.get('state') ?? '').trim();
  if (!state) return json({ error: '缺少 state' }, 400);

  const known = await env.WB_KV.get(`login:${state}`);
  if (!known) return json({ error: '登录会话已过期，请重新获取二维码' }, 400);
  let regionKey = 'cn';
  try {
    regionKey = JSON.parse(known).region || 'cn';
  } catch {
    /* 旧记录只存了时间戳，按国内版处理 */
  }
  const region = regionOf(regionKey);

  const r = await pollLoginToken(region, state);
  if (r.pending) return json({ status: 'pending' });

  const rt = String(r.tokens.refreshToken ?? '').trim();
  if (!rt) return json({ error: '登录成功但服务端没返回 refreshToken' }, 502);

  const acct = await persistAccount(env, { region: region.key, refreshToken: rt, accessToken: r.tokens.accessToken });
  await env.WB_KV.delete(`login:${state}`);
  return json({ status: 'ok', id: acct.id, label: acct.label, region: region.key, regionName: region.name });
}

async function handleList(request, env) {
  const list = await listAccounts(env);
  const out = [];
  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (!a) continue;
    out.push({
      id: a.id,
      label: a.label,
      region: regionOf(a.region).key,
      regionName: regionOf(a.region).name,
      lastState: a.lastState,
      lastMsg: a.lastMsg,
      lastRun: a.lastRun ? new Date(a.lastRun + 8 * 3600e3).toISOString().replace('Z', ' +08:00') : null,
      lastOkDate: a.lastOkDate ?? null,
      streak: a.streak ?? null,
      total: a.total ?? null,
      balance: a.balance ?? null,
      balanceErr: a.balance == null ? (a.balanceErr ?? null) : null,
      disabled: !!a.disabled,
      totalSigned: a.totalSigned ?? 0,
      // 永远不返回令牌，连指纹都不给
    });
  }
  return json({ count: out.length, accounts: out });
}

async function handleRemove(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  await env.WB_KV.delete(acctKey(id));
  const list = (await listAccounts(env)).filter((x) => x.id !== id);
  await saveIndex(env, list);
  return json({ ok: true, removed: id });
}

/** 禁用 / 启用账号：禁用的账号不参与签到与播报，数据保留 */
async function handleDisable(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  const acct = await getAccount(env, id);
  if (!acct) return json({ error: '账号不存在' }, 404);
  acct.disabled = body.disabled === undefined ? !acct.disabled : !!body.disabled;
  await putAccount(env, acct);
  return json({ ok: true, id, disabled: !!acct.disabled });
}

/** 改备注：登录时取不到昵称的账号，允许手动命名 */
async function handleRename(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  const label = String(body.label ?? '').trim().slice(0, 40);
  if (!id) return json({ error: '缺少 id' }, 400);
  if (!label) return json({ error: '备注不能为空' }, 400);

  const acct = await getAccount(env, id);
  if (!acct) return json({ error: '账号不存在' }, 404);
  acct.label = label;
  await putAccount(env, acct);

  const list = await listAccounts(env);
  await saveIndex(env, list.map((x) => (x.id === id ? { ...x, label } : x)));
  return json({ ok: true, id, label });
}

async function handleRun(request, env, force) {
  const list = await listAccounts(env);
  const results = [];
  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (!a || a.disabled) continue;
    try {
      const r = await signinOne(env, a, { force });
      results.push({ ...r, total: r.total ?? a.total ?? null, balance: r.balance ?? a.balance ?? null });
    } catch (e) {
      results.push({ id: a.id, label: a.label, state: 'error', msg: e.message, total: a.total ?? null, balance: a.balance ?? null });
    }
  }
  const summary = {
    at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => r.state === 'already' || r.state === 'skipped').length,
    failed: results.filter((r) => r.state === 'error' || r.state === 'token_dead').length,
    results,
  };
  return json(summary);
}

const PAGE = '<!DOCTYPE html><meta charset="utf-8"><title>控制台</title><p>控制台在根路径 <a href="/">/</a>。</p>';

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const __mod = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      if (path === '/' || path === '/index.html') {
        return new Response(PAGE, {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }

      // 定时任务入口：口令走 header/query，不需要登录密码
      if (path === '/cron') {
        const c = requireCron(request, env);
        if (!c.ok) return c.res;
        return handleRun(request, env, false);
      }

      if (!path.startsWith('/api/')) return json({ error: 'not found' }, 404);

      const a = requireAdmin(request, env);
      if (!a.ok) return a.res;

      if (path === '/api/list' && method === 'GET') return handleList(request, env);
      if (path === '/api/login/start' && method === 'POST') return handleLoginStart(request, env);
      if (path === '/api/login/poll' && method === 'GET') return handleLoginPoll(request, env);
      if (path === '/api/remove' && method === 'POST') return handleRemove(request, env);
      if (path === '/api/disable' && method === 'POST') return handleDisable(request, env);
      if (path === '/api/rename' && method === 'POST') return handleRename(request, env);
      if (path === '/api/run' && method === 'POST') {
        const force = url.searchParams.get('force') === '1';
        return handleRun(request, env, force);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  },

  /** Cloudflare Cron Trigger 到点自动跑 */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const list = await listAccounts(env);
        for (const meta of list) {
          const acct = await getAccount(env, meta.id);
          if (!acct || acct.disabled) continue;
          try {
            await signinOne(env, acct, { force: false });
          } catch {
            /* 单账号失败不影响其他账号 */
          }
        }
      })()
    );
  },
};


return { fetch: __mod.fetch, scheduled: __mod.scheduled };
})();


/* ================================================================== */
/* 模块三：Qoder —— 设备授权登录 / 活动领取式签到 */
/* ================================================================== */

const Qoder = (() => {
/* 只做国内版：qoder.com.cn，授权页与接口同构，
   差别只在域名、client_id、redirect_uri 和接口语言。 */
const REGION = {
  key: 'cn',
  name: '国内版',
  web: 'https://qoder.com.cn',
  api: 'https://openapi.qoder.com.cn',
  clientId: '',
  redirectUri: '',
  lang: 'zh-CN',
};

/** 只做国内版；老记录里残留的 region 字段一律忽略 */
const regionOf = () => REGION;

const EP = {
  devicePage: '/device/selectAccounts',
  poll: '/api/v1/deviceToken/poll',
  refresh: '/api/v1/deviceToken/refresh',
  campaigns: '/sash/api/v1/me/campaigns',
};

const CLIENT_TYPE = '10';
const UA = 'Qoder';
const LOGIN_TTL = 900;      // 授权会话 15 分钟
const COOLDOWN_MIN = 30;    // 撞 429 后冷却多久

/* ------------------------------------------------------------------ */
/* 编码工具                                                            */
/* ------------------------------------------------------------------ */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64encode(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(String(str));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncode(buf) {
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

function randomId(bytes = 12) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomHex(bytes = 16) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

function timingSafeEqual(a, b) {
  const x = enc.encode(String(a ?? ''));
  const y = enc.encode(String(b ?? ''));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* 令牌若是 JWT，载荷里可能带昵称；只当备注用，不校验签名 */
function jwtClaims(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return {};
  try {
    return JSON.parse(dec.decode(b64urlDecode(parts[1]))) || {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* 加密：AES-256-GCM + 每条记录随机 salt，密钥由主密钥 HKDF 派生        */
/* ------------------------------------------------------------------ */

async function deriveKey(env, salt) {
  const raw = env.QODER_MASTER_KEY;
  if (!raw) throw new Error('缺少 MASTER_KEY');

  let master;
  try {
    master = b64decode(raw.trim());
  } catch {
    throw new Error('MASTER_KEY 不是合法 base64');
  }
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节（base64 后 44 字符）');

  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('qoder-signin/v1/account') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function sealRecord(env, obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(env, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, s: b64encode(salt), i: b64encode(iv), d: b64encode(ct) });
}

async function openRecord(env, text) {
  const box = JSON.parse(text);
  if (box.v !== 1) throw new Error('不认识的记录版本');
  const key = await deriveKey(env, b64decode(box.s));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(box.i) }, key, b64decode(box.d));
  return JSON.parse(dec.decode(pt));
}

/* ------------------------------------------------------------------ */
/* KV 读写                                                             */
/* ------------------------------------------------------------------ */

const acctKey = (id) => `acct:${id}`;
const INDEX_KEY = 'index:accounts';
const loginKey = (nonce) => `login:${nonce}`;

async function listAccounts(env) {
  const raw = await env.QODER_KV.get(INDEX_KEY);
  return raw ? JSON.parse(raw) : [];
}

async function saveIndex(env, list) {
  await env.QODER_KV.put(INDEX_KEY, JSON.stringify(list));
}

async function getAccount(env, id) {
  const raw = await env.QODER_KV.get(acctKey(id));
  if (!raw) return null;
  return openRecord(env, raw);
}

async function putAccount(env, acct) {
  await env.QODER_KV.put(acctKey(acct.id), await sealRecord(env, acct));
}

const bjDay = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);

/* ------------------------------------------------------------------ */
/* 与 Qoder 服务端交互                                                  */
/* ------------------------------------------------------------------ */

async function qoderFetch(region, path, { method = 'GET', headers = {}, body, timeout = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(region.api + path, {
      method,
      headers: {
        accept: 'application/json',
        'accept-language': region.lang,
        'user-agent': UA,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/** 拿到令牌后的请求头 */
function authHeaders(at, region, extra) {
  const h = {
    authorization: 'Bearer ' + at,
    'cosy-clienttype': CLIENT_TYPE,
    'user-agent': UA,
    accept: 'application/json',
    'accept-language': region.lang,
  };
  return extra ? Object.assign(h, extra) : h;
}

/* 客户端伪装：活动列表会按「请求来自哪个客户端版本 / 哪台设备」决定下发哪些活动。
   缺设备身份时服务端会静默退化成只给营销卡（VIEW_DETAILS），拿不到「每天领 credits」那条。 */
// 客户端自报的版本号。服务端会按它决定下发哪些活动——版本太旧时只推营销活动、不给每日签到。
// 实测客户端 0.4.8 能看到「每天领 100 Credits」，而 0.2.5 拿不到，所以这里跟客户端保持一致。
const CLIENT_VERSION = '0.4.8';
const MACHINE_OS = 'x86_64_win32';
const MACHINE_HOSTNAME = 'DESKTOP';

/**
 * 「设备通行证」= 本机 UMID 组件输出的三件套。
 *
 * 这三者必须**互相配对**：给 token 配一个别的 type，服务端会当成伪造，退化成只发营销卡。
 * 实测对照（同一个真实账号）：
 *   token + 真实 code/type → 2 条（含 CLAIM_BENEFIT/CLAIMABLE）
 *   token + type="3"       → 1 条（只有营销卡）
 *   只给 token、不给 code/type → 1 条
 * 所以三个必须齐全，缺一个就整套不发——发半套不但没用，还会让人误以为已配置。
 */
async function riskHeaders(acct, env, overrides) {
  const h = {
    'cosy-version': (overrides && overrides.version) || CLIENT_VERSION,
    'cosy-machineos': MACHINE_OS,
    'cosy-machinehostname': MACHINE_HOSTNAME,
  };
  const mid = String(acct?.machineId || '').trim();
  if (mid) h['cosy-machineid'] = mid;
  return h;
}

async function sha256b64url(str) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return b64urlEncode(new Uint8Array(d));
}

/**
 * 设备授权：生成 PKCE 校验串与随机 nonce，返回官网授权页地址。
 * 这一页必须由用户自己确认，Worker 只负责轮询拿令牌，不需要任何回调地址。
 */
async function handleLoginStart(request, env) {
  const body = await readBody(request);
  const region = REGION;

  const verifier = randomId(32);
  const challenge = await sha256b64url(verifier);
  const nonce = randomHex(16);
  const machineId = crypto.randomUUID();

  // 参数顺序照抄官网：client_id 在前、redirect_uri 在后，少一个服务端会拒绝
  const pairs = [
    ['challenge', challenge],
    ['challenge_method', 'S256'],
  ];
  if (region.clientId) pairs.push(['client_id', region.clientId]);
  pairs.push(['machine_id', machineId], ['nonce', nonce]);
  if (region.redirectUri) pairs.push(['redirect_uri', region.redirectUri]);

  const authUrl = region.web + EP.devicePage + '?' + pairs
    .map(([k, v]) => k + '=' + encodeURIComponent(v))
    .join('&');

  await env.QODER_KV.put(
    loginKey(nonce),
    await sealRecord(env, { verifier, machineId, region: region.key, at: Date.now() }),
    { expirationTtl: LOGIN_TTL }
  );
  return json({ ok: true, nonce, region: region.key, regionName: region.name, authUrl });
}

/** 轮询授权结果：202 / 404 表示还没确认，拿到 token 就落库 */
async function handleLoginPoll(request, env) {
  const url = new URL(request.url);
  const nonce = String(url.searchParams.get('nonce') ?? '').trim();
  if (!nonce) return json({ error: '缺少 nonce' }, 400);

  const raw = await env.QODER_KV.get(loginKey(nonce));
  if (!raw) return json({ error: '授权会话已过期，请重新点「添加账号」' }, 400);

  let sess;
  try {
    sess = await openRecord(env, raw);
  } catch {
    return json({ error: '授权会话损坏，请重新点「添加账号」' }, 400);
  }

  const region = regionOf(sess.region);

  const q =
    '?nonce=' +
    encodeURIComponent(nonce) +
    '&verifier=' +
    encodeURIComponent(sess.verifier) +
    '&challenge_method=S256';
  const r = await qoderFetch(region, EP.poll + q, {
    headers: { 'Cosy-Version': '1.0.1', 'Cosy-ClientType': '5', 'user-agent': 'qoder-local-proxy' },
  });

  if (r.status === 202 || r.status === 404) return json({ status: 'pending' });
  if (r.status >= 400) {
    const msg = r.json.errorMessage || r.json.message || r.json.msg || '';
    return json({ error: '授权轮询失败（HTTP ' + r.status + '）' + msg }, 502);
  }

  const data = r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json;
  const token = String(data.token || data.access_token || data.device_token || '').trim();
  if (!token) {
    const code = r.json?.code;
    if (code != null && code !== 0 && code !== '0') {
      const msg = r.json.errorMessage || r.json.msg || r.json.message || '';
      return json({ error: '授权失败（code=' + code + '）' + msg }, 502);
    }
    return json({ status: 'pending' });
  }

  const acct = await persistAccount(env, {
    accessToken: token,
    refreshToken: String(data.refresh_token || data.refreshToken || '').trim(),
    userId: String(data.user_id || data.userId || '').trim(),
    email: String(data.email || data.user_email || '').trim(),
    machineId: sess.machineId,
    region: region.key,
  });
  await env.QODER_KV.delete(loginKey(nonce));
  return json({ status: 'ok', id: acct.id, label: acct.label, region: region.key });
}

/** 把一条令牌落成账号记录（加密存 KV + 更新索引） */
async function persistAccount(env, { accessToken, refreshToken, userId, email, machineId, via }) {
  const id = randomId(9);
  const reg = REGION;
  const claims = jwtClaims(accessToken);
  const fallback = (reg.key === 'global' ? 'Qoder-Intl-' : 'Qoder-') + (userId ? userId.slice(-4) : id.slice(0, 4));
  const name =
    String(claims.nickname || claims.name || claims.email || email || '').trim().slice(0, 40) || fallback;

  const acct = {
    id,
    label: name,
    region: reg.key,
    accessToken: String(accessToken || ''),
    refreshToken: String(refreshToken || ''),
    userId: String(userId || ''),
    machineId: String(machineId || ''),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '授权完成，尚未运行',
    totalCredit: 0,
    totalSigned: 0,
    cooldownUntil: 0,
    via: String(via || ''),
  };

  // 绝不从环境变量或任何别处继承设备身份——否则删掉账号重新添加时会莫名其妙变成「已绑定」，
  // 你也没法确认这个账号到底有没有真的绑过。
  await putAccount(env, acct);

  const list = await listAccounts(env);
  list.push({ id, label: acct.label, createdAt: acct.createdAt });
  await saveIndex(env, list);
  return acct;
}

/** refreshToken 会轮换，换到的新令牌必须立刻回写 */
async function refreshAccount(acct) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) {
    const e = new Error('账号缺少 refreshToken，无法续期，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  const region = regionOf(acct.region);
  const r = await qoderFetch(region, EP.refresh, {
    method: 'POST',
    headers: { 'user-agent': 'qoder-local-proxy', 'content-type': 'application/json' },
    body: { refresh_token: rt },
  });
  if (r.status === 401 || r.status === 403) {
    const e = new Error('refreshToken 已失效，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  if (r.status >= 400) throw new Error('令牌续期失败（HTTP ' + r.status + '）');

  const d = r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json;
  const token = String(d.device_token || d.deviceToken || d.token || d.access_token || '').trim();
  if (!token) throw new Error('续期响应里没有新的 access token');

  acct.accessToken = token;
  const nr = String(d.refresh_token || d.refreshToken || '').trim();
  if (nr) acct.refreshToken = nr;
  acct.tokenRefreshedAt = Date.now();
  return token;
}

async function fetchCampaigns(at, acct, env, { risk = true, force = true, version } = {}) {
  const region = regionOf(acct.region);
  const url = EP.campaigns + (force ? '?forceRefresh=true' : '');
  // 三件套齐全才发；拿不到就退回「普通请求」——服务端此时只会给营销卡
  const extra = risk ? await riskHeaders(acct, env, { version }) : null;
  return qoderFetch(region, url, { headers: authHeaders(at, region, extra) });
}

async function claimCampaign(at, campaignId, acct, env) {
  const region = regionOf(acct.region);
  const headers = Object.assign(
    { 'content-type': 'application/json', origin: region.api },
    await riskHeaders(acct, env)
  );
  return qoderFetch(region, EP.campaigns + '/' + encodeURIComponent(campaignId) + '/claim', {
    method: 'POST',
    headers: authHeaders(at, region, headers),
    body: {},
  });
}

/** 活动列表有的版本包在 data 里，有的直接在顶层 */
function campaignRows(payload) {
  const rows = payload?.campaigns ?? payload?.data?.campaigns;
  return Array.isArray(rows) ? rows : [];
}

/**
 * 活动的「可领状态」在不同版本里枚举值不完全一样，别只认一个 CLAIMABLE。
 * 国内版常见 CLAIM_BENEFIT / CLAIMABLE，也见过 VIEW_DETAILS / CLAIMED。
 */
const isClaimable = (s) => /^(CLAIMABLE|UNCLAIMED|UN_CLAIMED|AVAILABLE|PENDING_CLAIM)$/i.test(String(s || ''));
const isClaimedStatus = (s) => /^(CLAIMED|ALREADY_CLAIMED|RECEIVED|GRANTED|DONE)$/i.test(String(s || ''));

/**
 * 领取优先级：先领明确的「权益下发」，再领「查看详情」类任务，最后才是其它类型。
 * 类型不认识也照样尝试：服务端的枚举会变，硬编码白名单反而容易漏。
 */
const ACTION_PRIORITY = ['CLAIM_BENEFIT', 'VIEW_DETAILS', 'DAILY_CHECKIN', 'SIGN_IN'];
const actionRank = (t) => {
  const i = ACTION_PRIORITY.indexOf(String(t || ''));
  return i < 0 ? ACTION_PRIORITY.length : i;
};

/** 一行活动压成一句话，用于诊断 */
function describeRow(row) {
  const type = String(row?.actionType ?? '空');
  const st = String(row?.claimStatus ?? '空');
  const title = String(row?.title || row?.name || row?.campaignName || row?.displayName || '').trim();
  const amt = Number(
    row?.benefit?.amount ?? row?.reward?.amount ?? row?.credits ?? row?.creditAmount ?? 0
  ) || 0;
  return type + ' / ' + st + (title ? '「' + title.slice(0, 12) + '」' : '') + (amt ? ' +' + amt : '');
}

/**
 * 把「为什么没领到」说清楚：一共几条、都是些什么活动。
 * 出问题时用户看到的就是这句话，不用去翻日志。
 */
function digestCampaigns(payload) {
  const rows = campaignRows(payload);
  if (!rows.length) {
    const keys = payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 6).join('/') : '非对象';
    const dataKeys = payload?.data && typeof payload.data === 'object'
      ? Object.keys(payload.data).slice(0, 6).join('/')
      : '';
    return '返回 0 条活动，顶层字段 ' + (keys || '空') + (dataKeys ? '，data 字段 ' + dataKeys : '');
  }
  const parts = [];
  for (const row of rows) {
    const k = describeRow(row);
    if (!parts.includes(k)) parts.push(k);
  }
  const text = '返回 ' + rows.length + ' 条：' + parts.slice(0, 4).join('，');
  return text.length > 150 ? text.slice(0, 148) + '…' : text;
}

/** 北京时间的小时数 */
const bjHour = (ms = Date.now()) => new Date(ms + 8 * 3600e3).getUTCHours();

/* ------------------------------------------------------------------ */
/* 单个账号的完整签到流程                                               */
/* ------------------------------------------------------------------ */

async function signinOne(env, acct, { force = false } = {}) {
  const now = Date.now();
  const today = bjDay(now);

  // 只有「我们真的领到了」才允许当天跳过后续轮次；
  // already（活动本来就是 CLAIMED）不算，因为官方可能在 10:00 后才补发新活动，得让它再查一次。
  if (!force && acct.lastOkDate === today && acct.lastState === 'checked') {
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '今日已完成' };
  }
  if (!force && Number(acct.cooldownUntil || 0) > now) {
    return { id: acct.id, label: acct.label, state: 'skipped', msg: '限流冷却中' };
  }

  let at = String(acct.accessToken || '');
  let list;
  try {
    if (!at) at = await refreshAccount(acct);
    list = await fetchCampaigns(at, acct, env);
    if ((list.status === 401 || list.status === 403) && acct.refreshToken) {
      at = await refreshAccount(acct);
      list = await fetchCampaigns(at, acct, env);
    }
  } catch (e) {
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: e.message };
  }

  // 用局部变量判断这次的结果，别沿用上一次运行留下的 lastState
  let failed = '';
  if (list.status === 429) {
    acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    failed = 'error';
    acct.lastMsg = '请求过于频繁（HTTP 429），' + COOLDOWN_MIN + ' 分钟后重试';
  } else if (list.status === 401 || list.status === 403) {
    failed = 'token_dead';
    acct.lastMsg = '凭证已失效，请删掉这个账号重新添加';
  } else if (list.status !== 200) {
    failed = 'error';
    acct.lastMsg = '活动列表返回 HTTP ' + list.status;
  }

  if (failed) {
    acct.lastState = failed;
    acct.lastRun = now;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: failed, msg: acct.lastMsg };
  }

  const rows = campaignRows(list.json);
  // 不按 actionType 硬过滤：只认 CLAIM_BENEFIT 会把其它类型整排跳过，连「已领」都判不出来。
  const claimed = rows.some((row) => row && isClaimedStatus(row.claimStatus));
  const target = rows
    .filter((row) => row && isClaimable(row.claimStatus))
    .sort((a, b) => actionRank(a.actionType) - actionRank(b.actionType))[0] || null;

  acct.lastRun = now;

  if (!target) {
    const digest = digestCampaigns(list.json);
    // 绝不把营销卡的 CLAIMED 当成「今天已签」，否则会显示已签、实际一个 credits 都没拿到。
    const hasBenefitRow = rows.some((row) => /CLAIM_BENEFIT/i.test(String(row?.actionType || '')));

    if (claimed) {
      // 「营销卡已领」不等于「签到领到了」。列表里连 CLAIM_BENEFIT 都没有时不能写成已签，
      // 否则顶栏显示「今日已签」，实际一分没到。
      if (hasBenefitRow) {
        acct.lastState = 'already';
        acct.lastOkDate = today;
        acct.lastMsg = '今日已领取（活动状态已是 CLAIMED）';
      } else {
        acct.lastState = 'wait';
        acct.lastMsg = '今日没有签到活动，只有营销活动 · ' + digest;
      }
    } else {
      // 接口给了数据但没有可领项
      acct.lastState = 'wait';
      acct.lastMsg = '没有可领取的活动 · ' + digest;
    }
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  const campaignId = String(target.campaignId || target.campaignKey || target.key || target.id || '').trim();
  if (!campaignId) {
    acct.lastState = 'error';
    acct.lastMsg = '活动数据里没有 campaignId，无法领取';
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  let claim;
  try {
    claim = await claimCampaign(at, campaignId, acct, env);
  } catch (e) {
    acct.lastState = 'error';
    acct.lastMsg = '领取请求异常：' + e.message;
    await putAccount(env, acct);
    return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
  }

  const body = claim.json || {};
  const already = claim.status === 409 || body.result === 'ALREADY_CLAIMED' || body.replayed === true;

  if (already) {
    acct.lastState = 'already';
    acct.lastOkDate = today;
    acct.lastMsg = '今日已领取';
  } else if (claim.status === 200 || claim.status === 201) {
    const pick = (o) => (o && typeof o === 'object' ? o : {});
    const b1 = pick(body.benefit).amount ?? pick(body.reward).amount ?? body.credits ?? body.creditAmount;
    const b2 = pick(target.benefit).amount ?? pick(target.reward).amount ?? target.credits ?? target.creditAmount;
    const amount = Number(b1 ?? b2 ?? 0) || 0;
    const typeTag = String(target.actionType || '') !== 'CLAIM_BENEFIT'
      ? '（' + String(target.actionType || '未知类型') + '）'
      : '';
    if (body.status && body.status !== 'CLAIMED') {
      acct.lastState = 'pending';
      acct.lastMsg = '提交成功但上游未确认（状态 ' + body.status + '）';
    } else {
      acct.lastState = 'checked';
      acct.lastOkDate = today;
      acct.lastCredit = amount;
      acct.totalCredit = Number(acct.totalCredit || 0) + amount;
      acct.totalSigned = Number(acct.totalSigned || 0) + 1;
      acct.lastMsg = '领取成功 +' + amount + ' credits' + typeTag;
    }
  } else if (claim.status === 429) {
    acct.lastState = 'error';
    acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    acct.lastMsg = '领取被限流（HTTP 429），稍后重试';
  } else if (claim.status === 401 || claim.status === 403) {
    acct.lastState = 'token_dead';
    acct.lastMsg = '领取失败，凭证已失效，请重新添加账号';
  } else {
    acct.lastState = 'error';
    const why = [body.message, body.errorMessage, body.msg, body.result, body.code]
      .find((x) => typeof x === 'string' && x.trim()) || '';
    acct.lastMsg = '领取失败（HTTP ' + claim.status + '）' + why;
  }

  await putAccount(env, acct);
  return { id: acct.id, label: acct.label, state: acct.lastState, msg: acct.lastMsg };
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                            */
/* ------------------------------------------------------------------ */

async function handleList(request, env) {
  const list = await listAccounts(env);
  const out = [];
  const now = Date.now();
  const today = bjDay(now);

  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (!a) continue;
    out.push({
      id: a.id,
      label: a.label,
      region: regionOf(a.region).key,
      regionName: regionOf(a.region).name,
      lastState: a.lastState,
      lastMsg: a.lastMsg,
      lastRun: a.lastRun ? new Date(a.lastRun + 8 * 3600e3).toISOString().replace('Z', ' +08:00') : null,
      lastOkDate: a.lastOkDate ?? null,
      lastCredit: a.lastCredit ?? null,
      totalCredit: a.totalCredit ?? 0,
      totalSigned: a.totalSigned ?? 0,
      cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
      today,
      signedToday: a.lastOkDate === today,
      ranToday: a.lastRun ? bjDay(a.lastRun) === today : false,
      disabled: !!a.disabled,
      via: a.via || '',
      // 令牌永不下发
    });
  }
  return json({
    count: out.length,
    today,
    accounts: out,
  });
}

async function handleRun(request, env, force) {
  const list = await listAccounts(env);
  const results = [];
  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (!a || a.disabled) continue;
    try {
      const r = await signinOne(env, a, { force });
      results.push({ ...r, totalCredit: Number(a.totalCredit || 0) });
    } catch (e) {
      results.push({ id: a.id, label: a.label, state: 'error', msg: e.message, totalCredit: Number(a.totalCredit || 0) });
    }
  }
  return json({
    at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    count: results.length,
    results,
  });
}

async function handleRemove(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  await env.QODER_KV.delete(acctKey(id));
  const list = (await listAccounts(env)).filter((x) => x.id !== id);
  await saveIndex(env, list);
  return json({ ok: true, removed: id });
}

/** 禁用 / 启用账号：禁用的账号不参与签到与播报，数据保留 */
async function handleDisable(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return json({ error: '缺少 id' }, 400);
  const acct = await getAccount(env, id);
  if (!acct) return json({ error: '账号不存在' }, 404);
  acct.disabled = body.disabled === undefined ? !acct.disabled : !!body.disabled;
  await putAccount(env, acct);
  return json({ ok: true, id, disabled: !!acct.disabled });
}

async function handleRename(request, env) {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  const label = String(body.label ?? '').trim().slice(0, 40);
  if (!id) return json({ error: '缺少 id' }, 400);
  if (!label) return json({ error: '备注不能为空' }, 400);

  const acct = await getAccount(env, id);
  if (!acct) return json({ error: '账号不存在' }, 404);
  acct.label = label;
  await putAccount(env, acct);

  const list = await listAccounts(env);
  await saveIndex(env, list.map((x) => (x.id === id ? { ...x, label } : x)));
  return json({ ok: true, id, label });
}

/**
 * 诊断：把某个账号此刻从活动接口拿到的原始返回吐出来，方便看「为什么没领到」。
 * 不返回任何令牌；不带 id 时取第一个账号。
 */
async function handleInspect(request, env) {
  const url = new URL(request.url);
  const id = String(url.searchParams.get('id') ?? '').trim();

  let acct = id ? await getAccount(env, id) : null;
  if (!acct && !id) {
    const first = (await listAccounts(env))[0];
    acct = first ? await getAccount(env, first.id) : null;
  }
  if (!acct) return json({ error: '没有可诊断的账号' }, 404);

  const region = regionOf(acct.region);
  let at = String(acct.accessToken || '');
  let r;
  try {
    if (!at) at = await refreshAccount(acct);
    r = await fetchCampaigns(at, acct, env);
    if ((r.status === 401 || r.status === 403) && acct.refreshToken) {
      at = await refreshAccount(acct);
      await putAccount(env, acct); // 续期会轮换令牌，必须回写
      r = await fetchCampaigns(at, acct, env);
    }
  } catch (e) {
    return json({ label: acct.label, region: region.key, error: e.message }, 502);
  }

  const rows = campaignRows(r.json);

  // ?probe=1：同一账号、同一令牌，带/不带风控头各拉一次，直接对比服务端下发了几条活动。
  // 这是判断「活动列表是不是被客户端身份过滤了」最直接的证据。
  // ?version=0.4.8 可以用指定版本再拉一次，验证「服务端是不是按 cosy-version 门控活动」
  let versionProbe = null;
  const tryVer = String(url.searchParams.get('version') || '').trim();
  if (tryVer) {
    const x = await fetchCampaigns(at, acct, env, { risk: true, force: true, version: tryVer })
      .catch((e) => ({ status: 0, json: {}, text: String(e.message || e) }));
    versionProbe = {
      version: tryVer,
      httpStatus: x.status,
      count: campaignRows(x.json).length,
      digest: digestCampaigns(x.json),
    };
  }

  let variants = null;
  if (url.searchParams.get('probe') === '1') {
    const one = async (risk, force) => {
      const x = await fetchCampaigns(at, acct, env, { risk, force })
        .catch((e) => ({ status: 0, json: {}, text: String(e.message || e) }));
      return {
        risk,
        forceRefresh: force,
        httpStatus: x.status,
        count: campaignRows(x.json).length,
        digest: digestCampaigns(x.json),
      };
    };
    variants = [
      { risk: true, forceRefresh: true, httpStatus: r.status, count: rows.length, digest: digestCampaigns(r.json) },
      await one(false, true),
      await one(true, false),
    ];
  }

  const rh = await riskHeaders(acct, env);
  const sent = Object.keys(authHeaders(at, region, rh)).filter((k) => k !== 'authorization');
  return json({
    label: acct.label,
    region: region.key,
    api: region.api,
    httpStatus: r.status,
    count: rows.length,
    claimable: rows.filter((x) => x && isClaimable(x.claimStatus)).length,
    digest: digestCampaigns(r.json),
    sentHeaders: sent,
    clientVersion: CLIENT_VERSION,
    versionProbe,
    variants,
    /*** 工具会挑哪一条去领，以及凭哪个字段当 id */
    willClaim: (() => {
      const t = rows
        .filter((x) => x && isClaimable(x.claimStatus))
        .sort((a, b) => actionRank(a.actionType) - actionRank(b.actionType))[0];
      if (!t) return null;
      return {
        actionType: t.actionType ?? null,
        id: String(t.campaignId || t.campaignKey || t.key || t.id || '') || null,
        row: t,
      };
    })(),
    campaigns: rows,
    raw: r.json,
  });
}

/* ------------------------------------------------------------------ */
/* 设备通行证：本机 UMID 三件套，一次粘贴长期有效                        */
/* ------------------------------------------------------------------ */

/**
 * 保存某个账号的设备身份。必须带 accountId —— 没有「全局默认」这回事，
 * 否则刚添加完账号的人会以为自己已经配好了。
 */
/** 清除某账号的设备身份（不会回落到别处，因为这个账号就是没有了） */
/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */
function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function requireAdmin(request, env) {
  const url = new URL(request.url);
  const given =
    request.headers.get('X-Admin-Token') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    url.searchParams.get('token');
  if (!env.ADMIN_TOKEN) return { ok: false, res: json({ error: '未配置 ADMIN_TOKEN' }, 500) };
  if (!timingSafeEqual(given, env.ADMIN_TOKEN)) return { ok: false, res: json({ error: '登录密码不正确' }, 401) };
  return { ok: true };
}

function requireCron(request, env) {
  const secret = env.CRON_SECRET || env.ADMIN_TOKEN;
  const url = new URL(request.url);
  const given = request.headers.get('X-Cron-Secret') || url.searchParams.get('key');
  if (!secret) return { ok: false, res: json({ error: '未配置 CRON_SECRET / ADMIN_TOKEN' }, 500) };
  if (!timingSafeEqual(given, secret)) return { ok: false, res: json({ error: '口令不对' }, 401) };
  return { ok: true };
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

const __mod = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      if (path === '/cron') {
        const c = requireCron(request, env);
        if (!c.ok) return c.res;
        return handleRun(request, env, false);
      }

      if (!path.startsWith('/api/')) return json({ error: 'not found' }, 404);

      const a = requireAdmin(request, env);
      if (!a.ok) return a.res;

      if (path === '/api/list' && method === 'GET') return handleList(request, env);
      if (path === '/api/login/start' && method === 'POST') return handleLoginStart(request, env);
      if (path === '/api/login/poll' && method === 'GET') return handleLoginPoll(request, env);
      if (path === '/api/remove' && method === 'POST') return handleRemove(request, env);
      if (path === '/api/disable' && method === 'POST') return handleDisable(request, env);
      if (path === '/api/rename' && method === 'POST') return handleRename(request, env);
      if (path === '/api/inspect' && method === 'GET') return handleInspect(request, env);
      if (path === '/api/run' && method === 'POST') {
        const force = url.searchParams.get('force') === '1';
        return handleRun(request, env, force);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  },

  /** Cloudflare Cron Trigger 到点自动跑 */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const list = await listAccounts(env);
        for (const meta of list) {
          const acct = await getAccount(env, meta.id);
          if (!acct || acct.disabled) continue;
          try {
            await signinOne(env, acct, { force: false });
          } catch {
            /* 单账号失败不影响其他账号 */
          }
        }
      })()
    );
  },
};

return { fetch: __mod.fetch, scheduled: __mod.scheduled };
})();


/* ================================================================== */
/* 模块四：外壳 —— 绑定适配 / 路由分发 / 控制台 */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* 外壳                                                                */
/*                                                                     */
/* 只做三件事：                                                        */
/*   1. 把共享绑定翻译成两个模块各自认识的 env（KV 按前缀隔离）          */
/*   2. 按路径前缀把请求分发给对应模块                                  */
/*   3. 渲染控制台页面，并提供跨平台的汇总与批量签到                    */
/* ------------------------------------------------------------------ */

/* ---------------- 绑定适配 ---------------- */

/** 把共享 KV 包装成带前缀的视图，各平台互不越界 */
function kvScope(kv, prefix) {
  const strip = (keys) => (keys || []).map((x) => ({ ...x, name: String(x.name).slice(prefix.length) }));
  return {
    async get(k, o) {
      return kv.get(prefix + k, o);
    },
    async put(k, v, o) {
      return kv.put(prefix + k, v, o);
    },
    async delete(k) {
      return kv.delete(prefix + k);
    },
    async list(o = {}) {
      const r = await kv.list({ ...o, prefix: prefix + (o.prefix || '') });
      return { ...r, keys: strip(r.keys) };
    },
  };
}

/** 没绑 KV 时给出一个会说话的桩，而不是 undefined 引发的 TypeError */
function missingKV(hint) {
  const boom = () => {
    throw new Error(hint);
  };
  return { get: boom, put: boom, delete: boom, list: boom };
}

function kvFor(env, prefix) {
  if (env.KV) return kvScope(env.KV, prefix);
  return missingKV('未绑定 KV：请给 Worker 添加一个 KV 命名空间，变量名填 KV');
}

function traeEnv(env) {
  return {
    TRAE_KV: kvFor(env, 'trae:'),
    TRAE_MASTER_KEY: env.MASTER_KEY,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
  };
}

function wbEnv(env) {
  return {
    WB_KV: kvFor(env, 'wb:'),
    WB_MASTER_KEY: env.MASTER_KEY,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
  };
}

function qoderEnv(env) {
  return {
    QODER_KV: kvFor(env, 'qoder:'),
    QODER_MASTER_KEY: env.MASTER_KEY,
    ADMIN_TOKEN: env.ADMIN_TOKEN,
    CRON_SECRET: env.CRON_SECRET,
    // UMID 三件套（可选）：让请求看起来来自一台真实客户端。
    // 由本机 Qoder 客户端 / qodercli 的 runtime-info 组件生成，Worker 造不出来。
    QODER_MACHINE_TOKEN: env.QODER_MACHINE_TOKEN,
    QODER_MACHINE_CODE: env.QODER_MACHINE_CODE,
    QODER_MACHINE_TYPE: env.QODER_MACHINE_TYPE,
  };
}

/* ---------------- 通用响应与鉴权 ---------------- */

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ''));
  const y = new TextEncoder().encode(String(b ?? ''));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function requireAdmin(request, env) {
  const url = new URL(request.url);
  const given =
    request.headers.get('X-Admin-Token') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    url.searchParams.get('token');
  if (!env.ADMIN_TOKEN) return { ok: false, res: json({ error: '未配置 ADMIN_TOKEN' }, 500) };
  if (!safeEqual(given, env.ADMIN_TOKEN)) return { ok: false, res: json({ error: '登录密码不正确' }, 401) };
  return { ok: true };
}

function requireCron(request, env) {
  const secret = env.CRON_SECRET || env.ADMIN_TOKEN;
  const url = new URL(request.url);
  const given = request.headers.get('X-Cron-Secret') || url.searchParams.get('key');
  if (!secret) return { ok: false, res: json({ error: '未配置 CRON_SECRET / ADMIN_TOKEN' }, 500) };
  if (!safeEqual(given, secret)) return { ok: false, res: json({ error: '口令不对' }, 401) };
  return { ok: true };
}

/** 子模块只认 request.url 上的 path，这里按前缀改写后转发 */
function repath(request, path) {
  const u = new URL(request.url);
  u.pathname = path || '/';
  return new Request(u.toString(), request);
}

/** 以内部请求的方式驱动某个平台的 /api/run，拿到它的汇总 */
async function runPlatform(mod, env, origin, force) {
  const target = new URL('/api/run' + (force ? '?force=1' : ''), origin);
  const req = new Request(target.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Token': String(env.ADMIN_TOKEN || '') },
    body: '{}',
  });
  const res = await mod.fetch(req, env, { waitUntil() {} });
  const data = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
  return data;
}

async function runAll(env, origin, force) {
  const out = {};
  for (const [key, mod, e] of [
    ['trae', Trae, traeEnv(env)],
    ['wb', WorkBuddy, wbEnv(env)],
    ['qoder', Qoder, qoderEnv(env)],
  ]) {
    try {
      out[key] = await runPlatform(mod, e, origin, force);
    } catch (err) {
      out[key] = { error: err.message || String(err) };
    }
  }
  const result = {
    at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
    ...out,
  };
  // 通知放在最后：失败只记一笔，不能影响签到结果
  try {
    const n = await notifyRun(env, result);
    if (n && n.errors) result.notifyError = n.errors;
  } catch (err) {
    result.notifyError = [String(err.message || err)];
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* MCP Server（/mcp，Streamable HTTP JSON-RPC）                         */
/* ------------------------------------------------------------------ */

const MCP_TOOLS = [
  {
    name: 'list_accounts',
    description: '列出 Trae / WorkBuddy / Qoder 所有账号、签到状态与积分余额',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'run_checkin',
    description: '立即执行三个平台签到并触发通知，返回签到结果',
    inputSchema: {
      type: 'object',
      properties: { force: { type: 'boolean', description: '是否强制重新检查签到' } },
    },
  },
  {
    name: 'list_notify_bots',
    description: '列出已配置的通知机器人（不含任何密钥）',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function platformListAll(env) {
  const out = {};
  for (const [key, mod, e] of [
    ['trae', Trae, traeEnv(env)],
    ['wb', WorkBuddy, wbEnv(env)],
    ['qoder', Qoder, qoderEnv(env)],
  ]) {
    try {
      const req = new Request('https://internal/api/list', {
        method: 'GET',
        headers: { 'X-Admin-Token': String(env.ADMIN_TOKEN || '') },
      });
      const res = await mod.fetch(req, e, { waitUntil() {} });
      out[key] = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
    } catch (err) {
      out[key] = { error: err.message || String(err) };
    }
  }
  return out;
}

async function handleMcp(request, env, origin) {
  if (request.method.toUpperCase() !== 'POST') {
    return json({ error: 'MCP 端点只支持 POST' }, 405);
  }
  const a = requireAdmin(request, env);
  if (!a.ok) return a.res;
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  const handleOne = async (msg) => {
    const hasId = msg && Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId ? msg.id : null;
    const methodName = String(msg?.method || '');
    const params = msg?.params && typeof msg.params === 'object' ? msg.params : {};
    if (!methodName) return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    if (!hasId) return null; // notification
    if (methodName === 'initialize') {
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: String(params.protocolVersion || '2025-03-26'),
          capabilities: { tools: {} },
          serverInfo: { name: 'checkin', version: BUILD },
        },
      };
    }
    if (methodName === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (methodName === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (methodName === 'tools/call') {
      const name = String(params.name || '');
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        let result;
        if (name === 'list_accounts') {
          result = await platformListAll(env);
        } else if (name === 'run_checkin') {
          result = await runAll(env, origin, !!args.force);
        } else if (name === 'list_notify_bots') {
          const cfg = await loadNotifyConfig(env);
          result = (cfg.bots || []).map((b) => ({
            id: b.id, name: b.name, type: b.type, enabled: b.enabled !== false,
            scope: b.scope === 'pick' ? 'pick' : 'all',
            accountCount: Array.isArray(b.accountIds) ? b.accountIds.length : 0,
          }));
        } else {
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '未知工具：' + name }], isError: true } };
        }
        return {
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false },
        };
      } catch (e) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(e.message || e) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + methodName } };
  };
  if (Array.isArray(body)) {
    const out = [];
    for (const m of body) {
      const r = await handleOne(m);
      if (r) out.push(r);
    }
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const r = await handleOne(body);
  return r ? json(r) : new Response(null, { status: 202 });
}

/* ------------------------------------------------------------------ */
/* 签到结果通知：Telegram / QQ 官方机器人                              */
/*                                                                     */
/* 三个渠道都靠环境变量开关，配了哪个发哪个；全部没配就静默跳过。          */
/* 通知失败只记在返回值的 notifyError 里，绝不影响签到本身。              */
/* ------------------------------------------------------------------ */

const NOTIFY_TIMEOUT = 12000;

/* 本机抓 openid 的脚本，从 /qq/openid-helper.mjs 下载 */
const QQ_OPENID_HELPER = `#!/usr/bin/env node
/**
 * 取 QQ 机器人给你的 user_openid
 *
 * 用法： node openid-helper.mjs <AppID> <AppSecret>
 *
 * 原理：WebSocket 是客户端主动往外连，不需要域名、不需要备案。
 * 连上后用 intents(1<<25) 订阅「私聊 / 群里 @」事件，你给机器人发一条消息，
 * 脚本从事件里取出 author.user_openid 打印出来，然后自己退出。
 *
 * 只依赖 Node 18+（内置 fetch 和 WebSocket）。
 */
const [appId, secret] = process.argv.slice(2);

if (!appId || !secret) {
  console.error('用法: node openid-helper.mjs <AppID> <AppSecret>');
  process.exit(1);
}

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API = 'https://api.sgroup.qq.com';
const INTENTS_GROUP_AND_C2C = 1 << 25;

async function main() {
  console.log('1/3 换取 access_token…');
  const tr = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: secret }),
  });
  const tj = await tr.json().catch(() => ({}));
  if (!tj.access_token) {
    console.error('✗ 换取 token 失败：' + JSON.stringify(tj));
    console.error('  检查 AppID / AppSecret 是否正确。');
    process.exit(1);
  }

  console.log('2/3 获取 WebSocket 网关…');
  const gr = await fetch(API + '/gateway', {
    headers: { authorization: 'QQBot ' + tj.access_token },
  });
  const gj = await gr.json().catch(() => ({}));
  if (!gj.url) {
    console.error('✗ 获取网关失败：' + JSON.stringify(gj));
    process.exit(1);
  }

  console.log('3/3 已连接，请现在用手机 QQ 给机器人发一条私聊消息…');
  console.log('    （60 秒内有效，收到后脚本会自己退出）');
  console.log('');

  const ws = new WebSocket(gj.url);
  let seq = null;
  let heartbeat = null;
  const timer = setTimeout(() => {
    console.error('✗ 超时：60 秒内没收到消息。');
    console.error('  确认机器人已开通「私聊消息」权限，并且是直接私聊它。');
    cleanup(1);
  }, 60000);

  function cleanup(code) {
    clearTimeout(timer);
    if (heartbeat) clearInterval(heartbeat);
    try { ws.close(); } catch (e) {}
    setTimeout(() => process.exit(code), 80);
  }

  ws.onopen = () => console.log('   连接已建立，等待鉴权…');

  ws.onmessage = (ev) => {
    let p2;
    try { p2 = JSON.parse(ev.data); } catch (e) { return; }
    if (p2.s) seq = p2.s;

    if (p2.op === 10) {
      ws.send(JSON.stringify({
        op: 2,
        d: {
          token: 'QQBot ' + tj.access_token,
          intents: INTENTS_GROUP_AND_C2C,
          shard: [0, 1],
          properties: { $os: 'linux', $browser: 'node', $device: 'node' },
        },
      }));
      heartbeat = setInterval(() => {
        try { ws.send(JSON.stringify({ op: 1, d: seq })); } catch (e) {}
      }, 40000);
      return;
    }

    if (p2.op === 9) {
      console.error('✗ 鉴权失败：intents 没权限。去 q.qq.com 确认机器人开通了「私聊消息」事件。');
      cleanup(1);
      return;
    }

    if (p2.op !== 0 || !p2.t) return;

    if (p2.t === 'READY') {
      console.log('   鉴权通过，正在等你发消息…');
      return;
    }

    const d = p2.d || {};
    const author = d.author || {};
    const oid = author.user_openid || author.member_openid || d.user_openid || '';
    if (oid) {
      console.log('');
      console.log('==============================================');
      console.log('✅ 拿到了 OpenID：');
      console.log('');
      console.log('   ' + oid);
      console.log('');
      console.log('事件类型: ' + p2.t);
      console.log('==============================================');
      console.log('');
      console.log('把上面这串填进签到控制台 → 通知 → QQ 机器人的「OpenID」，保存即可。');
      cleanup(0);
      return;
    }

    console.log('   收到事件 ' + p2.t + '，不是消息事件，继续等…');
  };

  ws.onerror = () => console.error('   连接异常，继续等待…');
}

main().catch((e) => {
  console.error('✗ ' + (e && e.message ? e.message : e));
  process.exit(1);
});
`;

/* 通知配置存在 KV 里（加密），环境变量只作为「还没在页面配过」时的默认值 */
const NOTIFY_KEY = 'config';

function envNotifyDefaults(env) {
  const s = (k) => String(env?.[k] || '').trim();
  const cfg = {};
  if (s('TG_BOT_TOKEN') || s('TG_CHAT_ID')) {
    cfg.telegram = { enabled: true, token: s('TG_BOT_TOKEN'), chatId: s('TG_CHAT_ID') };
  }
  if (s('QQ_APP_ID') || s('QQ_OPENID')) {
    cfg.qq = { enabled: true, appId: s('QQ_APP_ID'), secret: s('QQ_APP_SECRET'),
      openid: s('QQ_OPENID'), sandbox: /^(1|true|yes)$/i.test(s('QQ_SANDBOX')) };
  }
  return cfg;
}

/* 通知配置自带一套加解密：sealRecord 定义在 Trae 模块内部，顶层拿不到，
   而且这里用独立的 HKDF info，和账号记录互不影响。 */
function nvB64(buf) {
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += String.fromCharCode(b[i]);
  return btoa(out);
}

function nvUnb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function nvKey(env, salt) {
  const raw = String(env.MASTER_KEY || '').trim();
  if (!raw) throw new Error('缺少 MASTER_KEY');
  const master = nvUnb64(raw);
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节');
  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('notify/v1/config') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function nvSeal(env, obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await nvKey(env, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, s: nvB64(salt), i: nvB64(iv), d: nvB64(ct) });
}

async function nvOpen(env, text) {
  const box = JSON.parse(text);
  const key = await nvKey(env, nvUnb64(box.s));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nvUnb64(box.i) }, key, nvUnb64(box.d));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* 把旧版单 Telegram / 单 QQ 配置迁移成多机器人列表 */
function normalizeNotifyConfig(cfg) {
  if (Array.isArray(cfg?.bots)) {
    return { bots: cfg.bots.filter((b) => b && typeof b === 'object') };
  }
  const bots = [];
  const t = cfg?.telegram;
  if (t && (t.token || t.chatId)) {
    bots.push({
      id: 'legacy-telegram', name: 'Telegram', type: 'telegram', enabled: t.enabled !== false,
      scope: 'all', accountIds: [], token: t.token || '', chatId: t.chatId || '',
    });
  }
  const q = cfg?.qq;
  if (q && (q.appId || q.openid || q.secret)) {
    bots.push({
      id: 'legacy-qq', name: 'QQ 机器人', type: 'qq', enabled: q.enabled !== false,
      scope: 'all', accountIds: [], appId: q.appId || '', secret: q.secret || '',
      openid: q.openid || '', sandbox: !!q.sandbox,
    });
  }
  return { bots };
}

async function loadNotifyConfig(env) {
  try {
    const raw = await kvFor(env, 'notify:').get(NOTIFY_KEY);
    if (raw) return normalizeNotifyConfig(await nvOpen(env, raw));
  } catch {
    /* 解不开就当没配过 */
  }
  return normalizeNotifyConfig(envNotifyDefaults(env));
}

async function saveNotifyConfig(env, cfg) {
  await kvFor(env, 'notify:').put(NOTIFY_KEY, await nvSeal(env, cfg));
}

/** 把配置收敛成「能直接发」的机器人列表（每个机器人可带账号范围） */
async function notifyChannels(env) {
  const cfg = await loadNotifyConfig(env);
  const out = [];
  const str = (v) => String(v || '').trim();
  (cfg.bots || []).forEach((b, i) => {
    if (!b || b.enabled === false) return;
    const name = str(b.name) || (i + 1) + '号bot';
    const scope = b.scope === 'pick' ? 'pick' : 'all';
    const accountIds = Array.isArray(b.accountIds) ? b.accountIds.map(String).filter(Boolean) : [];
    if (b.type === 'qq') {
      if (str(b.appId) && str(b.secret) && str(b.openid)) {
        out.push({
          id: str(b.id) || 'bot-' + (i + 1), name, type: 'qq', scope, accountIds,
          appId: str(b.appId), secret: str(b.secret), openid: str(b.openid), sandbox: !!b.sandbox,
        });
      }
      return;
    }
    if (b.type === 'bark') {
      if (str(b.key)) {
        out.push({
          id: str(b.id) || 'bot-' + (i + 1), name, type: 'bark', scope, accountIds,
          server: str(b.server) || 'https://api.day.app', key: str(b.key),
        });
      }
      return;
    }
    if (b.type === 'yuanbao') {
      if (str(b.appKey) && str(b.appSecret)) {
        out.push({
          id: str(b.id) || 'bot-' + (i + 1), name, type: 'yuanbao', scope, accountIds,
          appKey: str(b.appKey), appSecret: str(b.appSecret),
        });
      }
      return;
    }
    if (b.type === 'email') {
      const provider = b.provider === 'cf' ? 'cf' : b.provider === 'smtp' ? 'smtp' : 'resend';
      if (str(b.to)) {
        out.push({
          id: str(b.id) || 'bot-' + (i + 1), name, type: 'email', scope, accountIds,
          provider, to: str(b.to), from: str(b.from), apiKey: str(b.apiKey),
          host: str(b.host), port: str(b.port), user: str(b.user), pass: str(b.pass),
          tls: str(b.tls) || 'auto',
        });
      }
      return;
    }
    if (b.type === 'mcp') {
      if (str(b.url)) {
        out.push({
          id: str(b.id) || 'bot-' + (i + 1), name, type: 'mcp', scope, accountIds,
          url: str(b.url), mcpToken: str(b.mcpToken),
        });
      }
      return;
    }
    if (b.type === 'dingtalk') {
      if (str(b.url)) {
        out.push({
          id: str(b.id) || 'bot-' + (i + 1), name, type: 'dingtalk', scope, accountIds,
          url: str(b.url), secret: str(b.secret), keyword: str(b.keyword),
        });
      }
      return;
    }
    if (str(b.token) && str(b.chatId)) {
      out.push({
        id: str(b.id) || 'bot-' + (i + 1), name, type: 'telegram', scope, accountIds,
        token: str(b.token), chatId: str(b.chatId),
      });
    }
  });
  return out;
}

/** 给前端看：配置要 admin token 才能调，明文字段照常返回方便核对/修改 */
async function notifyConfigForUi(env) {
  const cfg = await loadNotifyConfig(env);
  const bots = (cfg.bots || []).map((b, i) => ({
    id: String(b.id || 'bot-' + (i + 1)),
    name: String(b.name || (i + 1) + '号bot'),
    type: ['qq', 'bark', 'yuanbao', 'email', 'mcp', 'dingtalk'].includes(b.type) ? b.type : 'telegram',
    enabled: b.enabled !== false,
    scope: b.scope === 'pick' ? 'pick' : 'all',
    accountIds: Array.isArray(b.accountIds) ? b.accountIds.map(String) : [],
    token: b.token || '', chatId: b.chatId || '',
    appId: b.appId || '', secret: b.secret || '', openid: b.openid || '', sandbox: !!b.sandbox,
    server: b.server || '', key: b.key || '',
    appKey: b.appKey || '', appSecret: b.appSecret || '',
    provider: b.provider || 'resend', to: b.to || '', from: b.from || '',
    apiKey: b.apiKey || '', host: b.host || '', port: b.port || '', user: b.user || '', pass: b.pass || '',
    tls: b.tls || 'auto', url: b.url || '', mcpToken: b.mcpToken || '',
    keyword: b.keyword || '',
  }));
  return {
    bots,
    fromEnv: !(await kvFor(env, 'notify:').get(NOTIFY_KEY)),
  };
}

async function notifyFetch(url, { method = 'POST', headers = {}, body, timeout = NOTIFY_TIMEOUT } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await r.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    return { status: r.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/* ---- Telegram ---- */
async function sendTelegram(cfg, text) {
  const r = await notifyFetch('https://api.telegram.org/bot' + cfg.token + '/sendMessage', {
    headers: { 'content-type': 'application/json' },
    body: { chat_id: cfg.chatId, text, disable_web_page_preview: true },
  });
  if (r.status >= 400 || r.json.ok === false) {
    throw new Error('Telegram HTTP ' + r.status + '：' + (r.json.description || r.text.slice(0, 120)));
  }
}

/* ---- QQ 官方机器人（HTTP 主动消息，不走 WebSocket） ---- */
let qqToken = null;

async function qqAccessToken(cfg) {
  if (qqToken && qqToken.appId === cfg.appId && qqToken.exp > Date.now()) return qqToken.token;
  const r = await notifyFetch('https://bots.qq.com/app/getAppAccessToken', {
    headers: { 'content-type': 'application/json' },
    body: { appId: cfg.appId, clientSecret: cfg.secret },
  });
  const token = r.json.access_token || r.json.accessToken;
  if (r.status >= 400 || !token) {
    throw new Error('QQ 换 access_token 失败 HTTP ' + r.status + '：' + r.text.slice(0, 140));
  }
  const ttl = Number(r.json.expires_in || r.json.expiresIn || 7200);
  qqToken = { appId: cfg.appId, token, exp: Date.now() + Math.max(60, ttl - 120) * 1000 };
  return token;
}

async function sendQQ(cfg, text) {
  // QQ 官方机器人：HTTP 主动消息（WebSocket 只用于接收事件，发消息用不上）
  const token = await qqAccessToken(cfg);
  const base = cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
  const r = await notifyFetch(base + '/v2/users/' + encodeURIComponent(cfg.openid) + '/messages', {
    headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token },
    body: { content: text, msg_type: 0 },
  });
  if (r.status >= 400) {
    throw new Error('QQ 发送失败 HTTP ' + r.status + '：' + (r.json.message || r.text.slice(0, 140)));
  }
}

/* ---- Bark（iOS 推送） ---- */
async function sendBark(cfg, text) {
  const lines = String(text || '').split('\n');
  const title = (lines.shift() || '签到完成').replace(/^[^\s]+\s*/, '').slice(0, 60) || '签到完成';
  const body = lines.join('\n').trim() || title;
  const base = String(cfg.server || 'https://api.day.app').replace(/\/+$/, '');
  const r = await notifyFetch(base + '/push', {
    headers: { 'content-type': 'application/json' },
    body: { device_key: cfg.key, title, body, group: '签到' },
  });
  const code = Number(r.json.code || 0);
  if (r.status >= 400 || (code && code !== 200)) {
    throw new Error('Bark 发送失败 HTTP ' + r.status + '：' + (r.json.message || r.text.slice(0, 120)));
  }
}

/* ---- 元宝机器人（腾讯元宝 Bot：sign-token + WebSocket 推送） ---- */
const YB_API = 'https://bot.yuanbao.tencent.com';
const YB_WS = 'wss://bot-wss.yuanbao.tencent.com/wss/connection';
const YB_BIZ_MODULE = 'yuanbao_openclaw_proxy';

function ybVarint(v) {
  v = BigInt(v);
  const out = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) out.push(b | 0x80);
    else { out.push(b); break; }
  }
  return Uint8Array.from(out);
}
function ybConcat(arrs) {
  let len = 0;
  for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
function ybFieldVarint(num, val) {
  return ybConcat([ybVarint(num * 8), ybVarint(val)]);
}
function ybFieldBytes(num, bytes) {
  if (!bytes || !bytes.length) return new Uint8Array(0);
  return ybConcat([ybVarint(num * 8 + 2), ybVarint(bytes.length), bytes]);
}
function ybFieldStr(num, s) {
  if (!s) return new Uint8Array(0);
  return ybFieldBytes(num, new TextEncoder().encode(String(s)));
}
function ybReadVarint(buf, pos) {
  let v = 0n, shift = 0n, p = pos;
  while (true) {
    const b = buf[p++];
    v |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
  }
  return [Number(v), p];
}
function ybParseFields(buf) {
  const out = [];
  let p = 0;
  while (p < buf.length) {
    let tag;
    [tag, p] = ybReadVarint(buf, p);
    const num = tag >> 3, wt = tag & 7;
    if (wt === 0) {
      let v;
      [v, p] = ybReadVarint(buf, p);
      out.push({ num, wt, val: v });
    } else if (wt === 2) {
      let len;
      [len, p] = ybReadVarint(buf, p);
      out.push({ num, wt, val: buf.subarray(p, p + len) });
      p += len;
    } else if (wt === 1) {
      out.push({ num, wt, val: buf.subarray(p, p + 8) });
      p += 8;
    } else if (wt === 5) {
      out.push({ num, wt, val: buf.subarray(p, p + 4) });
      p += 4;
    } else break;
  }
  return out;
}
const ybGetStr = (f, n) => { const x = f.find((x) => x.num === n); return x ? new TextDecoder().decode(x.val) : ''; };
const ybGetBytes = (f, n) => { const x = f.find((x) => x.num === n); return x ? x.val : new Uint8Array(0); };
const ybGetVarint = (f, n) => { const x = f.find((x) => x.num === n); return x ? x.val : 0; };

let ybSeq = 1;
function ybConnMsg(cmdType, cmd, msgId, module, data) {
  const hp = [];
  if (cmdType) hp.push(ybFieldVarint(1, cmdType));
  if (cmd) hp.push(ybFieldStr(2, cmd));
  hp.push(ybFieldVarint(3, ybSeq++));
  if (msgId) hp.push(ybFieldStr(4, msgId));
  if (module) hp.push(ybFieldStr(5, module));
  return ybConcat([ybFieldBytes(1, ybConcat(hp)), ybFieldBytes(2, data)]);
}
function ybAuthFrame(botId, source, token, msgId) {
  const ab = ybConcat([ybFieldStr(1, botId), ybFieldStr(2, source), ybFieldStr(3, token)]);
  const db = ybConcat([ybFieldStr(1, '2.18.3'), ybFieldStr(2, 'linux'), ybFieldStr(10, '17'), ybFieldStr(24, '2026.1')]);
  const rb = ybConcat([ybFieldStr(1, 'ybBot'), ybFieldBytes(2, ab), ybFieldBytes(3, db)]);
  return ybConnMsg(0, 'auth-bind', msgId, 'conn_access', rb);
}
function ybHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}
async function yuanbaoSignToken(cfg) {
  const appKey = String(cfg.appKey || '').trim();
  const appSecret = String(cfg.appSecret || '').trim();
  if (!appKey || !appSecret) throw new Error('元宝机器人缺少 AppID / AppSecret');
  const nonce = ybHex(crypto.getRandomValues(new Uint8Array(16)));
  const timestamp = new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', '+08:00').replace(/\.\d{3}/, '');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(nonce + timestamp + appKey + appSecret));
  const signature = ybHex(new Uint8Array(sig));
  const r = await notifyFetch(YB_API + '/api/v5/robotLogic/sign-token', {
    headers: {
      'content-type': 'application/json',
      'X-AppVersion': '2.18.3',
      'X-OperationSystem': 'linux',
      'X-Instance-Id': '17',
      'X-Bot-Version': '2026.1',
    },
    body: { app_key: appKey, nonce, signature, timestamp },
  });
  const j = r.json || {};
  if (r.status >= 400 || j.code !== 0 || !j.data || !j.data.token) {
    throw new Error('元宝换 token 失败 HTTP ' + r.status + '：' + (j.msg || r.text.slice(0, 120)));
  }
  return { token: j.data.token, botId: j.data.bot_id, source: j.data.source || 'web' };
}
async function yuanbaoPush(cfg, text) {
  const tok = await yuanbaoSignToken(cfg);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (ws && (ws.readyState === 0 || ws.readyState === 1)) ws.close(); } catch { /* ignore */ }
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => finish(new Error('元宝推送超时')), 15000);
    try {
      ws = new WebSocket(YB_WS);
    } catch (e) {
      return finish(e);
    }
    ws.binaryType = 'arraybuffer';
    const authId = 'auth_' + Date.now();
    const qbiId = 'qbi_' + Date.now();
    const msgId = 'msg_' + Date.now();
    ws.addEventListener('open', () => {
      try { ws.send(ybAuthFrame(tok.botId, tok.source, tok.token, authId)); } catch (e) { finish(e); }
    });
    ws.addEventListener('error', () => finish(new Error('元宝 WebSocket 连接失败')));
    ws.addEventListener('close', () => { if (!settled) finish(new Error('元宝 WebSocket 提前断开')); });
    ws.addEventListener('message', async (ev) => {
      try {
        let raw = ev.data;
        if (typeof Blob !== 'undefined' && raw instanceof Blob) raw = await raw.arrayBuffer();
        if (raw instanceof ArrayBuffer) raw = new Uint8Array(raw);
        if (!(raw instanceof Uint8Array)) return;
        const f = ybParseFields(raw);
        const head = ybParseFields(ybGetBytes(f, 1));
        const cmd = ybGetStr(head, 2);
        const mid = ybGetStr(head, 4);
        const body = ybGetBytes(f, 2);
        if (cmd === 'auth-bind' && mid === authId) {
          const r = ybParseFields(body);
          if (ybGetVarint(r, 1) !== 0) return finish(new Error('元宝认证失败：' + (ybGetStr(r, 2) || '未知错误')));
          ws.send(ybConnMsg(0, 'query_bot_info', qbiId, YB_BIZ_MODULE, ybFieldStr(1, tok.botId)));
        } else if (cmd === 'query_bot_info' && mid === qbiId) {
          const r = ybParseFields(body);
          const info = ybParseFields(ybGetBytes(r, 3));
          const owner = ybGetStr(info, 2);
          if (!owner) return finish(new Error('元宝机器人未返回所有者账号'));
          const txt = String(text || '').slice(0, 4000);
          const msgBody = ybConcat([ybFieldStr(1, 'TIMTextElem'), ybFieldBytes(2, ybFieldStr(1, txt))]);
          const biz = ybConcat([
            ybFieldStr(1, msgId), ybFieldStr(2, owner), ybFieldStr(3, tok.botId), ybFieldBytes(5, msgBody),
          ]);
          ws.send(ybConnMsg(0, 'send_c2c_message', msgId, YB_BIZ_MODULE, biz));
        } else if (cmd === 'send_c2c_message' && mid === msgId) {
          const r = ybParseFields(body);
          const code = ybGetVarint(r, 1);
          if (code !== 0) return finish(new Error('元宝发送失败：' + (ybGetStr(r, 2) || ('code=' + code))));
          finish();
        }
      } catch (e) {
        finish(e);
      }
    });
  });
}

/* ---- 邮件（Resend / Cloudflare send_email / SMTP） ---- */
async function sendSmtpEmail(cfg, from, toList, subject, text) {
  const host = String(cfg.host || '').trim();
  const port = Number(cfg.port || 465);
  const user = String(cfg.user || '').trim();
  const pass = String(cfg.pass || '');
  if (!host) throw new Error('SMTP 未填主机');
  if (port === 25) throw new Error('Cloudflare 禁止连接 25 端口，请改用 465 / 587 或 Resend');
  const tlsMode = cfg.tls && cfg.tls !== 'auto' ? cfg.tls : (port === 465 ? 'on' : port === 587 ? 'starttls' : 'off');
  const { connect } = await import('cloudflare:sockets');
  let socket = connect(
    { hostname: host, port },
    { secureTransport: tlsMode === 'on' ? 'on' : tlsMode === 'starttls' ? 'starttls' : 'off' }
  );
  let writer = socket.writable.getWriter();
  let reader = socket.readable.getReader();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buffer = '';
  async function readReply() {
    const lines = [];
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) {
        const { value, done } = await reader.read();
        if (done) throw new Error('SMTP 连接已关闭');
        buffer += dec.decode(value, { stream: true });
        continue;
      }
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const code = Number(line.slice(0, 3));
        if (code >= 400) throw new Error('SMTP ' + code + '：' + (line.slice(4) || line));
        return { code, line };
      }
    }
  }
  async function cmd(s) {
    await writer.write(enc.encode(s + '\r\n'));
    return await readReply();
  }
  try {
    const greet = await readReply();
    if (greet.code !== 220) throw new Error('SMTP 握手失败：' + greet.line);
    let ehlo = await cmd('EHLO checkin.worker');
    if (ehlo.code !== 250) throw new Error('SMTP EHLO 失败：' + ehlo.line);
    if (tlsMode === 'starttls') {
      const st = await cmd('STARTTLS');
      if (st.code !== 220) throw new Error('SMTP STARTTLS 失败：' + st.line);
      socket = socket.startTls();
      writer = socket.writable.getWriter();
      reader = socket.readable.getReader();
      buffer = '';
      ehlo = await cmd('EHLO checkin.worker');
      if (ehlo.code !== 250) throw new Error('SMTP EHLO 失败：' + ehlo.line);
    }
    if (user && pass) {
      const a1 = await cmd('AUTH LOGIN');
      if (a1.code !== 334) throw new Error('SMTP 不支持 AUTH LOGIN：' + a1.line);
      const a2 = await cmd(nvB64(enc.encode(user)));
      if (a2.code !== 334) throw new Error('SMTP 账号被拒绝：' + a2.line);
      const a3 = await cmd(nvB64(enc.encode(pass)));
      if (a3.code !== 235) throw new Error('SMTP 登录失败：' + a3.line);
    }
    const mf = await cmd('MAIL FROM:<' + from + '>');
    if (mf.code !== 250) throw new Error('SMTP MAIL FROM 失败：' + mf.line);
    for (const to of toList) {
      const rt = await cmd('RCPT TO:<' + to + '>');
      if (rt.code !== 250 && rt.code !== 251) throw new Error('SMTP RCPT TO 失败：' + rt.line);
    }
    const d = await cmd('DATA');
    if (d.code !== 354) throw new Error('SMTP DATA 失败：' + d.line);
    const headers = [
      'From: <' + from + '>',
      'To: ' + toList.map((x) => '<' + x + '>').join(', '),
      'Subject: =?UTF-8?B?' + nvB64(enc.encode(subject)) + '?=',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      'Date: ' + new Date().toUTCString(),
    ];
    const body = String(text || '').replace(/\r?\n/g, '\r\n')
      .split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l)).join('\r\n');
    await writer.write(enc.encode(headers.join('\r\n') + '\r\n\r\n' + body + '\r\n.\r\n'));
    const dr = await readReply();
    if (dr.code !== 250) throw new Error('SMTP 发送失败：' + dr.line);
    try { await cmd('QUIT'); } catch { /* ignore */ }
  } finally {
    try { await writer.close(); } catch { /* ignore */ }
    try { socket.close(); } catch { /* ignore */ }
  }
}
async function sendEmail(env, cfg, text) {
  const lines = String(text || '').split('\n');
  const subject = (lines.shift() || '签到完成').replace(/^[^\s]+\s*/, '').slice(0, 80) || '签到完成';
  const body = lines.join('\n').trim() || subject;
  const toList = String(cfg.to || '').split(/[\s,;]+/).filter(Boolean);
  if (!toList.length) throw new Error('邮件未填收件人');
  const from = String(cfg.from || '').trim();
  if (cfg.provider === 'cf') {
    const binding = env && env.SEND_EMAIL;
    if (!binding || typeof binding.send !== 'function') {
      throw new Error('未绑定 SEND_EMAIL（需在 Cloudflare 配置 Email Routing 并绑定到 Worker）');
    }
    if (!from) throw new Error('邮件未填发件人');
    await binding.send({ from, to: toList.length === 1 ? toList[0] : toList, subject, text: body });
    return;
  }
  if (cfg.provider === 'smtp') {
    if (!from) throw new Error('邮件未填发件人');
    await sendSmtpEmail(cfg, from, toList, subject, body);
    return;
  }
  const apiKey = String(cfg.apiKey || '').trim();
  if (!apiKey) throw new Error('Resend 未填 API Key');
  const r = await notifyFetch('https://api.resend.com/emails', {
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: { from: from || 'Checkin <onboarding@resend.dev>', to: toList, subject, text: body },
  });
  if (r.status >= 400) {
    throw new Error('Resend 发送失败 HTTP ' + r.status + '：' + (r.json.message || r.text.slice(0, 120)));
  }
}

/* ---- MCP / Webhook 通知 ---- */
async function sendMcp(cfg, text) {
  const url = String(cfg.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('MCP 通知地址需为 http(s) URL');
  const lines = String(text || '').split('\n');
  const title = (lines[0] || '签到完成').replace(/^[^\s]+\s*/, '').slice(0, 80);
  const headers = { 'content-type': 'application/json' };
  if (cfg.mcpToken) headers.authorization = 'Bearer ' + cfg.mcpToken;
  const r = await notifyFetch(url, {
    headers,
    body: { event: 'checkin', title, text: String(text || ''), at: new Date().toISOString() },
  });
  if (r.status >= 400) throw new Error('MCP 通知失败 HTTP ' + r.status + '：' + r.text.slice(0, 120));
}

/* ---- 钉钉自定义机器人 ---- */
async function sendDingtalk(cfg, text) {
  let url = String(cfg.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('钉钉 Webhook 地址不合法');
  const secret = String(cfg.secret || '').trim();
  if (secret) {
    const ts = Date.now();
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts + '\n' + secret));
    const sign = nvB64(new Uint8Array(sig));
    url += (url.includes('?') ? '&' : '?') + 'timestamp=' + ts + '&sign=' + encodeURIComponent(sign);
  }
  let content = String(text || '').slice(0, 3500);
  const keyword = String(cfg.keyword || '').trim();
  if (keyword && !content.includes(keyword)) content = keyword + '\n' + content;
  const r = await notifyFetch(url, {
    headers: { 'content-type': 'application/json' },
    body: { msgtype: 'text', text: { content } },
  });
  const code = Number(r.json.errcode ?? 0);
  if (r.status >= 400 || code !== 0) {
    throw new Error('钉钉发送失败 HTTP ' + r.status + '：' + (r.json.errmsg || r.text.slice(0, 120)));
  }
}

/* ---- 汇总文本 ---- */
const PLATFORM_LABEL = { trae: 'Trae', wb: 'WorkBuddy', qoder: 'Qoder' };

function tally(d) {
  const rs = Array.isArray(d?.results) ? d.results : [];
  let ok = 0, skip = 0, bad = 0;
  for (const r of rs) {
    if (r.state === 'checked') ok++;
    else if (r.state === 'skipped' || r.state === 'already') skip++;
    else bad++;
  }
  return { ok, skip, bad, total: rs.length };
}

function formatReport(result, allowed = null) {
  const lines = [];
  const at = String(result.at || '').replace(' +08:00', '');
  lines.push('📋 签到完成 · ' + (at ? at.slice(5, 16) : ''));

  let anyBad = false;
  let matched = 0;
  let grand = 0;
  let grandKnown = false;
  let grandHasQoder = false;
  for (const key of ['trae', 'wb', 'qoder']) {
    const d = result[key];
    const name = PLATFORM_LABEL[key];
    if (!d) continue;
    // 指定账号的机器人：这个平台一个都没选就整段跳过
    const hasScoped = !allowed || [...allowed].some((k) => k.startsWith(key + ':'));
    if (!hasScoped) continue;
    if (d.error) {
      lines.push(`${name}  ❌ ${String(d.error).slice(0, 90)}`);
      anyBad = true;
      continue;
    }
    const allRs = Array.isArray(d.results) ? d.results : [];
    const rs = allowed ? allRs.filter((r) => allowed.has(key + ':' + r.id)) : allRs;
    if (allowed && !rs.length) continue;
    matched += rs.length;
    const t = tally({ results: rs });
    if (!t.total) { lines.push(`${name}  — 没有账号`); continue; }
    const mark = t.bad ? '⚠️' : '✅';
    if (t.bad) anyBad = true;
    // 分子用「已处理」= 新签 + 今日已签；否则全是已签时会显示成 0/1，看着像失败
    const done = t.ok + t.skip;
    const extra = [];
    if (t.ok) extra.push(`新签 ${t.ok}`);
    if (t.skip) extra.push(`已签 ${t.skip}`);
    if (t.bad) extra.push(`失败 ${t.bad}`);
    // 只有「全部是新签」时才不写后缀，其余情况都说明清楚
    const suffix = extra.length > 1 || t.skip || t.bad ? ' · ' + extra.join(' · ') : '';
    // 积分：Trae 用余额 credits，WorkBuddy 用可用余额 balance（查不到时回退本期 total），Qoder 用累计领取 totalCredit
    const valOf = (r) => {
      const raw = key === 'trae' ? r.credits : key === 'wb' ? (r.balance ?? r.total) : r.totalCredit;
      if (raw == null || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    let sum = 0, sumKnown = false;
    for (const r of rs) {
      const v = valOf(r);
      if (v != null) { sum += v; sumKnown = true; }
    }
    let balTxt = '';
    if (sumKnown) {
      grand += sum;
      grandKnown = true;
      if (key === 'qoder') grandHasQoder = true;
      const val = Math.round(sum * 100) / 100;
      balTxt = key === 'qoder' ? ` · 累计 ${val}` : ` · 总积分 ${val}`;
    }
    lines.push(`${name}  ${mark} ${done}/${t.total}${suffix}${balTxt}`);
    for (const r of rs.slice(0, 20)) {
      const stateTxt = r.msg ? String(r.msg).slice(0, 60)
        : r.state === 'checked' ? '已签到'
        : r.state === 'skipped' ? '今日已完成'
        : r.state === 'error' ? '失败' : '';
      const v = valOf(r);
      const pointTxt = v == null ? '' : (key === 'qoder' ? ` · 累计 ${Math.round(v * 100) / 100}` : ` · 积分 ${Math.round(v * 100) / 100}`);
      lines.push('   · ' + r.label + (stateTxt ? ' ' + stateTxt : '') + pointTxt);
    }
    if (rs.length > 20) lines.push('   · …还有 ' + (rs.length - 20) + ' 个');
  }
  // 指定账号范围但一条都没匹配到：这个机器人不发消息
  if (allowed && !matched && !anyBad) return '';
  if (grandKnown) {
    lines.push('', `💰 积分合计：${Math.round(grand * 100) / 100}${grandHasQoder ? '（含 Qoder 累计）' : ''}`);
  }
  if (anyBad) lines.push('', '需要处理的部分可以打开控制台看一眼。');
  return lines.join('\n');
}

async function notifyRun(env, result) {
  const bots = await notifyChannels(env);
  if (!bots.length) return { skipped: true };

  const names = bots.map((b) => b.name);
  const jobs = bots.map(async (bot) => {
    try {
      const allowed = bot.scope === 'pick' ? new Set(bot.accountIds) : null;
      const text = formatReport(result, allowed);
      if (!text) return null;
      if (bot.type === 'qq') await sendQQ(bot, text);
      else if (bot.type === 'bark') await sendBark(bot, text);
      else if (bot.type === 'yuanbao') await yuanbaoPush(bot, text);
      else if (bot.type === 'email') await sendEmail(env, bot, text);
      else if (bot.type === 'mcp') await sendMcp(bot, text);
      else if (bot.type === 'dingtalk') await sendDingtalk(bot, text);
      else await sendTelegram(bot, text);
      return null;
    } catch (e) {
      return bot.name + '：' + (e.message || e);
    }
  });

  const errors = (await Promise.all(jobs)).filter(Boolean);
  return errors.length ? { errors, channels: names } : { ok: true, channels: names };
}

/* ------------------------------------------------------------------ */
/* 控制台页面                                                          */
/* ------------------------------------------------------------------ */

/* 页面版本号：改这个就能确认线上跑的是不是新代码（问「改了怎么没生效」时先看它） */
const BUILD = '2027.1.1-beta.5';

const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>签到控制台 · Trae + WorkBuddy + Qoder</title>
<style>
  :root{
    --bg:#eef1f5;--glow-a:rgba(16,160,110,.11);--glow-b:rgba(56,110,220,.09);--grid:rgba(15,23,42,.035);
    --surface:#fff;--surface-2:#f6f8fa;--line:rgba(15,23,42,.09);--line-2:rgba(15,23,42,.16);
    --txt:#0c141d;--dim:#5e6a78;--pri:#0d8a61;--pri-ink:#fff;--ring:rgba(13,138,97,.16);
    --ok:#0d8a61;--ok-bg:rgba(13,138,97,.10);--warn:#9a6407;--warn-bg:rgba(190,124,15,.13);
    --bad:#bf3529;--bad-bg:rgba(191,53,41,.10);--idle:#5e6a78;--idle-bg:rgba(15,23,42,.055);
    --bar:rgba(238,241,245,.78);--sh-1:0 1px 2px rgba(15,23,42,.04),0 10px 26px -16px rgba(15,23,42,.22);
    --sh-2:0 18px 44px -22px rgba(15,23,42,.35);--r:16px;
    --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
  }
  @media (prefers-color-scheme:dark){
    :root{
      --bg:#070a0e;--glow-a:rgba(45,208,126,.16);--glow-b:rgba(70,110,255,.13);--grid:rgba(255,255,255,.035);
      --surface:#101822;--surface-2:#0c131b;--line:rgba(255,255,255,.075);--line-2:rgba(255,255,255,.14);
      --txt:#e8eef5;--dim:#8b98a7;--pri:#2fd07e;--pri-ink:#04150d;--ring:rgba(47,208,126,.20);
      --ok:#3ddc97;--ok-bg:rgba(61,220,151,.13);--warn:#e6ae4a;--warn-bg:rgba(230,174,74,.13);
      --bad:#ff7d6e;--bad-bg:rgba(255,125,110,.13);--idle:#8b98a7;--idle-bg:rgba(255,255,255,.06);
      --bar:rgba(7,10,14,.72);--sh-1:0 1px 0 rgba(255,255,255,.03),0 14px 34px -22px rgba(0,0,0,.95);
      --sh-2:0 26px 60px -30px rgba(0,0,0,1);
    }
  }
  *{box-sizing:border-box}
  [hidden]{display:none!important}
  body{margin:0;background:var(--bg);color:var(--txt);-webkit-font-smoothing:antialiased;
       font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
  body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;
    background:radial-gradient(58% 46% at 8% -6%,var(--glow-a),transparent 62%),
               radial-gradient(46% 42% at 96% 2%,var(--glow-b),transparent 62%)}
  body::after{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;background-image:
      linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);
    background-size:46px 46px;
    -webkit-mask-image:radial-gradient(72% 58% at 50% 0%,#000,transparent 78%);
            mask-image:radial-gradient(72% 58% at 50% 0%,#000,transparent 78%)}
  .wrap{position:relative;z-index:1;max-width:1920px;margin:0 auto;
        padding:clamp(16px,2.6vw,36px) clamp(16px,3vw,44px) 68px}

  .brand{display:flex;align-items:center;gap:13px}
  .mark{width:44px;height:44px;flex:0 0 auto;border-radius:14px;display:grid;place-items:center;
        background:linear-gradient(155deg,var(--pri),#0a6a4a);
        box-shadow:var(--sh-2),inset 0 1px 0 rgba(255,255,255,.3)}
  .mark svg{width:21px;height:21px;fill:none;stroke:#fff;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}
  .eyebrow{font-family:var(--mono);font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:var(--dim)}
  .eyebrow .ver{display:inline-block;margin-left:6px;padding:1px 5px;border-radius:4px;
    background:var(--idle-bg);color:var(--dim);letter-spacing:0;font-size:9.5px;text-transform:none}
  h1{font-size:clamp(19px,2.6vw,23px);margin:1px 0 0;font-weight:700;letter-spacing:-.02em;line-height:1.25}

  #loginView{min-height:min(74dvh,640px);display:grid;place-content:center;gap:26px}
  .login-card{width:min(470px,92vw);padding:26px;background:var(--surface);border:1px solid var(--line);
              border-radius:var(--r);box-shadow:var(--sh-1)}
  .lbl{display:block;font-family:var(--mono);font-size:10.5px;letter-spacing:.14em;
       text-transform:uppercase;color:var(--dim);margin-bottom:9px}
  .field{display:flex;gap:10px}
  .field input{flex:1;min-width:0}

  input{font:inherit;padding:12px 14px;border:1px solid var(--line-2);border-radius:12px;
        background:var(--surface);color:var(--txt);outline:none;transition:border-color .18s,box-shadow .18s;width:100%}
  input::placeholder{color:var(--dim)}
  input:focus{border-color:var(--pri);box-shadow:0 0 0 4px var(--ring)}
  button{font:inherit;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:8px;
         padding:11px 18px;border-radius:12px;border:1px solid var(--line-2);background:var(--surface);color:var(--txt);
         cursor:pointer;transition:transform .12s ease,box-shadow .18s ease,border-color .18s ease,filter .18s ease}
  button:hover{border-color:var(--txt);transform:translateY(-1px);box-shadow:var(--sh-1)}
  button:active{transform:none}
  button:focus-visible{outline:2px solid var(--pri);outline-offset:2px}
  button.pri{background:var(--pri);border-color:transparent;color:var(--pri-ink);
             box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 12px 26px -14px var(--pri)}
  button.pri:hover{border-color:transparent;filter:brightness(1.06)}
  button:disabled{opacity:.55;cursor:not-allowed;transform:none;box-shadow:none}
  .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}

  .topbar{position:sticky;top:0;z-index:4;display:flex;align-items:center;justify-content:space-between;
          gap:14px;flex-wrap:wrap;padding:12px 0 14px;margin-bottom:14px;background:var(--bar);
          backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
  .chip{display:inline-flex;align-items:center;gap:8px;padding:7px 13px;border-radius:999px;border:1px solid var(--line);
        background:var(--surface);font-size:12.5px;color:var(--dim);white-space:nowrap;box-shadow:var(--sh-1)}
  .chip b{color:var(--txt);font-family:var(--mono);font-variant-numeric:tabular-nums;font-size:12px}
  .chip .dot{width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-bg)}

  /* GitHub 仓库入口 */
  .gh{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 15px;border-radius:12px;
      border:1px solid var(--line-2);background:var(--surface);color:var(--txt);font-size:13px;font-weight:600;
      text-decoration:none;white-space:nowrap;
      transition:transform .12s ease,box-shadow .18s ease,border-color .18s ease,color .18s ease}
  .gh svg{width:16px;height:16px;flex:0 0 auto;fill:currentColor}
  .gh img{width:18px;height:18px;flex:0 0 auto;border-radius:50%;display:block;object-fit:cover}
  .gh:hover{border-color:var(--txt);transform:translateY(-1px);box-shadow:var(--sh-1)}
  .gh:active{transform:none}
  .gh:focus-visible{outline:2px solid var(--pri);outline-offset:2px}

  .tabs{display:flex;gap:4px;margin-bottom:18px;padding:4px;border:1px solid var(--line);border-radius:14px;
        background:var(--surface-2);width:fit-content;max-width:100%;overflow:auto}
  .tab{display:inline-flex;align-items:center;gap:9px;padding:10px 20px;border:0;border-radius:10px;background:transparent;
       color:var(--dim);font-size:14px;font-weight:600;white-space:nowrap;box-shadow:none}
  .tab:hover{color:var(--txt);background:var(--ok-bg);transform:none;box-shadow:none}
  .tab.on{background:var(--pri);color:var(--pri-ink);font-weight:700;box-shadow:0 6px 16px var(--ring)}
  .tab.on:hover{background:var(--pri);color:var(--pri-ink)}
  .tab b{font-family:var(--mono);font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;
         background:var(--idle-bg);color:var(--dim);font-variant-numeric:tabular-nums;transition:background .18s,color .18s}
  .tab.on b{background:rgba(0,0,0,.16);color:var(--pri-ink)}

  .grid{display:grid;gap:18px;grid-template-columns:minmax(0,1fr) clamp(400px,32vw,560px);align-items:start}
  .col{display:grid;gap:18px;min-width:0}
  .card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:20px;box-shadow:var(--sh-1)}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;flex-wrap:wrap}
  .card-head h2{margin:0;font-family:var(--mono);font-size:10.5px;letter-spacing:.16em;
                text-transform:uppercase;color:var(--dim);font-weight:600}
  .card-head .meta{font-family:var(--mono);font-size:11.5px;color:var(--dim);font-variant-numeric:tabular-nums}
  .actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
  .actions .err{flex:1 1 100%;margin-top:2px}

  .list table{width:100%;border-collapse:separate;border-spacing:0;font-size:13.5px}
  .list td.time{white-space:nowrap;font-variant-numeric:tabular-nums;font-size:12.5px;color:var(--dim)}
  .list th{text-align:left;padding:0 10px 9px;border-bottom:1px solid var(--line);color:var(--dim);
           font-family:var(--mono);font-size:10px;letter-spacing:.12em;text-transform:uppercase;
           font-weight:600;white-space:nowrap}
  .list td{padding:11px 10px;border-bottom:1px solid var(--line);vertical-align:middle}
  .list tbody tr{transition:background .16s ease}
  .list tbody tr:hover{background:var(--surface-2)}
  .list tbody tr:last-child td{border-bottom:0}
  .list td:first-child{font-weight:600}
  /* 备注：名字 + 一支常驻的铅笔，点哪个都能就地改名 */
  .list .lab-wrap{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
  /* 备注格里的版本小标不许换行，名字太长就省略，避免同一列有的折行有的不折 */
  .list td.labcell{white-space:nowrap}
  .list .lab{cursor:pointer;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
             border-bottom:1px dashed transparent;transition:border-color .15s}
  .list .lab:hover{border-bottom-color:var(--dim)}
  .list .pen{width:26px;height:26px;padding:0;flex:0 0 auto;display:inline-grid;place-items:center;
             border:1px solid var(--line-2);border-radius:9px;background:var(--surface-2);
             color:var(--dim);cursor:pointer;box-shadow:none;
             transition:color .15s,border-color .15s,background .15s}
  .list .pen svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:2;
                 stroke-linecap:round;stroke-linejoin:round}
  .list .pen:hover,.list .pen:focus-visible{color:var(--pri);border-color:var(--pri);background:var(--surface)}
  .list .lab-edit{font:inherit;font-weight:600;font-size:13.5px;padding:5px 9px;width:auto;min-width:130px;
                  max-width:210px;border:1px solid var(--pri);border-radius:9px;background:var(--surface);
                  color:var(--txt);box-shadow:0 0 0 3px var(--ring);outline:none}
  .list .thint{color:var(--dim);font-size:11.5px;margin:9px 2px 0;opacity:.85}
  .list .num{font-family:var(--mono);font-variant-numeric:tabular-nums;font-size:13px}
  .list .time{font-family:var(--mono);font-size:11.5px;color:var(--dim);white-space:nowrap}
  .list table button{padding:6px 12px;border-radius:10px;font-size:12.5px;box-shadow:none;white-space:nowrap}
  .list td.ops{white-space:nowrap}
  .list td.ops button{padding:5px 9px}
  .list td.ops button + button{margin-left:5px}
  .list table button:hover{color:var(--bad);border-color:var(--bad);background:var(--bad-bg)}

  /* 版本小标 */
  .list .rgn{display:inline-block;margin-left:7px;padding:1px 7px;border-radius:7px;
       font-size:10.5px;font-weight:600;letter-spacing:.02em;vertical-align:2px;
       background:var(--idle-bg);color:var(--dim)}

  .tag{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;
       font-size:12px;font-weight:600;white-space:nowrap}
  .tag::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:0 0 auto}
  .t-ok{background:var(--ok-bg);color:var(--ok)}
  .t-warn{background:var(--warn-bg);color:var(--warn)}
  .t-bad{background:var(--bad-bg);color:var(--bad)}
  .t-idle{background:var(--idle-bg);color:var(--idle)}
  .hint{color:var(--dim);font-size:12.5px;margin-top:9px}
  code{font-family:var(--mono);font-size:11.5px;background:var(--idle-bg);color:var(--txt);padding:2px 6px;border-radius:6px}
  .empty{color:var(--dim);text-align:center;padding:26px 16px;font-size:13px}
  .err{color:var(--bad);font-size:13px;margin-top:10px;white-space:pre-wrap}

  /* 设备通行证 */
  .pass-input{width:100%;box-sizing:border-box;margin-top:4px;padding:9px 11px;border:1px solid var(--line-2);
    border-radius:9px;background:var(--surface-2);color:var(--txt);font-family:var(--mono);font-size:11.5px;
    line-height:1.55;resize:vertical;outline:none;transition:border-color .15s,box-shadow .15s}
  .pass-input:focus{border-color:var(--pri);box-shadow:0 0 0 3px var(--ring)}
  .pass-ok{display:flex;align-items:center;gap:8px;margin-top:4px;padding:9px 11px;border-radius:9px;
    background:var(--ok-bg);color:var(--ok);font-size:12.5px;font-family:var(--mono);word-break:break-all}
  .pass-bad{background:var(--warn-bg);color:var(--warn)}
  .pass-help{margin-top:10px;padding:11px 12px;border-radius:9px;background:var(--surface-2);border:1px solid var(--line)}
  .pass-help pre{margin:6px 0 0;font-family:var(--mono);font-size:11px;line-height:1.6;color:var(--txt);
    white-space:pre-wrap;word-break:break-all}
  .pass-steps{margin:10px 0 0;padding-left:18px;font-size:12.5px;color:var(--dim);line-height:1.7}
  .pass-steps li{margin:2px 0}

  @keyframes rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
  .card,.login-card,.topbar,.tabs{animation:rise .55s cubic-bezier(.22,.9,.28,1) both}
  .col>.card:nth-child(2){animation-delay:.06s}
  .col:nth-child(2)>.card{animation-delay:.12s}
  @media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}

  @media (max-width:1080px){
    .grid{grid-template-columns:minmax(0,1fr)}
    .topbar{position:static}
  }
  @media (max-width:640px){
    #loginView{min-height:auto;padding:36px 0}
    .topbar .gh{padding:11px 12px}
    .topbar .gh .gh-t{display:none}
    .list table,.list tbody,.list tr,.list td{display:block}
    .list thead{display:none}
    .list tbody{display:grid;gap:10px}
    .list tr{padding:12px 14px;border:1px solid var(--line);border-radius:14px;background:var(--surface-2)}
    .list td{display:flex;align-items:center;justify-content:space-between;gap:14px;
             padding:5px 0;border:0;text-align:right}
    .list td::before{content:attr(data-label);flex:0 0 auto;text-align:left;font-family:var(--mono);
             font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
    .list td:first-child{font-size:15px;padding-bottom:9px;margin-bottom:5px;border-bottom:1px solid var(--line)}
    .list td:first-child::before{display:none}
    .list td.st{flex-wrap:wrap;justify-content:flex-end}
    .list td.st>div{flex:1 1 100%;text-align:right;margin-top:4px}
    .list td:last-child{padding-top:9px}
    .tab{padding:8px 13px;font-size:13px}
  }
  /* ---------- 通知设置弹窗 ---------- */
  .nv-mask{position:fixed;inset:0;z-index:60;background:rgba(8,15,24,.42);
    display:flex;align-items:center;justify-content:center;padding:24px;backdrop-filter:blur(3px)}
  .nv-card{width:min(560px,100%);max-height:min(88vh,820px);display:flex;flex-direction:column;
    background:var(--surface);border:1px solid var(--line);border-radius:16px;box-shadow:var(--sh-2);overflow:hidden}
  .nv-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--line)}
  .nv-head h3{margin:0;font-size:15px}
  .nv-x{border:0;background:none;font-size:20px;line-height:1;color:var(--dim);padding:4px 8px;box-shadow:none}
  .nv-x:hover{color:var(--txt);transform:none}
  .nv-body{padding:6px 18px 14px;overflow:auto}
  .nv-sec{padding:12px 0;border-bottom:1px dashed var(--line)}
  .nv-sec:last-child{border-bottom:0}
  .nv-h{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:700;margin-bottom:10px;cursor:pointer}
  .nv-h input{width:15px;height:15px;accent-color:var(--pri);cursor:pointer}
  .nv-row{display:flex;align-items:center;gap:10px;margin-bottom:7px}
  .nv-row>span{width:56px;flex:none;font-size:12.5px;color:var(--dim)}
  .nv-row input,.nv-row select{flex:1;min-width:0;font-size:13px;padding:8px 10px;border-radius:9px;
    border:1px solid var(--line-2);background:var(--surface-2);color:var(--txt);font-family:inherit}
  .nv-row input:focus,.nv-row select:focus{outline:2px solid var(--ring);border-color:var(--pri)}
  .nv-tip{margin:8px 0 0;font-size:11.5px;line-height:1.7;color:var(--dim)}
  .nv-tip code{font-family:var(--mono);font-size:11px;padding:1px 5px;border-radius:5px;background:var(--surface-2)}
  .nv-warn{color:var(--warn)}
  .nv-tip a{color:var(--pri);text-decoration:none}
  .nv-tip a:hover{text-decoration:underline}
  .nv-copy{flex:none;padding:6px 11px;font-size:12px;border-radius:8px;box-shadow:none;white-space:nowrap}
  .nv-cmd{display:flex;align-items:center;gap:8px;margin-top:8px;padding:7px 10px;border-radius:9px;
    background:var(--surface-2);border:1px solid var(--line)}
  .nv-cmd code{flex:1;min-width:0;font-family:var(--mono);font-size:11.5px;color:var(--txt);overflow-x:auto;white-space:nowrap}
  .nv-os{display:inline-flex;gap:2px;margin-top:8px;padding:2px;background:var(--surface-2);
    border:1px solid var(--line);border-radius:8px}
  .nv-os button{padding:4px 12px;border:0;background:none;border-radius:6px;font-size:11.5px;
    color:var(--dim);box-shadow:none}
  .nv-os button:hover{color:var(--pri);transform:none}
  .nv-os button.on{background:var(--surface);color:var(--txt);box-shadow:0 1px 2px rgba(15,23,42,.08)}
  .nv-foot{display:flex;align-items:center;gap:10px;padding:12px 18px;border-top:1px solid var(--line);background:var(--surface-2)}
  .nv-foot button{padding:8px 16px;font-size:13px}
  .nv-msg{flex:1;font-size:12px;color:var(--dim);min-height:16px}
  .nv-top{display:flex;align-items:center;gap:10px;padding:12px 0 2px}
  .nv-top button{padding:6px 12px;font-size:12.5px}
  .nv-bot{border:1px solid var(--line);border-radius:12px;padding:11px 12px 8px;margin:10px 0;background:var(--surface-2)}
  .nv-bot-head{display:flex;align-items:center;gap:7px;margin-bottom:8px;flex-wrap:wrap}
  .nv-bot-head .nv-bname{flex:1;min-width:80px}
  .nv-bot-head input[type=text],.nv-bot-head select,.nv-bot .nv-row input,.nv-bot .nv-row select{
    font-size:12.5px;padding:7px 9px;border-radius:8px;border:1px solid var(--line-2);
    background:var(--surface);color:var(--txt);min-width:0}
  .nv-bot-head .nv-bname{font-weight:600}
  .nv-bot-head select{flex:none}
  .nv-bon{display:flex;align-items:center;gap:4px;font-size:12px;color:var(--dim);cursor:pointer;white-space:nowrap}
  .nv-bon input{accent-color:var(--pri)}
  .nv-bdel{flex:none;padding:5px 9px;font-size:11.5px;border-radius:7px;box-shadow:none;color:var(--bad)}
  .nv-bot .nv-row{margin-bottom:6px}
  .nv-bot .nv-row>span{width:64px}
  .nv-accts{max-height:158px;overflow:auto;margin-top:6px;padding:6px 8px;border:1px solid var(--line);
    border-radius:9px;background:var(--surface)}
  .nv-acc{display:flex;align-items:center;gap:7px;padding:3px 0;font-size:12px;cursor:pointer;line-height:1.5}
  .nv-acc input{width:14px;height:14px;flex:none;accent-color:var(--pri);cursor:pointer}

</style>
</head>
<body>
<div class="wrap">

  <div id="loginView">
    <div class="brand">
      <span class="mark"><svg viewBox="0 0 24 24"><path d="M4.5 12.6l4.6 4.6L19.5 6.8"/></svg></span>
      <div>
        <div class="eyebrow">Daily Check-in</div>
        <h1>签到控制台</h1>
      </div>
    </div>

    <div class="login-card">
      <label class="lbl" for="pwd">登录密码</label>
      <div class="field">
        <input id="pwd" type="password" placeholder="输入登录密码" autocomplete="current-password">
        <button id="loginbtn" class="pri">登录</button>
      </div>
      <div class="hint">密码即后台的 <code>ADMIN_TOKEN</code>。登录状态存在本机浏览器，公共电脑用完请点「退出登录」。</div>
      <div class="err" id="loginErr"></div>
    </div>
  </div>

  <div id="mainView" hidden>
    <header class="topbar">
      <div class="brand">
        <span class="mark"><svg viewBox="0 0 24 24"><path d="M4.5 12.6l4.6 4.6L19.5 6.8"/></svg></span>
        <div>
          <div class="eyebrow">Daily Check-in <span class="ver">${BUILD}</span></div>
          <h1>签到控制台</h1>
        </div>
      </div>
      <div class="row">
        <span class="chip"><i class="dot"></i>今日已签 <b id="statAll">—</b></span>
        <a class="gh" href="https://github.com/vexify-org/workbuddy-trae-checkin" target="_blank" rel="noopener noreferrer" title="GitHub 仓库 · vexify-org/workbuddy-trae-checkin" aria-label="GitHub 仓库">
          <img src="https://github.com/vexify-org.png" alt="">
          <span class="gh-t">GitHub</span>
        </a>
        <button id="runAll" class="pri">全部签到</button>
        <button id="notifyOpen" title="配置签到结果通知">通知</button>
        <button id="logout">退出登录</button>
      </div>
    </header>

    <nav class="tabs">
      <button class="tab on" data-tab="trae">Trae <b id="cntTrae">0</b></button>
      <button class="tab" data-tab="wb">WorkBuddy <b id="cntWb">0</b></button>
      <button class="tab" data-tab="qoder">Qoder <b id="cntQoder">0</b></button>
    </nav>

    <section class="panel" id="panel-trae">
      <div class="grid">
        <div class="col">
          <div class="card actions">
            <button class="pri" data-run="trae">立即签到</button>
            <button data-refresh="trae">刷新</button>
            <div class="err" id="err-trae"></div>
          </div>
          <div class="card">
            <div class="card-head"><h2>Trae 账号</h2><span class="meta" id="lastRun-trae">—</span></div>
            <div class="list" id="list-trae"><div class="empty">加载中…</div></div>
          </div>
        </div>
        <div class="col">
          <div class="card">
            <div class="card-head"><h2>扫码登录 · Trae</h2></div>
            <div class="row">
              <button class="pri" id="traeQrCn">添加账号（国内版）</button>
              <button id="traeQrIntl">添加账号（国际版）</button>
            </div>
            <div class="hint" id="traeQrStatus">国内版用抖音扫码；国际版（trae.ai）用 Google / GitHub / 邮箱登录。登录完成后浏览器会停在一个打不开的本地页面，把地址栏里的整段链接复制过来即可。</div>
            <div id="traeQrFallback" style="margin-top:10px">
              <input id="traeQrUrl" placeholder="粘贴登录后地址栏的整段链接（127.0.0.1:17388/…）">
              <div class="row" style="margin-top:8px">
                <button id="traeQrClaim">绑定账号</button>
              </div>
              <div class="err" id="traeQrErr"></div>
            </div>
            <div class="hint">扫码走官网授权，设备密钥由本服务现场生成并加密保存。全程无需在本机安装或运行任何东西。国际版目前官方没有每日签到，只做登录、续期和余额显示。</div>
          </div>
        </div>
      </div>
    </section>

    <section class="panel" id="panel-wb" hidden>
      <div class="grid">
        <div class="col">
          <div class="card actions">
            <button class="pri" data-run="wb">立即签到</button>
            <button data-refresh="wb">刷新</button>
            <div class="err" id="err-wb"></div>
          </div>
          <div class="card">
            <div class="card-head"><h2>WorkBuddy 账号</h2><span class="meta" id="lastRun-wb">—</span></div>
            <div class="list" id="list-wb"><div class="empty">加载中…</div></div>
          </div>
        </div>
        <div class="col">
          <div class="card">
            <div class="card-head"><h2>扫码登录 · WorkBuddy</h2></div>
            <div class="row">
              <button class="pri" id="wbQrCn">添加账号（国内版）</button>
              <button id="wbQrIntl">添加账号（国际版）</button>
            </div>
            <div class="hint" id="wbQrStatus">国内版用微信扫码；国际版（workbuddy.ai）用 Google / GitHub / X / 邮箱登录。点按钮在新窗口打开官方登录页，确认后账号会自动保存。</div>
            <div class="hint">登录页由官方提供，本服务不接触你的第三方账号信息。</div>
          </div>
        </div>
      </div>
    </section>

    <section class="panel" id="panel-qoder" hidden>
      <div class="grid">
        <div class="col">
          <div class="card actions">
            <button class="pri" data-run="qoder">立即签到</button>
            <button data-refresh="qoder">刷新</button>
            <div class="err" id="err-qoder"></div>
          </div>
          <div class="card">
            <div class="card-head"><h2>Qoder 账号</h2><span class="meta" id="lastRun-qoder">—</span></div>
            <div class="list" id="list-qoder"><div class="empty">加载中…</div></div>
          </div>
        </div>
        <div class="col">
          <div class="card">
            <div class="card-head"><h2>添加账号 · Qoder</h2></div>
            <div class="row">
              <button class="pri" id="qoderAddCn">添加账号（国内版）</button>
            </div>
            <div class="hint" id="qoderQrStatus">点按钮在新窗口打开官方授权页，用要签到的账号确认一次，账号会自动保存。</div>

          </div>

        </div>
      </div>
    </section>
  </div>

</div>
<script>
var $ = function(s){ return document.querySelector(s); };
var PWD_KEY = 'signin-admin-pwd';
var state = { tok:'', tab:'trae', data:{ trae:null, wb:null, qoder:null } };

function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){
  return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];
}); }
function fmt(n){ return n==null||n==='' ? '—' : String(n); }

/* 状态由服务端按当天判定（signedToday / ranToday），前端不自行推测 */
function bjToday(){
  return new Date(Date.now() + 8*3600e3).toISOString().slice(0,10);
}
function bjHour(){
  return new Date(Date.now() + 8*3600e3).getUTCHours();
}

function tagTrae(a, now){
  if(a.disabled) return '<span class="tag t-idle">已禁用</span>';
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.cooldownUntil && a.cooldownUntil > now){
    return '<span class="tag t-warn">限流 ' + Math.ceil((a.cooldownUntil-now)/60000) + ' 分钟</span>';
  }
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='pending' && a.ranToday) return '<span class="tag t-warn">待确认</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  if(a.lastState==='unavailable' && a.ranToday) return '<span class="tag t-idle">无签到</span>';
  if(!a.hasKeys) return '<span class="tag t-warn">缺设备密钥</span>';
  return '<span class="tag t-idle">今日未签</span>';
}
function msgTrae(a){
  if(a.disabled) return '';
  if(a.signedToday) return a.lastState==='checked' ? (a.lastMsg||'') : '';
  if(a.lastState==='token_dead') return a.lastMsg || '';
  if(a.lastState==='pending' && a.ranToday) return a.lastMsg || '';
  if(a.lastState==='error' && a.ranToday) return a.lastMsg || '';
  if(a.lastState==='unavailable' && a.ranToday) return a.lastMsg || '';
  return '';
}

function tagWb(a){
  if(a.disabled) return '<span class="tag t-idle">已禁用</span>';
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  return '<span class="tag t-idle">今日未签</span>';
}
function msgWb(a){
  if(a.disabled) return '';
  if(a.signedToday) return a.lastState==='checked' ? (a.lastMsg||'') : '';
  if(a.lastState==='token_dead') return a.lastMsg || '';
  if(a.lastState==='error' && a.ranToday) return a.lastMsg || '';
  return '';
}

function tagQoder(a, now){
  if(a.disabled) return '<span class="tag t-idle">已禁用</span>';
  if(a.signedToday) return '<span class="tag t-ok">已签</span>';
  if(a.cooldownUntil && a.cooldownUntil > now){
    return '<span class="tag t-warn">限流 ' + Math.ceil((a.cooldownUntil-now)/60000) + ' 分钟</span>';
  }
  if(a.lastState==='token_dead') return '<span class="tag t-bad">令牌失效</span>';
  if(a.lastState==='pending' && a.ranToday) return '<span class="tag t-warn">待确认</span>';
  if(a.lastState==='error' && a.ranToday) return '<span class="tag t-bad">签到失败</span>';
  if(a.lastState==='wait' && a.ranToday){
    return '<span class="tag t-idle">无可领</span>';
  }
  return '<span class="tag t-idle">今日未签</span>';
}
function msgQoder(a){
  if(a.disabled) return '';
  if(a.signedToday) return a.lastMsg || '';
  if(a.lastState==='token_dead' || a.lastState==='error' || a.lastState==='pending' || a.lastState==='wait'){
    return a.lastMsg || '';
  }
  return '';
}

function api(path, opts){
  opts = opts || {};
  return fetch(path, {
    method: opts.method || 'GET',
    body: opts.body,
    headers: { 'Content-Type':'application/json', 'X-Admin-Token': state.tok }
  }).then(function(res){
    return res.json().catch(function(){ return { error:'响应无法解析' }; }).then(function(data){
      if(res.status === 401){
        var msg = data.error || '登录已失效，请重新登录';
        logout(msg);
        throw new Error(msg);
      }
      if(!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    });
  });
}

function setLoginErr(m){ $('#loginErr').textContent = m ? String(m) : ''; }
function showErr(p, e){ $('#err-' + p).textContent = e ? String(e.message || e) : ''; }

/* ---------------- 登录 / 登出 ---------------- */

function login(password){
  var v = String(password==null?'':password).trim();
  if(!v){ setLoginErr('请输入登录密码'); return; }
  var btn = $('#loginbtn');
  btn.disabled = true; btn.textContent = '登录中…';
  return fetch('/api/ping', { headers: { 'X-Admin-Token': v } })
    .then(function(res){
      return res.json().catch(function(){ return { error:'响应无法解析' }; }).then(function(d){
        if(!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
        state.tok = v;
        localStorage.setItem(PWD_KEY, v);
        setLoginErr('');
        $('#loginView').hidden = true;
        $('#mainView').hidden = false;
        loadAll();
      });
    })
    .catch(function(e){ setLoginErr(e.message || e); })
    .then(function(){ btn.disabled = false; btn.textContent = '登录'; });
}

function logout(msg){
  stopWbQr(); stopQoderQr();
  state.tok = '';
  state.data = { trae:null, wb:null, qoder:null };
  localStorage.removeItem(PWD_KEY);
  $('#pwd').value = '';
  $('#list-trae').innerHTML = '<div class="empty">加载中…</div>';
  $('#list-wb').innerHTML = '<div class="empty">加载中…</div>';
  $('#list-qoder').innerHTML = '<div class="empty">加载中…</div>';
  $('#statAll').textContent = '—';
  showErr('trae',''); showErr('wb',''); showErr('qoder','');
  setLoginErr(msg || '');
  $('#mainView').hidden = true;
  $('#loginView').hidden = false;
}

/* ---------------- 列表渲染 ---------------- */

function lastRunOf(list){
  var times = list.map(function(a){ return a.lastRun; }).filter(Boolean).sort();
  return times.length ? times[times.length-1].replace('T',' ').slice(0,16) : (list.length ? '暂无记录' : '暂无账号');
}

function renderTrae(d){
  var box = $('#list-trae'), now = Date.now();
  state.data.trae = d;
  $('#lastRun-trae').textContent = lastRunOf(d.accounts);
  $('#cntTrae').textContent = d.accounts.filter(function(a){ return !a.disabled && a.signedToday; }).length + '/' + d.accounts.filter(function(a){ return !a.disabled; }).length;
  if(!d.accounts.length){ box.innerHTML = '<div class="empty">还没有账号，右侧扫码添加</div>'; return; }
  box.innerHTML = '<table><thead><tr><th>备注</th><th>状态</th><th>本次</th><th>余额</th><th>上次运行</th><th></th></tr></thead><tbody>'
    + d.accounts.map(function(a){
        var m = msgTrae(a);
        var gain = (a.lastState==='checked' && a.lastCredit!=null) ? '+' + a.lastCredit : '—';
        var rgn = a.region==='intl' ? '<span class="rgn" title="国际版 trae.ai">国际版</span>' : '';
        return '<tr>'
          + '<td class="labcell" data-label="备注">' + labCellHtml('trae', a.id, a.label, rgn) + '</td>'
          + '<td class="st" data-label="状态">' + tagTrae(a, now)
            + (m ? '<div class="hint" style="margin:2px 0 0">' + esc(m) + '</div>' : '') + '</td>'
          + '<td class="num" data-label="本次">' + gain + '</td>'
          + '<td class="num" data-label="余额">' + fmt(a.credits) + '</td>'
          + '<td class="time" data-label="上次运行">' + (a.lastRun ? esc(a.lastRun.replace('T',' ').slice(5,16)) : '—') + '</td>'
          + '<td data-label="操作"><button data-toggle="trae|' + esc(a.id) + '|' + (a.disabled ? '1' : '0') + '">' + (a.disabled ? '启用' : '禁用') + '</button>'
            + '<button data-del="trae|' + esc(a.id) + '">删除</button></td>'
          + '</tr>';
      }).join('') + '</tbody></table>'
    + '<div class="thint">点账号名或右边的铅笔，可以改备注</div>';
  bindDel();
}

function renderWb(d){
  var box = $('#list-wb');
  var today = bjToday();
  // WorkBuddy 的列表接口只返回 lastOkDate / lastRun，这里按当天现算今日状态
  d.accounts.forEach(function(a){
    a.signedToday = a.lastOkDate === today;
    a.ranToday = !!a.lastRun && a.lastRun.slice(0,10) === today;
  });
  state.data.wb = d;
  $('#lastRun-wb').textContent = lastRunOf(d.accounts);
  $('#cntWb').textContent = d.accounts.filter(function(a){ return !a.disabled && a.signedToday; }).length + '/' + d.accounts.filter(function(a){ return !a.disabled; }).length;
  if(!d.accounts.length){ box.innerHTML = '<div class="empty">还没有账号，右侧扫码添加</div>'; return; }
  box.innerHTML = '<table><thead><tr><th>备注</th><th>状态</th><th>连签</th><th>余额</th><th>上次运行</th><th></th></tr></thead><tbody>'
    + d.accounts.map(function(a){
        var m = msgWb(a);
        var rgn = a.region==='intl' ? '<span class="rgn" title="国际版 workbuddy.ai">国际版</span>' : '';
        return '<tr>'
          + '<td class="labcell" data-label="备注">' + labCellHtml('wb', a.id, a.label, rgn) + '</td>'
          + '<td class="st" data-label="状态">' + tagWb(a)
            + (m ? '<div class="hint" style="margin:2px 0 0">' + esc(m) + '</div>' : '') + '</td>'
          + '<td class="num" data-label="连签">' + (a.streak==null ? '—' : a.streak + ' 天') + '</td>'
          + '<td class="num" data-label="余额"' + (a.balanceErr ? ' title="' + esc(a.balanceErr) + '"' : '') + '>' + fmt(a.balance != null ? a.balance : a.total)
            + (a.balance == null && a.balanceErr ? '<div class="hint" style="margin:2px 0 0">余额未取到</div>' : '') + '</td>'
          + '<td class="time" data-label="上次运行">' + (a.lastRun ? esc(a.lastRun.replace('T',' ').slice(5,16)) : '—') + '</td>'
          + '<td data-label="操作"><button data-toggle="wb|' + esc(a.id) + '|' + (a.disabled ? '1' : '0') + '">' + (a.disabled ? '启用' : '禁用') + '</button>'
            + '<button data-del="wb|' + esc(a.id) + '">删除</button></td>'
          + '</tr>';
      }).join('') + '</tbody></table>'
    + '<div class="thint">点账号名或右边的铅笔，可以改备注</div>';
  bindDel();
}

function renderQoder(d){
  var box = $('#list-qoder'), now = Date.now();
  state.data.qoder = d;
  $('#lastRun-qoder').textContent = lastRunOf(d.accounts);
  $('#cntQoder').textContent = d.accounts.filter(function(a){ return !a.disabled && a.signedToday; }).length + '/' + d.accounts.filter(function(a){ return !a.disabled; }).length;
  if(!d.accounts.length){ box.innerHTML = '<div class="empty">还没有账号，点右侧「添加账号（国内版）」</div>'; return; }
  var warn = '';
  box.innerHTML = warn
    + '<table><thead><tr><th>备注</th><th>状态</th><th>本次</th><th>累计</th><th>上次运行</th><th></th></tr></thead><tbody>'
    + d.accounts.map(function(a){
        var m = msgQoder(a);
        var gain = (a.lastState==='checked' && a.lastCredit!=null) ? '+' + a.lastCredit : '—';
        var rgn = '<span class="rgn" title="国内版 qoder.com.cn">国内版</span>';
        return '<tr>'
          + '<td class="labcell" data-label="备注">' + labCellHtml('qoder', a.id, a.label, rgn) + '</td>'
          + '<td class="st" data-label="状态">' + tagQoder(a, now)
            + (m ? '<div class="hint" style="margin:2px 0 0">' + esc(m) + '</div>' : '') + '</td>'
          + '<td class="num" data-label="本次">' + gain + '</td>'
          + '<td class="num" data-label="累计">' + fmt(a.totalCredit) + '</td>'
          + '<td class="time" data-label="上次运行">' + (a.lastRun ? esc(a.lastRun.replace('T',' ').slice(5,16)) : '—') + '</td>'
          + '<td data-label="操作" class="ops">'
            + '<button data-toggle="qoder|' + esc(a.id) + '|' + (a.disabled ? '1' : '0') + '">' + (a.disabled ? '启用' : '禁用') + '</button>'
            + '<button data-del="qoder|' + esc(a.id) + '">删除</button></td>'
          + '</tr>';
      }).join('') + '</tbody></table>'
    + '<div class="thint">点账号名或右边的铅笔，可以改备注</div>';
  bindDel();
}



/* 备注单元格：名字 + 常驻铅笔，点哪个都能就地改名；extra 用来插版本小标 */
function labCellHtml(p, id, label, extra){
  var k = 'data-rename="' + p + '|' + esc(id) + '" data-name="' + esc(label) + '"';
  return '<span class="lab-wrap">'
    + '<span class="lab" ' + k + ' title="点击修改备注">' + esc(label) + '</span>'
    + (extra || '')
    + '<button class="pen" type="button" ' + k + ' title="修改备注" aria-label="修改备注">'
    + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h3.6L19 8.6a2.2 2.2 0 0 0-3.1-3.1L4.5 16.9V20z"/></svg>'
    + '</button></span>';
}

/* 就地改名：把单元格换成输入框，回车/失焦保存，Esc 放弃 */
function startRename(el){
  var td = el.closest('td');
  if(!td || td.querySelector('.lab-edit')) return;
  var parts = el.dataset.rename.split('|');
  var p = parts[0], id = parts[1], old = el.dataset.name || '';
  var chip = td.querySelector('.rgn');            // 取消编辑时要把版本小标还原回去
  var extra = chip ? chip.outerHTML : '';
  td.innerHTML = '<input class="lab-edit" maxlength="40" aria-label="备注" ' +
                 'title="回车保存，Esc 取消" value="' + esc(old) + '">';
  var input = td.querySelector('.lab-edit');
  input.focus();
  input.select();

  var done = false;
  function restore(){ td.innerHTML = labCellHtml(p, id, old, extra); bindDel(); }
  function finish(save){
    if(done) return;
    done = true;
    var v = input.value.trim();
    if(!save || !v || v === old){ restore(); return; }
    input.disabled = true;
    var url = API_URL.rename[p];
    api(url, { method:'POST', body: JSON.stringify({ id:id, label:v }) })
      .then(function(){ return load(p); })
      .catch(function(e){ showErr(p, e); restore(); });
  }
  input.addEventListener('keydown', function(ev){
    if(ev.key === 'Enter'){ ev.preventDefault(); finish(true); }
    else if(ev.key === 'Escape'){ ev.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', function(){ finish(true); });
}

function bindDel(){
  document.querySelectorAll('[data-del]').forEach(function(b){
    b.onclick = function(){
      var parts = b.dataset.del.split('|');
      var p = parts[0], id = parts[1];
      if(!confirm('删除这个账号？')) return;
      var url = API_URL.remove[p];
      api(url, { method:'POST', body: JSON.stringify({ id:id }) })
        .then(function(){ return load(p); })
        .catch(function(e){ showErr(p, e); });
    };
  });

  document.querySelectorAll('[data-rename]').forEach(function(el){
    el.onclick = function(ev){ ev.stopPropagation(); startRename(el); };
  });

  document.querySelectorAll('[data-toggle]').forEach(function(b){
    b.onclick = function(){
      var parts = b.dataset.toggle.split('|');
      var p = parts[0], id = parts[1], cur = parts[2] === '1';
      b.disabled = true;
      api(API_URL.disable[p], { method:'POST', body: JSON.stringify({ id:id, disabled: !cur }) })
        .then(function(){ return load(p); })
        .catch(function(e){ showErr(p, e); b.disabled = false; });
    };
  });
}

function renderStat(){
  var loaded = ['trae','wb','qoder'].filter(function(k){ return state.data[k]; });
  if(!loaded.length){ $('#statAll').textContent = '—'; return; }
  var all = [];
  loaded.forEach(function(k){ all = all.concat(state.data[k].accounts || []); });
  var active = all.filter(function(a){ return !a.disabled; });
  var signed = active.filter(function(a){ return a.signedToday; }).length;
  $('#statAll').textContent = signed + ' / ' + active.length;
}

/* ---------------- 加载与签到 ---------------- */

var API_URL = {
  list:  { trae:'/trae/api/list', wb:'/wb/api/list', qoder:'/qoder/api/list' },
  run:   { trae:'/trae/api/run?force=1', wb:'/wb/api/run?force=1', qoder:'/qoder/api/run?force=1' },
  rename:{ trae:'/trae/api/rename', wb:'/wb/api/rename', qoder:'/qoder/api/rename' },
  disable:{ trae:'/trae/api/accounts/disable', wb:'/wb/api/disable', qoder:'/qoder/api/disable' },
  remove:{ trae:'/trae/api/accounts/remove', wb:'/wb/api/remove', qoder:'/qoder/api/remove' },
  name:  { trae:'Trae', wb:'WorkBuddy', qoder:'Qoder' }
};

function load(p){
  return api(API_URL.list[p])
    .then(function(d){
      if(p === 'trae') renderTrae(d);
      else if(p === 'wb') renderWb(d);
      else renderQoder(d);
      renderStat();
    })
    .catch(function(e){ showErr(p, e); renderStat(); });
}

function loadAll(){
  return Promise.all([load('trae'), load('wb'), load('qoder')]);
}

function runOne(p){
  var btns = document.querySelectorAll('[data-run="' + p + '"]');
  btns.forEach(function(b){ b.disabled = true; b.textContent = '签到中…'; });
  showErr(p, '');
  return api(API_URL.run[p], { method:'POST', body:'{}' })
    .then(function(d){
      var bad = (d.results || []).filter(function(r){ return r.state==='error' || r.state==='token_dead'; });
      if(bad.length) showErr(p, bad.map(function(r){ return r.label + ': ' + r.msg; }).join('\\n'));
      return load(p);
    })
    .catch(function(e){ showErr(p, e); })
    .then(function(){
      btns.forEach(function(b){ b.disabled = false; b.textContent = '立即签到'; });
    });
}

function runAll(){
  var btn = $('#runAll');
  btn.disabled = true; btn.textContent = '签到中…';
  showErr('trae',''); showErr('wb','');
  api('/api/run-all?force=1', { method:'POST', body:'{}' })
    .then(function(d){
      var lines = [];
      ['trae','wb','qoder'].forEach(function(k){
        var r = d[k] || {};
        if(r.error){ lines.push(API_URL.name[k] + ': ' + r.error); return; }
        (r.results || []).forEach(function(x){
          if(x.state==='error' || x.state==='token_dead') lines.push(x.label + ': ' + x.msg);
        });
      });
      if(lines.length){
        showErr('trae', lines.join('\\n'));
      }
      return loadAll();
    })
    .catch(function(e){ showErr('trae', e); })
    .then(function(){ btn.disabled = false; btn.textContent = '全部签到'; });
}

/* ---------------- 标签页 ---------------- */

document.querySelectorAll('.tab').forEach(function(t){
  t.onclick = function(){
    var p = t.dataset.tab;
    state.tab = p;
    document.querySelectorAll('.tab').forEach(function(x){ x.classList.toggle('on', x === t); });
    ['trae','wb','qoder'].forEach(function(k){ $('#panel-' + k).hidden = p !== k; });
  };
});

/* ---------------- Trae 扫码登录 ---------------- */

function startTraeQr(region){
  var btn = $(region === 'intl' ? '#traeQrIntl' : '#traeQrCn');
  var old = btn.textContent;
  btn.disabled = true; btn.textContent = '准备中…';
  $('#traeQrErr').textContent = '';
  return api('/trae/api/login/start', { method:'POST', body: JSON.stringify({ region: region }) })
    .then(function(d){
      var w = window.open(d.authUrl, 'trae-login', 'width=520,height=820');
      if(!w){
        $('#traeQrStatus').innerHTML = '新窗口被拦截了：<a href="' + esc(d.authUrl) + '" target="_blank" rel="noopener">点这里打开登录页</a>';
      }else{
        $('#traeQrStatus').textContent = region === 'intl'
          ? '已打开 Trae 国际版登录页：用 Google / GitHub / 邮箱登录，页面跳到一个打不开的 127.0.0.1 地址后，复制地址栏的整段链接粘到下面。'
          : '已打开登录页：扫码登录，页面跳到一个打不开的 127.0.0.1 地址后，复制地址栏的整段链接粘到下面。';
        /* 登录完成后弹窗就会被关掉，这时把光标送到输入框 */
        var watch = setInterval(function(){
          if(!w || w.closed){ clearInterval(watch); $('#traeQrUrl').focus(); }
        }, 1200);
      }
    })
    .catch(function(e){ $('#traeQrStatus').textContent = String(e.message || e); })
    .then(function(){ btn.disabled = false; btn.textContent = old; });
}

/** 把粘贴进来的授权链接交给后端换取令牌并绑定账号 */
function claimTrae(){
  var btn = $('#traeQrClaim');
  var url = $('#traeQrUrl').value.trim();
  if(!url || btn.disabled) return;
  $('#traeQrErr').textContent = '';
  btn.disabled = true; btn.textContent = '绑定中…';
  api('/trae/api/login/claim', { method:'POST', body: JSON.stringify({ url: url }) })
    .then(function(d){
      $('#traeQrStatus').textContent = '登录成功，已保存为「' + d.label + '」';
      $('#traeQrUrl').value = '';
      return load('trae');
    })
    .catch(function(e){ $('#traeQrErr').textContent = String(e.message || e); })
    .then(function(){ btn.disabled = false; btn.textContent = '绑定账号'; });
}

$('#traeQrCn').onclick = function(){ startTraeQr('cn'); };
$('#traeQrIntl').onclick = function(){ startTraeQr('intl'); };

$('#traeQrClaim').onclick = claimTrae;

/* 粘上就直接绑定，省掉再点一次按钮 */
$('#traeQrUrl').addEventListener('paste', function(){
  setTimeout(function(){ if($('#traeQrUrl').value.trim()) claimTrae(); }, 0);
});

/* 回调页若与本控制台同源，子窗口会直接通知这里 */
window.addEventListener('message', function(e){
  if(e.origin !== location.origin) return;
  var d = e.data || {};
  if(d.type !== 'trae-login') return;
  if(d.ok){
    $('#traeQrStatus').textContent = '登录成功，已保存为「' + (d.label || '') + '」';
    load('trae');
  }else{
    $('#traeQrStatus').textContent = '登录未完成，请重试';
  }
});

/* ---------------- WorkBuddy 扫码登录 ---------------- */

var wbState = '', wbTimer = null;
function stopWbQr(){ if(wbTimer){ clearInterval(wbTimer); wbTimer = null; } }

function bindWbAdd(sel, region, regionName){
  var btn = $(sel);
  var old = btn.textContent;
  btn.onclick = function(){
    stopWbQr();
    btn.disabled = true; btn.textContent = '获取中…';
    showErr('wb', '');

    /* 先同步开一个空窗口：官方登录页禁止被内嵌，只能整页打开；
       又因为后面要等接口返回，异步里再开窗会被弹窗拦截 */
    var win = window.open('about:blank', 'wb-login', 'width=640,height=880');

    api('/wb/api/login/start', { method:'POST', body: JSON.stringify({ region: region }) })
      .then(function(d){
        wbState = d.state;
        var opened = false;
        if(win && !win.closed){
          try { win.location.href = d.authUrl; opened = true; } catch(e) { opened = false; }
        }
        if(opened){
          $('#wbQrStatus').textContent = region === 'intl'
            ? '已在新窗口打开 WorkBuddy 国际版登录页，用 Google / GitHub / X / 邮箱登录，本页会自动保存账号。'
            : '已在新窗口打开登录页，用微信扫码并确认，本页会自动保存账号。';
        }else{
          $('#wbQrStatus').innerHTML = '新窗口被拦截了：'
            + '<a href="' + esc(d.authUrl) + '" target="_blank" rel="noopener">点这里打开登录页</a>';
        }
        btn.textContent = old;
        btn.disabled = false;

        var n = 0;
        wbTimer = setInterval(function(){
          if(n++ > 150){
            stopWbQr();
            $('#wbQrStatus').textContent = '登录页已过期，请点「添加账号」重试';
            return;
          }
          api('/wb/api/login/poll?state=' + encodeURIComponent(wbState)).then(function(r){
            if(r.status === 'ok'){
              stopWbQr();
              if(win && !win.closed){ try { win.close(); } catch(e){} }
              $('#wbQrStatus').textContent = '登录成功，已保存为「' + r.label + '」';
              load('wb');
            }
          }).catch(function(e){
            stopWbQr();
            $('#wbQrStatus').textContent = String(e.message || e);
          });
        }, 2500);
      })
      .catch(function(e){
        if(win && !win.closed){ try { win.close(); } catch(err){} }
        showErr('wb', e);
        btn.textContent = old;
        btn.disabled = false;
      });
  };
}
bindWbAdd('#wbQrCn', 'cn', '国内版');
bindWbAdd('#wbQrIntl', 'intl', '国际版');

/* ---------------- Qoder 设备授权登录（国内版） ---------------- */

var qoderNonce = '', qoderTimer = null;
function stopQoderQr(){ if(qoderTimer){ clearInterval(qoderTimer); qoderTimer = null; } }

function bindQoderAdd(sel, region, regionName){
  var btn = $(sel);
  btn.onclick = function(){
    stopQoderQr();
    btn.disabled = true;
    var old = btn.textContent;
    btn.textContent = '获取中…';
    showErr('qoder', '');
    $('#qoderQrStatus').textContent = '正在向' + regionName + '申请设备授权…';

    /* 同步先开空窗口，避免接口返回后再开被拦截 */
    var win = window.open('about:blank', 'qoder-login', 'width=640,height=880');

    api('/qoder/api/login/start', { method:'POST', body: JSON.stringify({ region: region }) })
      .then(function(d){
        qoderNonce = d.nonce;
        var opened = false;
        if(win && !win.closed){
          try { win.location.href = d.authUrl; opened = true; } catch(e) { opened = false; }
        }
        if(opened){
          $('#qoderQrStatus').textContent = '已在新窗口打开' + regionName + '授权页，登录并确认后本页会自动保存账号。';
        }else{
          $('#qoderQrStatus').innerHTML = '新窗口被拦截了：'
            + '<a href="' + esc(d.authUrl) + '" target="_blank" rel="noopener">点这里打开' + regionName + '授权页</a>';
        }
        btn.textContent = old;
        btn.disabled = false;

        var n = 0;
        qoderTimer = setInterval(function(){
          if(n++ > 150){
            stopQoderQr();
            $('#qoderQrStatus').textContent = '授权超时，请重新点「添加账号（' + regionName + '）」';
            return;
          }
          api('/qoder/api/login/poll?nonce=' + encodeURIComponent(qoderNonce)).then(function(r){
            if(r.status === 'ok'){
              stopQoderQr();
              if(win && !win.closed){ try { win.close(); } catch(e){} }
              $('#qoderQrStatus').textContent = regionName + '登录成功，已保存为「' + r.label + '」';
              load('qoder');
            }
          }).catch(function(e){
            stopQoderQr();
            $('#qoderQrStatus').textContent = String(e.message || e);
          });
        }, 2500);
      })
      .catch(function(e){
        if(win && !win.closed){ try { win.close(); } catch(err){} }
        showErr('qoder', e);
        btn.textContent = old;
        btn.disabled = false;
      });
  };
}

bindQoderAdd('#qoderAddCn', 'cn', '国内版');

/* ---------------- 事件绑定 ---------------- */

$('#loginbtn').onclick = function(){ login($('#pwd').value); };
$('#pwd').onkeydown = function(e){ if(e.key === 'Enter') login($('#pwd').value); };
$('#logout').onclick = function(){ if(confirm('退出登录？')) logout(''); };
/* ---------------- 通知设置 ---------------- */
var nvBots = [];
var nvAccounts = [];

function nvNewBot(){
  return {
    id: 'bot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name: '', type: 'telegram', enabled: true, scope: 'all', accountIds: [],
    token: '', chatId: '', appId: '', secret: '', openid: '', sandbox: false,
    server: '', key: '', appKey: '', appSecret: '',
    provider: 'resend', to: '', from: '', apiKey: '', host: '', port: '', user: '', pass: '', tls: 'auto',
    url: '', mcpToken: '', keyword: '',
  };
}

function nvEsc(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c];
  });
}

function nvBotHtml(b, idx){
  var type = ['qq','bark','yuanbao','email','mcp','dingtalk'].indexOf(b.type) >= 0 ? b.type : 'telegram';
  var emProvider = b.provider === 'cf' ? 'cf' : b.provider === 'smtp' ? 'smtp' : 'resend';
  var acctHtml = nvAccounts.length
    ? nvAccounts.map(function(a){
        var on = (b.accountIds || []).indexOf(a.key) >= 0;
        return '<label class="nv-acc"><input type="checkbox" value="' + nvEsc(a.key) + '"' + (on ? ' checked' : '') + '><span>' + nvEsc(a.label) + '</span></label>';
      }).join('')
    : '<div class="nv-tip">还没有账号</div>';
  return '<section class="nv-bot" data-id="' + nvEsc(b.id) + '" data-idx="' + idx + '">'
    + '<div class="nv-bot-head">'
    +   '<input class="nv-bname" type="text" maxlength="40" placeholder="' + (idx + 1) + '号bot" value="' + nvEsc(b.name) + '">'
    +   '<select class="nv-btype"><option value="telegram"' + (type === 'telegram' ? ' selected' : '') + '>Telegram</option><option value="qq"' + (type === 'qq' ? ' selected' : '') + '>QQ 机器人</option><option value="bark"' + (type === 'bark' ? ' selected' : '') + '>Bark (iOS)</option><option value="yuanbao"' + (type === 'yuanbao' ? ' selected' : '') + '>元宝机器人</option><option value="email"' + (type === 'email' ? ' selected' : '') + '>Email</option><option value="mcp"' + (type === 'mcp' ? ' selected' : '') + '>MCP / Webhook</option><option value="dingtalk"' + (type === 'dingtalk' ? ' selected' : '') + '>钉钉机器人</option></select>'
    +   '<label class="nv-bon"><input type="checkbox"' + (b.enabled !== false ? ' checked' : '') + '>启用</label>'
    +   '<button type="button" class="nv-bdel">删除</button>'
    + '</div>'
    + '<div class="nv-tg"' + (type === 'telegram' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>Bot Token</span><input class="nv-tg-token" type="text" placeholder="123456:ABC-DEF..." autocomplete="off" value="' + nvEsc(b.token) + '"></div>'
    +   '<div class="nv-row"><span>Chat ID</span><input class="nv-tg-chat" type="text" placeholder="123456789" autocomplete="off" value="' + nvEsc(b.chatId) + '"></div>'
    + '</div>'
    + '<div class="nv-qq"' + (type === 'qq' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>AppID</span><input class="nv-qq-app" type="text" placeholder="q.qq.com 创建机器人后获得" autocomplete="off" value="' + nvEsc(b.appId) + '"></div>'
    +   '<div class="nv-row"><span>AppSecret</span><input class="nv-qq-sec" type="text" placeholder="同一页面的 AppSecret" autocomplete="off" value="' + nvEsc(b.secret) + '"></div>'
    +   '<div class="nv-row"><span>OpenID</span><input class="nv-qq-open" type="text" placeholder="user_openid，不是 QQ 号" autocomplete="off" value="' + nvEsc(b.openid) + '"></div>'
    + '</div>'
    + '<div class="nv-bark"' + (type === 'bark' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>服务器</span><input class="nv-bark-server" type="text" placeholder="https://api.day.app" autocomplete="off" value="' + nvEsc(b.server) + '"></div>'
    +   '<div class="nv-row"><span>Device Key</span><input class="nv-bark-key" type="text" placeholder="Bark App 首页复制的那串 key" autocomplete="off" value="' + nvEsc(b.key) + '"></div>'
    + '</div>'
    + '<div class="nv-yb"' + (type === 'yuanbao' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>AppID</span><input class="nv-yb-app" type="text" placeholder="元宝 App → 我的 Bot 里的 AppID" autocomplete="off" value="' + nvEsc(b.appKey) + '"></div>'
    +   '<div class="nv-row"><span>AppSecret</span><input class="nv-yb-sec" type="text" placeholder="对应的 AppSecret" autocomplete="off" value="' + nvEsc(b.appSecret) + '"></div>'
    + '</div>'
    + '<div class="nv-em"' + (type === 'email' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>发信方式</span><select class="nv-em-provider"><option value="resend"' + (emProvider === 'resend' ? ' selected' : '') + '>Resend API</option><option value="cf"' + (emProvider === 'cf' ? ' selected' : '') + '>Cloudflare 邮件绑定</option><option value="smtp"' + (emProvider === 'smtp' ? ' selected' : '') + '>SMTP</option></select></div>'
    +   '<div class="nv-row"><span>收件人</span><input class="nv-em-to" type="text" placeholder="you@example.com，多个用逗号分隔" autocomplete="off" value="' + nvEsc(b.to) + '"></div>'
    +   '<div class="nv-row"><span>发件人</span><input class="nv-em-from" type="text" placeholder="checkin@example.com" autocomplete="off" value="' + nvEsc(b.from) + '"></div>'
    +   '<div class="nv-em-resend"' + (emProvider === 'resend' ? '' : ' hidden') + '><div class="nv-row"><span>API Key</span><input class="nv-em-key" type="text" placeholder="re_xxxxxxxx" autocomplete="off" value="' + nvEsc(b.apiKey) + '"></div></div>'
    +   '<div class="nv-em-smtp"' + (emProvider === 'smtp' ? '' : ' hidden') + '>'
    +     '<div class="nv-row"><span>SMTP 主机</span><input class="nv-em-host" type="text" placeholder="smtp.example.com" autocomplete="off" value="' + nvEsc(b.host) + '"></div>'
    +     '<div class="nv-row"><span>端口</span><input class="nv-em-port" type="text" placeholder="465" autocomplete="off" value="' + nvEsc(b.port) + '"></div>'
    +     '<div class="nv-row"><span>账号</span><input class="nv-em-user" type="text" placeholder="登录账号" autocomplete="off" value="' + nvEsc(b.user) + '"></div>'
    +     '<div class="nv-row"><span>密码</span><input class="nv-em-pass" type="text" placeholder="密码或授权码" autocomplete="off" value="' + nvEsc(b.pass) + '"></div>'
    +     '<div class="nv-row"><span>加密</span><select class="nv-em-tls"><option value="auto"' + ((b.tls || 'auto') === 'auto' ? ' selected' : '') + '>自动（465 TLS / 587 STARTTLS）</option><option value="on"' + (b.tls === 'on' ? ' selected' : '') + '>TLS</option><option value="starttls"' + (b.tls === 'starttls' ? ' selected' : '') + '>STARTTLS</option><option value="off"' + (b.tls === 'off' ? ' selected' : '') + '>不加密</option></select></div>'
    +   '</div>'
    +   '<div class="nv-em-cf"' + (emProvider === 'cf' ? '' : ' hidden') + '><p class="nv-tip">需要先在 Cloudflare 配置 Email Routing，并给 Worker 绑定变量名 <code>SEND_EMAIL</code> 的 send_email 绑定；发件人必须是已验证的域名邮箱。</p></div>'
    + '</div>'
    + '<div class="nv-mcp"' + (type === 'mcp' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>地址</span><input class="nv-mcp-url" type="text" placeholder="https://example.com/webhook" autocomplete="off" value="' + nvEsc(b.url) + '"></div>'
    +   '<div class="nv-row"><span>Token</span><input class="nv-mcp-token" type="text" placeholder="可选，Authorization: Bearer ..." autocomplete="off" value="' + nvEsc(b.mcpToken) + '"></div>'
    + '</div>'
    + '<div class="nv-dt"' + (type === 'dingtalk' ? '' : ' hidden') + '>'
    +   '<div class="nv-row"><span>Webhook</span><input class="nv-dt-url" type="text" placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." autocomplete="off" value="' + nvEsc(b.url) + '"></div>'
    +   '<div class="nv-row"><span>加签密钥</span><input class="nv-dt-secret" type="text" placeholder="SEC... 可选，没开加签留空" autocomplete="off" value="' + nvEsc(b.secret) + '"></div>'
    +   '<div class="nv-row"><span>关键词</span><input class="nv-dt-keyword" type="text" placeholder="可选，机器人安全设置里的自定义关键词" autocomplete="off" value="' + nvEsc(b.keyword) + '"></div>'
    + '</div>'
    + '<div class="nv-row"><span>汇报账号</span><select class="nv-bscope"><option value="all"' + (b.scope !== 'pick' ? ' selected' : '') + '>全部账号</option><option value="pick"' + (b.scope === 'pick' ? ' selected' : '') + '>只汇报选中的</option></select></div>'
    + '<div class="nv-accts"' + (b.scope === 'pick' ? '' : ' hidden') + '>' + acctHtml + '</div>'
    + '</section>';
}

function nvRenderBots(){
  var box = document.getElementById('nvBots');
  if(!box) return;
  if(!nvBots.length) nvBots = [nvNewBot()];
  box.innerHTML = nvBots.map(nvBotHtml).join('');
  box.querySelectorAll('.nv-bot').forEach(function(card){
    var typeSel = card.querySelector('.nv-btype');
    var scopeSel = card.querySelector('.nv-bscope');
    var emSel = card.querySelector('.nv-em-provider');
    function syncEm(){
      var p = emSel ? emSel.value : 'resend';
      card.querySelector('.nv-em-resend').hidden = p !== 'resend';
      card.querySelector('.nv-em-smtp').hidden = p !== 'smtp';
      card.querySelector('.nv-em-cf').hidden = p !== 'cf';
    }
    if(emSel) emSel.onchange = syncEm;
    typeSel.onchange = function(){
      var v = typeSel.value;
      card.querySelector('.nv-tg').hidden = v !== 'telegram';
      card.querySelector('.nv-qq').hidden = v !== 'qq';
      card.querySelector('.nv-bark').hidden = v !== 'bark';
      card.querySelector('.nv-yb').hidden = v !== 'yuanbao';
      card.querySelector('.nv-em').hidden = v !== 'email';
      card.querySelector('.nv-mcp').hidden = v !== 'mcp';
      card.querySelector('.nv-dt').hidden = v !== 'dingtalk';
      if(v === 'email') syncEm();
    };
    scopeSel.onchange = function(){
      card.querySelector('.nv-accts').hidden = scopeSel.value !== 'pick';
    };
    card.querySelector('.nv-bdel').onclick = function(){
      nvBots.splice(Number(card.dataset.idx), 1);
      nvRenderBots();
    };
  });
}

function nvCollectBots(){
  var out = [];
  document.querySelectorAll('#nvBots .nv-bot').forEach(function(card){
    var type = card.querySelector('.nv-btype').value;
    var scope = card.querySelector('.nv-bscope').value;
    var ids = [];
    card.querySelectorAll('.nv-accts input:checked').forEach(function(cb){ ids.push(cb.value); });
    var bot = {
      id: card.dataset.id,
      name: card.querySelector('.nv-bname').value.trim(),
      type: type,
      enabled: card.querySelector('.nv-bon input').checked,
      scope: scope,
      accountIds: scope === 'pick' ? ids : [],
    };
    if(type === 'qq'){
      bot.appId = card.querySelector('.nv-qq-app').value.trim();
      bot.secret = card.querySelector('.nv-qq-sec').value.trim();
      bot.openid = card.querySelector('.nv-qq-open').value.trim();
    } else if(type === 'bark'){
      bot.server = card.querySelector('.nv-bark-server').value.trim();
      bot.key = card.querySelector('.nv-bark-key').value.trim();
    } else if(type === 'yuanbao'){
      bot.appKey = card.querySelector('.nv-yb-app').value.trim();
      bot.appSecret = card.querySelector('.nv-yb-sec').value.trim();
    } else if(type === 'email'){
      bot.provider = card.querySelector('.nv-em-provider').value;
      bot.to = card.querySelector('.nv-em-to').value.trim();
      bot.from = card.querySelector('.nv-em-from').value.trim();
      bot.apiKey = card.querySelector('.nv-em-key').value.trim();
      bot.host = card.querySelector('.nv-em-host').value.trim();
      bot.port = card.querySelector('.nv-em-port').value.trim();
      bot.user = card.querySelector('.nv-em-user').value.trim();
      bot.pass = card.querySelector('.nv-em-pass').value.trim();
      bot.tls = card.querySelector('.nv-em-tls').value;
    } else if(type === 'mcp'){
      bot.url = card.querySelector('.nv-mcp-url').value.trim();
      bot.mcpToken = card.querySelector('.nv-mcp-token').value.trim();
    } else if(type === 'dingtalk'){
      bot.url = card.querySelector('.nv-dt-url').value.trim();
      bot.secret = card.querySelector('.nv-dt-secret').value.trim();
      bot.keyword = card.querySelector('.nv-dt-keyword').value.trim();
    } else {
      bot.token = card.querySelector('.nv-tg-token').value.trim();
      bot.chatId = card.querySelector('.nv-tg-chat').value.trim();
    }
    out.push(bot);
  });
  return out;
}

function nvOpen(){
  $('#nvModal').hidden = false;
  $('#nvMsg').textContent = '';
  Promise.all([
    api('/api/notify'),
    api('/trae/api/list').catch(function(){ return { accounts: [] }; }),
    api('/wb/api/list').catch(function(){ return { accounts: [] }; }),
    api('/qoder/api/list').catch(function(){ return { accounts: [] }; }),
  ]).then(function(res){
    var c = res[0] || {};
    nvAccounts = [];
    var n = 0;
    [['trae', 'Trae', res[1]], ['wb', 'WorkBuddy', res[2]], ['qoder', 'Qoder', res[3]]].forEach(function(item){
      var p = item[0], pname = item[1], d = item[2] || {};
      (d.accounts || []).forEach(function(a){
        n++;
        nvAccounts.push({ key: p + ':' + a.id, label: '#' + n + ' ' + pname + ' · ' + (a.label || a.id) });
      });
    });
    nvBots = Array.isArray(c.bots) && c.bots.length ? c.bots : [nvNewBot()];
    nvRenderBots();
    if(window.renderHelperCmds) window.renderHelperCmds();
    if(c.fromEnv){ $('#nvMsg').textContent = '当前读的是环境变量，保存后会改存到 KV。'; }
  }).catch(function(e){
    $('#nvMsg').textContent = String(e.message || e);
  });
}

function nvPayload(){
  return { bots: nvCollectBots() };
}

function nvSave(){
  return api('/api/notify', { method:'POST', body: JSON.stringify(nvPayload()) });
}

$('#runAll').onclick = runAll;

document.querySelectorAll('[data-run]').forEach(function(b){
  b.onclick = function(){ runOne(b.dataset.run); };
});
document.querySelectorAll('[data-refresh]').forEach(function(b){
  b.onclick = function(){ load(b.dataset.refresh); };
});

/* 页面挂着过夜也能自动翻篇：只在日期真的变了才重新拉列表 */
var dayMark = bjToday();
setInterval(function(){
  var d = bjToday();
  if(d !== dayMark){ dayMark = d; if(state.tok) loadAll(); }
}, 60000);

var saved = localStorage.getItem(PWD_KEY);
if(saved) login(saved);
</script>

  <!-- 通知设置 -->
  <div class="nv-mask" id="nvModal" hidden>
    <div class="nv-card">
      <div class="nv-head">
        <h3>签到结果通知</h3>
        <button type="button" class="nv-x" id="nvClose">×</button>
      </div>
      <div class="nv-body">
        <div class="nv-top">
          <button type="button" id="nvAddBot">+ 添加机器人</button>
          <span class="nv-tip" style="margin:0">每个机器人可单独选择汇报哪些账号（如 1 号只报 #1，2 号报 #2 #3 #4）</span>
        </div>
        <div id="nvBots"></div>

        <section class="nv-sec">
          <p class="nv-tip"><b>Telegram</b>：找 <b>@BotFather</b> 发 <code>/newbot</code> 拿 Token；先给 bot 发条消息，再访问 <code>api.telegram.org/bot&lt;token&gt;/getUpdates</code> 取 chat id。</p>
          <p class="nv-tip"><b>Bark（iOS）</b>：App Store 装 Bark，打开 App 首页复制推送地址里的那串 key；自建服务就把「服务器」改成你的地址（默认 <code>https://api.day.app</code>）。</p>
          <p class="nv-tip"><b>元宝机器人</b>：在元宝 App「我的 Bot」里创建/关联 OpenClaw，复制 AppID 和 AppSecret 填进来；消息会直接推到该 Bot 的创建者（所有者）私聊。</p>
          <p class="nv-tip"><b>Email</b>：支持 Resend API（填 API Key）、Cloudflare 邮件绑定（变量名 <code>SEND_EMAIL</code>）和 SMTP（465 TLS / 587 STARTTLS，Cloudflare 禁止 25 端口）。</p>
          <p class="nv-tip"><b>MCP / Webhook</b>：把汇总以 JSON <code>{ event, title, text, at }</code> POST 到指定地址，可选 Bearer Token；另外 Worker 也提供 <code>/mcp</code> MCP Server 端点（需带管理员 Token）。</p>
          <p class="nv-tip"><b>钉钉机器人</b>：钉钉群 → 添加机器人 → 自定义 → 复制 Webhook 地址；开了「加签」就填 SEC 开头的密钥，设了「自定义关键词」就填关键词（会自动加到消息开头）。</p>
          <p class="nv-tip"><b>QQ 机器人怎么拿 OpenID</b>：本机终端跑下面这条，然后给机器人发条私聊消息，它会直接打印 OpenID。</p>
          <div class="nv-os" id="qqHelperOs">
            <button type="button" data-os="win" class="on">Windows</button>
            <button type="button" data-os="mac">macOS / Linux</button>
          </div>
          <div class="nv-cmd">
            <code id="qqHelperCmd">curl.exe -O {origin}/qq/openid-helper.mjs</code>
            <button type="button" class="nv-copy" data-copy="qqHelperCmd">复制</button>
          </div>
          <div class="nv-cmd">
            <code id="qqHelperRun">node openid-helper.mjs AppID AppSecret</code>
            <button type="button" class="nv-copy" data-copy="qqHelperRun">复制</button>
          </div>
          <p class="nv-tip" id="qqHelperNote">两条<b>分开执行</b>（PowerShell 5 不认 &amp;&amp;）。第二条里的 AppID / AppSecret 换成上面填的值；跑起来后 60 秒内给机器人发条私聊，终端会打印 <code>user_openid</code>。</p>

          <p class="nv-tip nv-warn">官方对「主动消息」有频次限制，超了会返回错误码。QQ 用户需要在 QQ 客户端机器人设置里打开「允许主动发送消息」。</p>
        </section>

      </div>
      <div class="nv-foot">
        <span class="nv-msg" id="nvMsg"></span>
        <button type="button" id="nvTest">发测试</button>
        <button type="button" class="pri" id="nvSave">保存</button>
      </div>
    </div>
  </div>
<script>
/* 通知弹窗的绑定放这里：它必须等上面的弹窗 DOM 解析完 */
(function(){
  var helperOs = (function(){
    var p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    return /mac|linux/i.test(p) ? 'mac' : 'win';
  })();

  window.renderHelperCmds = function(){
    var el = document.getElementById('qqHelperCmd');
    var run = document.getElementById('qqHelperRun');
    if(el) el.textContent = (helperOs === 'mac' ? 'curl' : 'curl.exe') + ' -O ' + location.origin + '/qq/openid-helper.mjs';
    if(run) run.textContent = 'node openid-helper.mjs AppID AppSecret';
    var box = document.getElementById('qqHelperOs');
    if(box) box.querySelectorAll('button').forEach(function(b){
      b.classList.toggle('on', b.dataset.os === helperOs);
    });
    var note = document.getElementById('qqHelperNote');
    if(note){
      note.innerHTML = helperOs === 'mac'
        ? '两条<b>依次执行</b>即可（macOS / Linux 上也可以直接用 <code>&amp;&amp;</code> 连起来）。第二条里的 AppID / AppSecret 换成上面填的值，跑起来后 60 秒内给机器人发条私聊。'
        : '两条<b>分开执行</b>（PowerShell 5 不认 <code>&amp;&amp;</code>）。第二条里的 AppID / AppSecret 换成上面填的值，跑起来后 60 秒内给机器人发条私聊。';
    }
  };

  var osBox = document.getElementById('qqHelperOs');
  if(osBox) osBox.querySelectorAll('button').forEach(function(b){
    b.onclick = function(){ helperOs = b.dataset.os; window.renderHelperCmds(); };
  });

  var open = document.getElementById('notifyOpen');
  if(open) open.onclick = nvOpen;

  var addBot = document.getElementById('nvAddBot');
  if(addBot) addBot.onclick = function(){ nvBots.push(nvNewBot()); nvRenderBots(); };

  var close = document.getElementById('nvClose');
  if(close) close.onclick = function(){ document.getElementById('nvModal').hidden = true; };

  var mask = document.getElementById('nvModal');
  if(mask) mask.addEventListener('click', function(ev){ if(ev.target === this) this.hidden = true; });

  document.querySelectorAll('.nv-copy[data-copy]').forEach(function(b){
    b.onclick = function(){
      var el = document.getElementById(b.dataset.copy);
      if(!el) return;
      var txt = el.value || el.textContent || '';
      var done = function(){ b.textContent = '已复制'; setTimeout(function(){ b.textContent = '复制'; }, 1400); };
      if(navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(txt).then(done, function(){ b.textContent = '复制失败'; });
      } else {
        if(el.select) el.select();
        try { document.execCommand('copy'); done(); } catch(e){ b.textContent = '复制失败'; }
      }
    };
  });

  var saveBtn = document.getElementById('nvSave');
  if(saveBtn) saveBtn.onclick = function(){
    saveBtn.disabled = true;
    document.getElementById('nvMsg').textContent = '保存中…';
    nvSave().then(function(d){
      document.getElementById('nvMsg').textContent = d.channels && d.channels.length
        ? '已保存，启用：' + d.channels.join(' / ')
        : '已保存，但还没有填完整启用的渠道';
    }).catch(function(e){
      document.getElementById('nvMsg').textContent = '保存失败：' + String(e.message || e);
    }).then(function(){ saveBtn.disabled = false; });
  };

  var testBtn = document.getElementById('nvTest');
  if(testBtn) testBtn.onclick = function(){
    testBtn.disabled = true;
    document.getElementById('nvMsg').textContent = '发送中…';
    nvSave()
      .then(function(){ return api('/api/notify/test', { method:'POST', body:'{}' }); })
      .then(function(d){
        document.getElementById('nvMsg').textContent = d.errors && d.errors.length
          ? '部分失败：' + d.errors.join('；')
          : '已发送到 ' + (d.channels || []).join(' / ');
      })
      .catch(function(e){
        document.getElementById('nvMsg').textContent = '发送失败：' + String(e.message || e);
      })
      .then(function(){ testBtn.disabled = false; });
  };
})();
</script>

</body>
</html>`;

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      if (path === '/' || path === '/index.html') return htmlResponse(PAGE);

      if (path === '/cron') {
        const c = requireCron(request, env);
        if (!c.ok) return c.res;
        return json(await runAll(env, url.origin, false));
      }

      // MCP Server（Streamable HTTP，JSON-RPC 2.0）
      if (path === '/mcp') return await handleMcp(request, env, url.origin);

      // Trae 的授权链接里回调地址写死为 <origin>/oauth/callback，必须留在根路径
      if (path === '/oauth/callback' && method === 'GET') return await Trae.fetch(request, traeEnv(env), ctx);
      if (path === '/oauth/probe') {
        return new Response('ok', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
      }

      if (path === '/api/ping' && method === 'GET') {
        const a = requireAdmin(request, env);
        return a.ok ? json({ ok: true }) : a.res;
      }

      if (path === '/api/run-all' && method === 'POST') {
        const a = requireAdmin(request, env);
        if (!a.ok) return a.res;
        const force = url.searchParams.get('force') === '1';
        return json(await runAll(env, url.origin, force));
      }

      // 本机脚本：用 WebSocket 抓 user_openid（不需要域名/备案）
      if (path === '/qq/openid-helper.mjs' && method === 'GET') {
        return new Response(QQ_OPENID_HELPER, {
          headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
        });
      }

      // 通知配置：读（脱敏）/ 写
      if (path === '/api/notify' && method === 'GET') {
        const a = requireAdmin(request, env);
        if (!a.ok) return a.res;
        return json(await notifyConfigForUi(env));
      }

      if (path === '/api/notify' && method === 'POST') {
        const a = requireAdmin(request, env);
        if (!a.ok) return a.res;
        const body = await request.json().catch(() => ({}));
        const prev = await loadNotifyConfig(env);
        const prevById = new Map((prev.bots || []).map((b) => [String(b.id || ''), b]));
        const pick = (next, key, fallback) => {
          const v = String(next?.[key] ?? '').trim();
          return v || String(fallback?.[key] ?? '');
        };

        const inBots = Array.isArray(body.bots) ? body.bots : [];
        const bots = inBots.map((b, i) => {
          const rawId = String(b?.id || '').trim();
          const id = rawId || 'bot-' + Date.now().toString(36) + '-' + i;
          const old = prevById.get(id) || {};
          const type = ['qq', 'bark', 'yuanbao', 'email', 'mcp', 'dingtalk'].includes(b?.type) ? b.type : 'telegram';
          const base = {
            id,
            name: String(b?.name ?? '').trim().slice(0, 40) || (i + 1) + '号bot',
            type,
            enabled: b?.enabled !== false,
            scope: b?.scope === 'pick' ? 'pick' : 'all',
            accountIds: Array.isArray(b?.accountIds) ? b.accountIds.map(String).filter(Boolean) : [],
          };
          if (type === 'email') {
            return {
              ...base,
              provider: b?.provider === 'cf' ? 'cf' : b?.provider === 'smtp' ? 'smtp' : 'resend',
              to: String(b?.to ?? '').trim(),
              from: String(b?.from ?? '').trim(),
              apiKey: pick(b, 'apiKey', old),
              host: String(b?.host ?? '').trim(),
              port: String(b?.port ?? '').trim(),
              user: String(b?.user ?? '').trim(),
              pass: pick(b, 'pass', old),
              tls: String(b?.tls ?? '').trim() || 'auto',
            };
          }
          if (type === 'mcp') {
            return {
              ...base,
              url: String(b?.url ?? '').trim(),
              mcpToken: pick(b, 'mcpToken', old),
            };
          }
          if (type === 'dingtalk') {
            return {
              ...base,
              url: String(b?.url ?? '').trim(),
              secret: pick(b, 'secret', old),
              keyword: String(b?.keyword ?? '').trim(),
            };
          }
          if (type === 'yuanbao') {
            return {
              ...base,
              appKey: String(b?.appKey ?? '').trim(),
              appSecret: pick(b, 'appSecret', old),
            };
          }
          if (type === 'bark') {
            return {
              ...base,
              server: String(b?.server ?? '').trim() || 'https://api.day.app',
              key: pick(b, 'key', old),
            };
          }
          if (type === 'qq') {
            return {
              ...base,
              appId: String(b?.appId ?? '').trim(),
              secret: pick(b, 'secret', old),
              openid: String(b?.openid ?? '').trim(),
              sandbox: !!b?.sandbox,
            };
          }
          return {
            ...base,
            token: pick(b, 'token', old),
            chatId: String(b?.chatId ?? '').trim(),
          };
        });

        await saveNotifyConfig(env, { bots });

        const ch = await notifyChannels(env);
        return json({ ok: true, channels: ch.map((b) => b.name) });
      }

      // 按当前环境变量发一条示例通知，用来验证配置对不对（不用等定时任务）
      if (path === '/api/notify/test' && method === 'POST') {
        const a = requireAdmin(request, env);
        if (!a.ok) return a.res;
        const bots = await notifyChannels(env);
        if (!bots.length) {
          return json({ error: '还没有配置通知渠道：先在页面里把 Telegram 或 QQ 机器人填好' }, 400);
        }
        const demo = {
          at: new Date(Date.now() + 8 * 3600e3).toISOString().replace('Z', ' +08:00'),
          trae: { results: [{ id: 'demo', label: '示例账号', state: 'checked', msg: '+50 积分', credits: 500 }] },
          wb: { results: [{ id: 'demo', label: '示例主号', state: 'skipped', msg: '今日已完成', total: 5000, balance: 3532.42 }] },
          qoder: { results: [{ id: 'demo', label: '示例号', state: 'checked', msg: '领取成功 +100 credits', totalCredit: 300 }] },
        };
        const text = formatReport(demo, null);
        const jobs = bots.map(async (bot) => {
          try {
            if (bot.type === 'qq') await sendQQ(bot, text);
            else if (bot.type === 'bark') await sendBark(bot, text);
            else if (bot.type === 'yuanbao') await yuanbaoPush(bot, text);
            else if (bot.type === 'email') await sendEmail(env, bot, text);
            else if (bot.type === 'mcp') await sendMcp(bot, text);
            else if (bot.type === 'dingtalk') await sendDingtalk(bot, text);
            else await sendTelegram(bot, text);
            return null;
          } catch (e) {
            return bot.name + '：' + (e.message || e);
          }
        });
        const errors = (await Promise.all(jobs)).filter(Boolean);
        const r = errors.length ? { errors } : { ok: true };
        return json({ ...r, channels: bots.map((b) => b.name) });
      }

      // 平台命名空间：/trae/api/* → 模块内的 /api/*
      if (path === '/trae' || path === '/wb' || path === '/qoder') return Response.redirect(url.origin + '/', 302);
      if (path.startsWith('/trae/')) {
        return await Trae.fetch(repath(request, path.slice(5) || '/'), traeEnv(env), ctx);
      }
      if (path.startsWith('/wb/')) {
        return await WorkBuddy.fetch(repath(request, path.slice(3) || '/'), wbEnv(env), ctx);
      }
      if (path.startsWith('/qoder/')) {
        return await Qoder.fetch(repath(request, path.slice(6) || '/'), qoderEnv(env), ctx);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  },

  /** Cloudflare Cron Trigger：三个平台依次签到并触发通知，互不影响 */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runAll(env, 'https://checkin.internal', false).catch(() => {
        /* 定时任务失败不抛出，避免 Cloudflare 反复重试 */
      })
    );
  },
};
