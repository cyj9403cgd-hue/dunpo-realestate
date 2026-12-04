// 내집멘토부동산 · 아산 둔포면 부동산 대시보드 로컬 서버
// 실행: node server.mjs          →  http://localhost:8787
//       node server.mjs --build [--baseline 이전배포본.js]
//         → 최근 37개월 자료를 새로 받아 snapshot.js · status.json 을 만들고 종료 (GitHub Actions용)
//           수집이 하나라도 실패하면 이전 정상 자료를 그대로 보존하고, 오류를 기록한 뒤 종료코드 1로 끝납니다.
// 공공데이터포털(국토교통부 실거래가) / 한국부동산원 R-ONE API를 프록시하고 디스크에 캐시합니다.
// API 키는 환경변수(DATA_GO_KEY, REB_KEY) 또는 config.local.json 에서 읽습니다. (저장소에 올리지 않음, 로그에도 출력하지 않음)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;
const BUILD = process.argv.includes('--build');
const LOCAL_CFG = (() => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'config.local.json'), 'utf8')); } catch { return {}; } })();
const DATA_GO_KEY = (process.env.DATA_GO_KEY || LOCAL_CFG.DATA_GO_KEY || '').trim();
const REB_KEY = (process.env.REB_KEY || LOCAL_CFG.REB_KEY || '').trim();
if (!BUILD && (!DATA_GO_KEY || !REB_KEY)) {
  console.error('API 키가 없습니다. config.local.example.json 을 config.local.json 으로 복사하고 키를 넣어 주세요.');
  process.exit(1);
}
// 공공데이터포털 키: Decoding 키는 URL 인코딩해서 보내고, 이미 인코딩된(Encoding) 키는 그대로 사용
const DATA_GO_KEY_Q = /%[0-9A-Fa-f]{2}/.test(DATA_GO_KEY) ? DATA_GO_KEY : encodeURIComponent(DATA_GO_KEY);
const LAWD_CD = '44200';           // 충남 아산시
const UMD_PREFIX = '둔포면';        // 둔포면만 추출
const CACHE_DIR = path.join(DIR, 'cache');
const SNAPSHOT_MONTHS = 37;
// 테스트용으로만 바꿈 (기본값은 실제 API 주소)
const RTMS_BASE = process.env.RTMS_BASE || 'https://apis.data.go.kr/1613000';
const REB_BASE = process.env.REB_BASE || 'https://www.reb.or.kr/r-one/openapi';
fs.mkdirSync(CACHE_DIR, { recursive: true });

const SVC = {
  trade: 'RTMSDataSvcAptTrade',
  rent: 'RTMSDataSvcAptRent',
};
const SOURCES = [
  { name: '국토교통부 아파트 매매 실거래가', via: '공공데이터포털 RTMSDataSvcAptTrade', url: 'https://www.data.go.kr/data/15126469/openapi.do' },
  { name: '국토교통부 아파트 전월세 실거래가', via: '공공데이터포털 RTMSDataSvcAptRent', url: 'https://www.data.go.kr/data/15126474/openapi.do' },
  { name: '한국부동산원 R-ONE 부동산통계', via: '주간 가격지수·미분양·아파트 거래현황·매매수급동향', url: 'https://www.reb.or.kr/r-one/' },
];

// 키 원문이 오류 메시지·로그에 섞이지 않도록 가림
function redact(s) {
  let out = String(s ?? '');
  for (const k of [DATA_GO_KEY, DATA_GO_KEY_Q, REB_KEY, encodeURIComponent(REB_KEY)]) if (k && k.length >= 6) out = out.split(k).join('***');
  return out;
}
const snippet = s => redact(String(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160));

const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const parseItems = xml => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m =>
  Object.fromEntries([...m[1].matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map(a => [a[1], decodeXml(a[2].trim())])));
const num = s => +String(s || '').replace(/,/g, '') || 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 일시적인 네트워크·서버 오류는 3번까지 다시 시도
async function getText(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      const body = await r.text();
      if (r.ok) return body;
      last = new Error(`HTTP ${r.status} ${snippet(body)}`);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = new Error(redact(e.cause?.code || e.message)); }
    await sleep(1500 * (i + 1));
  }
  throw last;
}

// 지난 달 이전 데이터는 거의 변하지 않으므로 길게, 최근 2개월은 6시간만 캐시
function cacheTtl(ym) {
  const now = new Date();
  const cur = now.getFullYear() * 100 + now.getMonth() + 1;
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevYm = prev.getFullYear() * 100 + prev.getMonth() + 1;
  return (+ym >= prevYm || +ym >= cur) ? 6 * 3600e3 : 30 * 24 * 3600e3;
}

function readCache(file, ttl) {
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < ttl) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { }
  return null;
}

// 국토부 실거래 API 원본 조회. 응답 형식·결과코드·전체건수를 모두 확인하고, 하나라도 어긋나면 오류로 처리
async function fetchRtmsRaw(type, ym, pageSize = 1000) {
  const svc = SVC[type];
  const all = [];
  let total = null;
  for (let page = 1; page <= 50; page++) {
    const url = `${RTMS_BASE}/${svc}/get${svc}?serviceKey=${DATA_GO_KEY_Q}&LAWD_CD=${LAWD_CD}&DEAL_YMD=${ym}&numOfRows=${pageSize}&pageNo=${page}`;
    const xml = await getText(url);
    const reason = (xml.match(/<returnReasonCode>([^<]*)/) || [])[1];
    if (reason) throw new Error(`인증·호출 오류 ${reason} ${(xml.match(/<returnAuthMsg>([^<]*)/) || [])[1] || ''}`.trim());
    const code = (xml.match(/<resultCode>([^<]*)/) || [])[1];
    if (code == null) throw new Error('응답 형식 오류: ' + snippet(xml));
    if (code !== '000' && code !== '00') throw new Error(`결과코드 ${code} ${(xml.match(/<resultMsg>([^<]*)/) || [])[1] || ''}`.trim());
    const t = (xml.match(/<totalCount>(\d+)/) || [])[1];
    if (t == null) throw new Error('응답에 totalCount 가 없습니다');
    total = +t;
    const items = parseItems(xml);
    all.push(...items);
    if (all.length >= total || !items.length) break;
  }
  if (all.length !== total) throw new Error(`건수 불일치: 전체 ${total}건 중 ${all.length}건만 수신`);
  const rows = all.filter(i => (i.umdNm || '').startsWith(UMD_PREFIX)).map(i => {
    const base = {
      apt: i.aptNm, ri: (i.umdNm || '').replace(UMD_PREFIX, '').trim(), jibun: i.jibun,
      by: +i.buildYear || null, ar: +i.excluUseAr, fl: +i.floor || null,
      d: `${i.dealYear}-${String(i.dealMonth).padStart(2, '0')}-${String(i.dealDay).padStart(2, '0')}`,
    };
    if (type === 'trade') return { ...base, amt: num(i.dealAmount), cancel: !!(i.cdealType && i.cdealType !== ''), gbn: i.dealingGbn };
    return { ...base, dep: num(i.deposit), mon: num(i.monthlyRent), ctype: i.contractType, term: i.contractTerm };
  });
  return { rows, total };
}

const inflight = new Map();
async function fetchRtms(type, ym, { fresh = false } = {}) {
  const file = path.join(CACHE_DIR, `${type}_${ym}.json`);
  const hit = fresh ? null : readCache(file, cacheTtl(ym));
  if (hit) return hit;
  const key = type + ym + (fresh ? '!' : '');
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const { rows } = await fetchRtmsRaw(type, ym);
    fs.writeFileSync(file, JSON.stringify(rows));
    scheduleSnapshot();
    return rows;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

// 한국부동산원 R-ONE: 통계표ID + 주기 + 분류ID 로 전체 시계열
async function fetchReb(id, cyc, cls, { fresh = false } = {}) {
  const file = path.join(CACHE_DIR, `reb_${id}_${cyc}_${cls}.json`);
  const hit = fresh ? null : readCache(file, 12 * 3600e3);
  if (hit) return hit;
  let rows = [], total = null;
  for (let p = 1; p < 10; p++) {
    const url = `${REB_BASE}/SttsApiTblData.do?KEY=${encodeURIComponent(REB_KEY)}&Type=json&pIndex=${p}&pSize=1000&STATBL_ID=${id}&DTACYCLE_CD=${cyc}&CLS_ID=${cls}`;
    const txt = await getText(url);
    let j;
    try { j = JSON.parse(txt); } catch { throw new Error('응답 형식 오류: ' + snippet(txt)); }
    const body = j.SttsApiTblData;
    if (!body) {
      const res = j.RESULT || {};
      throw new Error(`결과코드 ${res.CODE || '?'} ${redact(res.MESSAGE || JSON.stringify(j).slice(0, 160))}`);
    }
    const res = body[0]?.head?.[1]?.RESULT;
    if (res && res.CODE && res.CODE !== 'INFO-000') throw new Error(`결과코드 ${res.CODE} ${redact(res.MESSAGE || '')}`);
    total = +(body[0]?.head?.[0]?.list_total_count || 0);
    const r = body[1]?.row || [];
    rows.push(...r);
    if (rows.length >= total || !r.length) break;
  }
  if (!rows.length) throw new Error('자료가 0건입니다');
  if (total != null && rows.length !== total) throw new Error(`건수 불일치: 전체 ${total}건 중 ${rows.length}건만 수신`);
  rows = rows.map(r => ({ t: r.WRTTIME_IDTFR_ID, desc: r.WRTTIME_DESC, itm: r.ITM_NM, v: +r.DTA_VAL, name: r.CLS_FULLNM }))
    .sort((a, b) => a.t.localeCompare(b.t));
  fs.writeFileSync(file, JSON.stringify(rows));
  scheduleSnapshot();
  return rows;
}

// ───────── 스냅샷 공통 ─────────
const SNAP_FILE = path.join(DIR, 'snapshot.js');
const STATUS_FILE = path.join(DIR, 'status.json');
function readSnapshotFile(file) {
  try {
    const txt = fs.readFileSync(file, 'utf8').trim();
    const m = txt.match(/^window\.SNAPSHOT\s*=\s*([\s\S]*?);?\s*$/);
    const s = m && JSON.parse(m[1]);
    if (s && s.months && typeof s.months === 'object') return s;
  } catch { }
  return null;
}
const snapTime = s => Date.parse(s?.meta?.builtAt || s?.built || 0) || 0;
const rowId = r => JSON.stringify(r);
const maxDate = rows => rows.reduce((m, r) => (r.d > m ? r.d : m), '');

function computeMeta(snap) {
  const trade = [], rent = [];
  for (const m of Object.values(snap.months)) { trade.push(...(m.trade || [])); rent.push(...(m.rent || [])); }
  const live = trade.filter(r => !r.cancel);
  const ymKeys = Object.keys(snap.months).sort();
  const rebAsOf = {};
  for (const [k, rows] of Object.entries(snap.reb || {})) if (rows?.length) { const l = rows[rows.length - 1]; rebAsOf[k] = { t: l.t, desc: l.desc, name: l.name }; }
  return {
    dataAsOf: { trade: maxDate(live) || null, rent: maxDate(rent) || null, all: maxDate([...live, ...rent]) || null },
    rebAsOf,
    window: { from: ymKeys[0] || null, to: ymKeys[ymKeys.length - 1] || null },
    counts: { trade: live.length, cancel: trade.length - live.length, jeonse: rent.filter(r => !r.mon).length, wolse: rent.filter(r => r.mon > 0).length },
    sources: SOURCES,
  };
}
function writeSnapshot(snap) {
  fs.writeFileSync(SNAP_FILE, 'window.SNAPSHOT = ' + JSON.stringify(snap) + ';\n');
  fs.writeFileSync(STATUS_FILE, JSON.stringify(snap.meta, null, 2) + '\n');
}

// 로컬 서버: 서버 없이 index.html을 직접 열어도 보이도록 캐시를 snapshot.js 로 묶어 둠
let snapTimer;
function buildSnapshot() {
  const snap = { built: new Date().toISOString(), months: {}, reb: {} };
  // 스냅샷에는 최근 SNAPSHOT_MONTHS 개월만 담음
  const d0 = new Date(); d0.setMonth(d0.getMonth() - SNAPSHOT_MONTHS + 1);
  const minYm = `${d0.getFullYear()}${String(d0.getMonth() + 1).padStart(2, '0')}`;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    const rows = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, f), 'utf8'));
    let m;
    if ((m = f.match(/^(trade|rent)_(\d{6})\.json$/)) && m[2] >= minYm) (snap.months[m[2]] = snap.months[m[2]] || { trade: [], rent: [] })[m[1]] = rows;
    else if ((m = f.match(/^reb_(.+)\.json$/))) snap.reb[m[1]] = rows;
  }
  snap.meta = { status: 'local', builtAt: snap.built, lastAttemptAt: snap.built, lastSuccessAt: snap.built, errors: [], warnings: [], newCounts: null, ...computeMeta(snap) };
  writeSnapshot(snap);
}
const scheduleSnapshot = () => { if (BUILD) return; clearTimeout(snapTimer); snapTimer = setTimeout(buildSnapshot, 3000); };

// 화면(index.html loadReb)에서 쓰는 부동산원 통계 목록과 같아야 함
const REB_SERIES = [
  ['T244183132827305', 'WK', '50200'], ['T247713133046872', 'WK', '50200'], ['T244183132827305', 'WK', '50001'],
  ['T237973129847263', 'MM', '50138'], ['A_2024_00549', 'MM', '510157'], ['T248163133074619', 'WK', '50036'],
];
const REB_NAMES = {
  'T244183132827305_WK_50200': '주간 매매가격지수(아산)', 'T247713133046872_WK_50200': '주간 전세가격지수(아산)',
  'T244183132827305_WK_50001': '주간 매매가격지수(전국)', 'T237973129847263_MM_50138': '미분양주택(아산)',
  'A_2024_00549_MM_510157': '아파트 거래현황(아산)', 'T248163133074619_WK_50036': '매매수급동향(충남)',
};
const typeName = { trade: '매매', rent: '전월세' };

// ───────── 배포용 빌드 (GitHub Actions) ─────────
async function runBuild() {
  const startedAt = new Date().toISOString();
  const errors = [], warnings = [];
  const err = (target, message) => { errors.push({ target, message: redact(message) }); console.error(`✗ ${target}: ${redact(message)}`); };

  // 1) 이전 정상 자료(기준본): 이전 배포본과 저장소 snapshot.js 중 최신
  const bi = process.argv.indexOf('--baseline');
  const cands = [bi > 0 && process.argv[bi + 1] ? readSnapshotFile(process.argv[bi + 1]) : null, readSnapshotFile(SNAP_FILE)].filter(Boolean);
  const base = cands.sort((a, b) => snapTime(b) - snapTime(a))[0] || { months: {}, reb: {} };
  const baseMeta = base.meta || {};
  const baseLastSuccess = base.meta ? (baseMeta.lastSuccessAt || null) : (base.built || null);
  console.log(`기준본: ${base.built ? `${base.built} 생성` : '없음'} (마지막 수집 성공 ${baseLastSuccess || '-'})`);

  const now = new Date();
  const months = Array.from({ length: SNAPSHOT_MONTHS }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const oldYm = (() => { const d = new Date(now.getFullYear(), now.getMonth() - 3, 1); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`; })();

  const snap = { built: startedAt, months: {}, reb: {} };
  let freshCount = 0, rtmsFresh = 0, preserved = 0, rtmsAuthFail = false, rebAuthFail = false;
  // 인증키 형식 점검 (키 원문은 출력하지 않고 길이·문자 종류만 표시)
  const shape = (raw, k) => {
    if (!k) return '없음';
    const f = [`${k.length}자`];
    if (raw !== k) f.push('앞뒤 공백·줄바꿈 있었음(제거함)');
    if (/^[0-9a-f]{64}$/i.test(k)) f.push('16진수 64자 형식');
    else if (/%[0-9A-Fa-f]{2}/.test(k)) f.push('URL 인코딩된(Encoding) 형식');
    else if (/^[A-Za-z0-9+/=]+$/.test(k)) f.push('영문·숫자·+/= 형식');
    if (/["'`]/.test(k)) f.push('⚠ 따옴표 포함');
    if (/\s/.test(k)) f.push('⚠ 중간에 공백 포함');
    if (/^[A-Z_]+\s*[=:]/.test(k)) f.push('⚠ "이름=값" 형태로 입력된 것으로 보임');
    if (/[^\x21-\x7e]/.test(k)) f.push('⚠ 영문 외 문자 포함');
    return f.join(', ');
  };
  console.log(`인증키 형식: DATA_GO_KEY ${shape(process.env.DATA_GO_KEY || LOCAL_CFG.DATA_GO_KEY || '', DATA_GO_KEY)} / REB_KEY ${shape(process.env.REB_KEY || LOCAL_CFG.REB_KEY || '', REB_KEY)}`);
  if (!DATA_GO_KEY) err('공공데이터포털', 'DATA_GO_KEY 인증키가 설정되지 않았습니다');
  if (!REB_KEY) err('한국부동산원', 'REB_KEY 인증키가 설정되지 않았습니다');

  // 2) 국토부 실거래 (월 × 매매/전월세)
  for (const m of months) {
    snap.months[m] = { trade: [], rent: [] };
    for (const t of Object.keys(SVC)) {
      const prev = base.months?.[m]?.[t];
      let rows = null;
      if (DATA_GO_KEY && !rtmsAuthFail) {
        try { rows = await fetchRtms(t, m, { fresh: true }); freshCount++; rtmsFresh++; }
        catch (e) { err(`실거래 ${typeName[t]} ${m}`, e.message); if (/SERVICE_KEY|인증/.test(e.message)) rtmsAuthFail = true; }
      }
      // 과거 월 자료가 갑자기 절반 이하로 줄면 API 이상으로 보고 기준본 유지
      if (rows && prev?.length >= 10 && m <= oldYm && rows.length < prev.length * 0.5) {
        warnings.push({ target: `실거래 ${typeName[t]} ${m}`, message: `건수 급감(${prev.length} → ${rows.length}건)으로 이전 자료 유지` });
        rows = null;
      }
      if (rows) snap.months[m][t] = rows;
      else if (prev) { snap.months[m][t] = prev; preserved++; }
    }
  }

  if (rtmsAuthFail) err('공공데이터포털', '인증 오류로 나머지 실거래 조회를 중단하고 이전 자료를 유지했습니다. Secrets 의 DATA_GO_KEY 값을 확인하세요');

  // 3) 한국부동산원
  for (const s of REB_SERIES) {
    const k = s.join('_');
    let rows = null;
    if (REB_KEY && !rebAuthFail) {
      try { rows = await fetchReb(...s, { fresh: true }); freshCount++; }
      catch (e) { err(`부동산원 ${REB_NAMES[k] || k}`, e.message); if (/ERROR-290|인증키/.test(e.message)) rebAuthFail = true; }
    }
    if (rows) snap.reb[k] = rows;
    else if (base.reb?.[k]) { snap.reb[k] = base.reb[k]; preserved++; }
  }

  if (rebAuthFail) err('한국부동산원', '인증 오류로 나머지 통계 조회를 중단하고 이전 자료를 유지했습니다. Secrets 의 REB_KEY 값을 확인하세요');

  // 4) 원본 대조 검증: 몇 개 월을 다른 페이지 크기로 API에서 다시 받아 스냅샷과 한 건씩 비교
  const verify = [];
  if (DATA_GO_KEY && rtmsFresh) {
    const pick = [...new Set([months[0], months[1], months[2], months[12]])];
    for (const m of pick) for (const t of Object.keys(SVC)) {
      try {
        const { rows, total } = await fetchRtmsRaw(t, m, 300);
        const a = (snap.months[m][t] || []).map(rowId).sort(), b = rows.map(rowId).sort();
        const same = a.length === b.length && a.every((x, i) => x === b[i]);
        const sum = rs => rs.reduce((s, r) => s + (t === 'trade' ? r.amt : r.dep), 0);
        const v = { month: m, type: typeName[t], asanTotal: total, apiRows: rows.length, snapshotRows: a.length, apiSum: sum(rows), snapshotSum: sum(snap.months[m][t] || []), match: same };
        verify.push(v);
        if (!same) {
          // 신고가 실시간으로 추가되는 당월·전월은 몇 건 차이가 날 수 있어 경고로만 남김
          const msg = `원본 ${rows.length}건 / 스냅샷 ${a.length}건 불일치`;
          if (m >= months[1]) warnings.push({ target: `검증 ${typeName[t]} ${m}`, message: msg + ' (최근 신고 반영 시차 가능)' });
          else err(`검증 ${typeName[t]} ${m}`, msg);
        }
      } catch (e) { err(`검증 ${typeName[t]} ${m}`, e.message); verify.push({ month: m, type: typeName[t], match: false, error: redact(e.message) }); }
    }
  }
  // 자료 자체 점검: 날짜·금액·면적
  for (const [m, v] of Object.entries(snap.months)) {
    const ym = `${m.slice(0, 4)}-${m.slice(4)}`;
    const bad = [...v.trade.filter(r => !(r.amt > 0)), ...v.rent.filter(r => !(r.dep > 0 || r.mon > 0)),
      ...[...v.trade, ...v.rent].filter(r => !(r.ar > 0) || !String(r.d).startsWith(ym))];
    if (bad.length) warnings.push({ target: `자료 점검 ${m}`, message: `날짜·금액·면적이 비정상인 행 ${bad.length}건` });
  }

  // 5) 신규 건수 (기준본에 없던 거래)
  const newCounts = { trade: 0, jeonse: 0, wolse: 0, cancelChanged: 0 };
  for (const [m, v] of Object.entries(snap.months)) {
    const pt = new Set((base.months?.[m]?.trade || []).map(rowId)), pr = new Set((base.months?.[m]?.rent || []).map(rowId));
    const ptNoCancel = new Set((base.months?.[m]?.trade || []).map(r => rowId({ ...r, cancel: false })));
    for (const r of v.trade) if (!pt.has(rowId(r))) { if (ptNoCancel.has(rowId({ ...r, cancel: false }))) newCounts.cancelChanged++; else if (!r.cancel) newCounts.trade++; }
    for (const r of v.rent) if (!pr.has(rowId(r))) newCounts[r.mon > 0 ? 'wolse' : 'jeonse']++;
  }

  const status = errors.length === 0 ? 'ok' : freshCount ? 'partial' : 'failed';
  const builtAt = new Date().toISOString();
  snap.built = builtAt;
  snap.meta = {
    status, builtAt, lastAttemptAt: builtAt,
    lastSuccessAt: status === 'ok' ? builtAt : baseLastSuccess,
    baselineBuiltAt: base.built || null,
    fetched: freshCount, preserved,
    newCounts, errors, warnings, verify,
    ...computeMeta(snap),
  };
  writeSnapshot(snap);

  // 6) 결과 요약 (Actions 화면·로그)
  const label = { ok: '✅ 수집 성공', partial: '⚠️ 일부 실패 (실패 항목은 이전 자료 유지)', failed: '❌ 수집 실패 (이전 자료 전체 유지)' }[status];
  const md = [
    `## 둔포 대시보드 데이터 갱신: ${label}`,
    `- 실제 데이터 기준일(마지막 계약일): 매매 ${snap.meta.dataAsOf.trade || '-'} · 전월세 ${snap.meta.dataAsOf.rent || '-'}`,
    `- 마지막 수집 성공: ${snap.meta.lastSuccessAt || '없음'}`,
    `- 새로 받은 묶음 ${freshCount}개 · 이전 자료로 유지 ${preserved}개`,
    `- 신규 거래(이전 배포본 대비): 매매 ${newCounts.trade} · 전세 ${newCounts.jeonse} · 월세 ${newCounts.wolse} · 해제 표시 변경 ${newCounts.cancelChanged}`,
    `- 스냅샷 전체: 매매 ${snap.meta.counts.trade} (해제 ${snap.meta.counts.cancel}) · 전세 ${snap.meta.counts.jeonse} · 월세 ${snap.meta.counts.wolse} · 기간 ${snap.meta.window.from}~${snap.meta.window.to}`,
    '', '### 원본 재조회 대조', '| 월 | 구분 | 아산시 전체 | 원본(둔포) | 스냅샷 | 금액합 원본/스냅샷 | 일치 |', '|---|---|---|---|---|---|---|',
    ...verify.map(v => `| ${v.month} | ${v.type} | ${v.asanTotal ?? '-'} | ${v.apiRows ?? '-'} | ${v.snapshotRows ?? '-'} | ${v.apiSum ?? '-'} / ${v.snapshotSum ?? '-'} | ${v.match ? '✅' : '❌ ' + (v.error || '')} |`),
    '', '### 부동산원 최신 시점', ...Object.entries(snap.meta.rebAsOf).map(([k, v]) => `- ${REB_NAMES[k] || k}: ${v.desc || v.t}`),
    ...(errors.length ? ['', '### 오류', ...errors.map(e => `- ${e.target}: ${e.message}`)] : []),
    ...(warnings.length ? ['', '### 경고', ...warnings.map(e => `- ${e.target}: ${e.message}`)] : []),
  ].join('\n');
  console.log('\n' + md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  return status === 'ok' ? 0 : 1;
}

if (BUILD) {
  let code = 1;
  try { code = await runBuild(); }
  catch (e) {
    // 예상하지 못한 오류: snapshot.js 는 그대로 두고(이전 자료 보존) 실패로 종료
    console.error('빌드 중단: ' + redact(e.stack || e.message));
  }
  process.exit(code);
}

// ───────── 로컬 서버 ─────────
// 지도 타일: OSM 이용정책(식별 가능한 User-Agent, 캐시)에 맞춰 서버가 대신 받아 30일 캐시
const TILE_DIR = path.join(DIR, 'tile-cache');
const tileInflight = new Map();
async function sendTile(res, z, x, y) {
  const file = path.join(TILE_DIR, z, x, y + '.png');
  let buf = readTile(file);
  if (!buf) {
    const key = `${z}/${x}/${y}`;
    if (!tileInflight.has(key)) tileInflight.set(key, (async () => {
      const r = await fetch(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, { headers: { 'User-Agent': 'NaejipMentorDunpoDashboard/1.0' } });
      if (!r.ok) throw new Error('tile ' + r.status);
      const b = Buffer.from(await r.arrayBuffer());
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, b);
      return b;
    })().finally(() => tileInflight.delete(key)));
    buf = await tileInflight.get(key);
  }
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
  res.end(buf);
}
function readTile(file) {
  try { if (Date.now() - fs.statSync(file).mtimeMs < 30 * 24 * 3600e3) return fs.readFileSync(file); } catch { }
  return null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/rtms') {
      const type = u.searchParams.get('type');
      const months = (u.searchParams.get('months') || '').split(',').filter(m => /^\d{6}$/.test(m));
      if (!SVC[type] || !months.length) return send(res, 400, { error: 'type/months 필요' });
      const out = {};
      // 공공데이터포털 동시 요청 제한을 피하려고 3개씩 처리
      for (let i = 0; i < months.length; i += 3) {
        const chunk = months.slice(i, i + 3);
        const got = await Promise.all(chunk.map(m => fetchRtms(type, m).catch(e => ({ error: redact(e.message) }))));
        chunk.forEach((m, k) => out[m] = got[k]);
      }
      return send(res, 200, out);
    }
    if (u.pathname === '/api/reb') {
      const id = u.searchParams.get('id'), cyc = u.searchParams.get('cyc'), cls = u.searchParams.get('cls');
      if (!/^[\w]+$/.test(id + cyc + cls)) return send(res, 400, { error: 'id/cyc/cls 필요' });
      return send(res, 200, await fetchReb(id, cyc, cls));
    }
    const tm = u.pathname.match(/^\/tiles\/(\d{1,2})\/(\d+)\/(\d+)\.png$/);
    if (tm) return sendTile(res, ...tm.slice(1));
    let p = u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname);
    const file = path.join(DIR, path.normalize(p).replace(/^([/\\])+/, ''));
    if (!file.startsWith(DIR) || file.includes(CACHE_DIR) || file.includes(TILE_DIR) || file.endsWith('.mjs') || path.basename(file).startsWith('config.local') || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(redact(e.stack || e.message));
    send(res, 500, { error: redact(e.message) });
  }
});

server.listen(PORT, () => { buildSnapshot(); console.log(`둔포 부동산 대시보드: http://localhost:${PORT}`); });
