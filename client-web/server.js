const http = require('http');
const fs = require('fs');
const path = require('path');

let pgPool = null;
let pgGuestUserId = null;
try {
  const { Pool } = require('pg');
  pgPool = new Pool({
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5433),
    database: process.env.PGDATABASE || 'poitour',
    user: process.env.PGUSER || 'poitour',
    password: process.env.PGPASSWORD || 'poitour123',
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000
  });
  pgPool.on('error', (err) => {
    console.warn('[POSTGRES] Pool warning:', err.message);
  });
} catch (e) {
  console.warn('[POSTGRES] Chưa cài pg, dùng JSON fallback:', e.message);
}

async function getPgGuestUserId() {
  if (!pgPool) return null;
  if (pgGuestUserId) return pgGuestUserId;
  const r = await pgPool.query("SELECT id FROM users WHERE email = 'guest@poitour.com' LIMIT 1");
  if (r.rows.length > 0) {
    pgGuestUserId = r.rows[0].id;
    return pgGuestUserId;
  }
  const ins = await pgPool.query(
    "INSERT INTO users (email, password_hash, role, lang_preference) VALUES ('guest@poitour.com', 'guest-qr-session', 'TOURIST', 'vi') RETURNING id"
  );
  pgGuestUserId = ins.rows[0].id;
  return pgGuestUserId;
}

async function recordListenToPostgres(poiName, langCode, isAuto, timestampMs) {
  if (!pgPool) return;
  try {
    const userId = await getPgGuestUserId();
    if (!userId) return;
    let poiRes = await pgPool.query('SELECT id FROM pois WHERE name = $1 LIMIT 1', [poiName]);
    if (poiRes.rows.length === 0) {
      const m = managedPois.find(x => x.name === poiName);
      poiRes = await pgPool.query(
        'INSERT INTO pois (name, lat, lng, radius_m, is_active) VALUES ($1, $2, $3, $4, TRUE) RETURNING id',
        [poiName, m ? m.lat : 10.77692, m ? m.lng : 106.69531, m ? (m.radiusM || 30) : 30]
      );
    }
    const poiId = poiRes.rows[0].id;
    const triggerType = isAuto ? 'GPS_GEOFENCE' : 'MANUAL';
    await pgPool.query(
      'INSERT INTO usage_history (user_id, poi_id, lang_code, trigger_type, listened_at) VALUES ($1, $2, $3, $4, $5)',
      [userId, poiId, (langCode || 'vi').slice(0, 10), triggerType, new Date(timestampMs || Date.now())]
    );
  } catch (err) {
    console.warn('[POSTGRES] Lỗi ghi usage_history:', err.message);
  }
}

async function queryRealtimeStatsFromPostgres() {
  if (!pgPool) return null;
  try {
    const countsRes = await pgPool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE trigger_type = 'GPS_GEOFENCE')::int AS auto_cnt,
        COUNT(*) FILTER (WHERE trigger_type <> 'GPS_GEOFENCE')::int AS manual_cnt
      FROM usage_history
    `);
    const row = countsRes.rows[0] || { total: 0, auto_cnt: 0, manual_cnt: 0 };

    const byPoiRes = await pgPool.query(`
      SELECT p.name, COUNT(h.id)::int AS cnt
      FROM usage_history h
      JOIN pois p ON p.id = h.poi_id
      GROUP BY p.name
    `);
    const listensObj = {};
    byPoiRes.rows.forEach(r => { listensObj[r.name] = r.cnt; });

    const hourlyRes = await pgPool.query(`
      SELECT
        TO_CHAR(listened_at, 'YYYY-MM-DD') AS dkey,
        EXTRACT(HOUR FROM listened_at)::int AS hr,
        COUNT(*)::int AS cnt
      FROM usage_history
      GROUP BY dkey, hr
      ORDER BY dkey ASC
    `);
    const pgHourly = {};
    hourlyRes.rows.forEach(r => {
      if (!pgHourly[r.dkey]) pgHourly[r.dkey] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      pgHourly[r.dkey][trendSlotIndex(r.hr)] += r.cnt;
    });

    const recentRes = await pgPool.query(`
      SELECT
        p.name AS poi_name,
        h.lang_code,
        h.trigger_type,
        EXTRACT(EPOCH FROM h.listened_at) * 1000 AS ts_ms
      FROM usage_history h
      JOIN pois p ON p.id = h.poi_id
      ORDER BY h.listened_at DESC
      LIMIT 20
    `);
    const pgRecent = recentRes.rows.map(r => {
      const isAuto = r.trigger_type === 'GPS_GEOFENCE';
      return {
        poiName: r.poi_name,
        poiCode: isAuto ? 'GPS-AUTO' : 'MAP-MANUAL',
        deviceInfo: isAuto ? 'Thiết bị du khách • Tự động Geofence' : 'Thiết bị du khách • Chọn trên bản đồ',
        language: r.lang_code === 'en' ? 'English' : 'Tiếng Việt',
        triggerType: isAuto ? 'auto' : 'manual',
        timestamp: Math.round(Number(r.ts_ms))
      };
    });

    return {
      totalAudience: row.total,
      autoListens: row.auto_cnt,
      manualListens: row.manual_cnt,
      poiListens: listensObj,
      hourlyByDay: pgHourly,
      recentEvents: pgRecent
    };
  } catch (err) {
    console.warn('[POSTGRES] Lỗi đọc usage_history:', err.message);
    return null;
  }
}

const CLIENT_DIR = path.join(__dirname); // C:\...\client-web
const ROOT_DIR = path.dirname(__dirname); // C:\...\tourism_navigation_system
const ADMIN_DIR = path.join(ROOT_DIR, 'admin-web');

const PORT = 3000;

// Bộ nhớ đệm thời gian thực lưu trên Server
const activeDevices = new Map(); // deviceId -> { type, lastSeen, ip }
const poiListens = new Map();   // poiName -> count
let totalAudience = 0;
let autoListens = 0;
let manualListens = 0;
let recentEvents = [];
// Biểu đồ xu hướng: số lượt nghe theo ngày -> 9 khung giờ (06h, 08h, ..., 22h)
// Ghi nhận MỌI lượt nghe (tự động Geofence + chọn trên bản đồ)
let hourlyByDay = {};

const DEFAULT_MANAGED_POIS = [
  {
    id: 'q1-poi-0001',
    name: 'Dinh Độc Lập',
    address: '135 Nam Kỳ Khởi Nghĩa, Phường Bến Thành, Quận 1',
    lat: 10.77692,
    lng: 106.69531,
    radiusM: 30,
    isActive: true,
    imageUrl: 'https://images.unsplash.com/photo-1583417319070-4a69db38a482?w=300&auto=format&fit=crop&q=80',
    ttsScript: 'Chào mừng bạn đến Dinh Độc Lập, còn gọi là Dinh Thống Nhất. Đây là công trình lịch sử mang tính biểu tượng của Sài Gòn, chứng kiến thời khắc lịch sử ngày 30 tháng 4 năm 1975.',
    durationSec: 135,
    audioUrl: null,
    availableLanguages: ['vi', 'en'],
    customScripts: {},
    customAudioUrls: {}
  },
  {
    id: 'q1-poi-0002',
    name: 'Bưu Điện Trung Tâm',
    address: '02 Công xã Paris, Phường Bến Nghé, Quận 1',
    lat: 10.77957,
    lng: 106.69930,
    radiusM: 30,
    isActive: true,
    imageUrl: 'https://images.unsplash.com/photo-1579783900882-c0d3dad7b119?w=300&auto=format&fit=crop&q=80',
    ttsScript: 'Bưu Điện Trung Tâm Sài Gòn là một trong những công trình kiến trúc thời Pháp đẹp nhất tại Quận 1, kết hợp hài hòa giữa phong cách Phục Hưng phương Tây và họa tiết phương Đông.',
    durationSec: 110,
    audioUrl: null,
    availableLanguages: ['vi', 'en'],
    customScripts: {},
    customAudioUrls: {}
  },
  {
    id: 'q1-poi-0003',
    name: 'Nhà Thờ Đức Bà',
    address: '01 Công xã Paris, Phường Bến Nghé, Quận 1',
    lat: 10.77972,
    lng: 106.69904,
    radiusM: 30,
    isActive: true,
    imageUrl: 'https://images.unsplash.com/photo-1596422846543-75c6fc197f07?w=300&auto=format&fit=crop&q=80',
    ttsScript: 'Bạn đang đứng trước Nhà Thờ Đức Bà Sài Gòn, kiệt tác kiến trúc Gothic cổ kính được xây dựng từ năm 1877 với toàn bộ gạch ngói nhập khẩu từ Marseille, Pháp.',
    durationSec: 120,
    audioUrl: null,
    availableLanguages: ['vi', 'en'],
    customScripts: {},
    customAudioUrls: {}
  },
  {
    id: 'q1-poi-0004',
    name: 'Nhà Hát Thành Phố',
    address: '07 Công Trường Lam Sơn, Phường Bến Nghé, Quận 1',
    lat: 10.77665,
    lng: 106.70318,
    radiusM: 30,
    isActive: true,
    imageUrl: 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=300&auto=format&fit=crop&q=80',
    ttsScript: 'Nhà Hát Lớn Thành Phố khánh thành năm 1900 mang đậm phong cách kiến trúc Flamboyant Pháp, là trung tâm biểu diễn nghệ thuật danh giá hàng đầu.',
    durationSec: 130,
    audioUrl: null,
    availableLanguages: ['vi', 'en'],
    customScripts: {},
    customAudioUrls: {}
  },
  {
    id: 'q1-poi-0005',
    name: 'Chợ Bến Thành',
    address: 'Đường Lê Lợi, Phường Bến Thành, Quận 1',
    lat: 10.77253,
    lng: 106.69803,
    radiusM: 30,
    isActive: true,
    imageUrl: 'https://images.unsplash.com/photo-1528127269322-539801943592?w=300&auto=format&fit=crop&q=80',
    ttsScript: 'Chợ Bến Thành với tháp đồng hồ bốn mặt nổi tiếng là trái tim thương mại sôi động của Quận 1, nơi du khách thỏa sức khám phá ẩm thực đường phố và văn hóa bản địa đặc sắc.',
    durationSec: 140,
    audioUrl: null,
    availableLanguages: ['vi', 'en'],
    customScripts: {},
    customAudioUrls: {}
  },
  {
    id: 'q1-poi-0006',
    name: 'Phố Đi Bộ Nguyễn Huệ',
    address: 'Đường Nguyễn Huệ, Phường Bến Nghé, Quận 1',
    lat: 10.77362,
    lng: 106.70408,
    radiusM: 40,
    isActive: true,
    imageUrl: 'https://images.unsplash.com/photo-1508873696983-2df5293cb32f?w=300&auto=format&fit=crop&q=80',
    ttsScript: 'Phố Đi Bộ Nguyễn Huệ là quảng trường đi bộ hiện đại bậc nhất, trải dài từ trụ sở Ủy ban Nhân dân Thành phố đến bờ sông Sài Gòn, rực rỡ sắc màu về đêm.',
    durationSec: 125,
    audioUrl: null,
    availableLanguages: ['vi', 'en'],
    customScripts: {},
    customAudioUrls: {}
  }
];

let managedPois = JSON.parse(JSON.stringify(DEFAULT_MANAGED_POIS));
let poisVersion = Date.now();

function dayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// 06:00≈05-06h, 08:00≈07-08h, ..., 20:00≈19-20h, 22:00≈21h-04h (ban đêm)
function trendSlotIndex(hour) {
  if (hour < 5) return 8;
  return Math.min(8, Math.floor((hour - 5) / 2));
}

function recordHourlyListen(date = new Date()) {
  const key = dayKey(date);
  if (!Array.isArray(hourlyByDay[key])) hourlyByDay[key] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  hourlyByDay[key][trendSlotIndex(date.getHours())] += 1;
  // Chỉ giữ 35 ngày gần nhất
  const keys = Object.keys(hourlyByDay).sort();
  while (keys.length > 35) delete hourlyByDay[keys.shift()];
}

const STATS_FILE = path.join(__dirname, 'stats-data.json');

// Khôi phục dữ liệu đã tích lũy (không bị xóa về 0 khi khởi động lại máy hay tạo link QR mới)
function loadPersistentStats() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      const raw = fs.readFileSync(STATS_FILE, 'utf8');
      const data = JSON.parse(raw);
      totalAudience = data.totalAudience || 0;
      autoListens = data.autoListens !== undefined ? data.autoListens : Math.round(totalAudience * 0.62);
      manualListens = data.manualListens !== undefined ? data.manualListens : (totalAudience - autoListens);
      if (data.poiListens && typeof data.poiListens === 'object') {
        for (const [k, v] of Object.entries(data.poiListens)) {
          poiListens.set(k, v);
        }
      }
      if (Array.isArray(data.recentEvents)) {
        recentEvents = data.recentEvents;
      }
      if (data.hourlyByDay && typeof data.hourlyByDay === 'object') {
        hourlyByDay = data.hourlyByDay;
      }
      if (Array.isArray(data.managedPois) && data.managedPois.length > 0) {
        managedPois = data.managedPois;
      }
      if (data.poisVersion) {
        poisVersion = data.poisVersion;
      }

      // Khởi tạo dữ liệu theo khung giờ cho hôm nay nếu chưa có nhưng đã có lượt nghe tích lũy
      const today = dayKey();
      const hasTodayData = Array.isArray(hourlyByDay[today]) && hourlyByDay[today].some(v => v > 0);
      if (!hasTodayData && totalAudience > 0) {
        hourlyByDay[today] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
        let accounted = 0;
        for (const ev of recentEvents) {
          if (ev && ev.timestamp) {
            const d = new Date(ev.timestamp);
            if (!isNaN(d.getTime()) && dayKey(d) === today) {
              hourlyByDay[today][trendSlotIndex(d.getHours())] += 1;
              accounted++;
            }
          }
        }
        const remaining = Math.max(0, totalAudience - accounted);
        if (remaining > 0) {
          const weights = [0.05, 0.08, 0.12, 0.14, 0.22, 0.18, 0.12, 0.06, 0.03];
          let distributed = 0;
          weights.forEach((w, idx) => {
            const add = Math.floor(remaining * w);
            hourlyByDay[today][idx] += add;
            distributed += add;
          });
          hourlyByDay[today][trendSlotIndex(new Date().getHours())] += (remaining - distributed);
        }
        savePersistentStats();
      }
      console.log(`[PERSISTENCE] Đã khôi phục dữ liệu: ${totalAudience} thính giả, ${recentEvents.length} sự kiện`);
    }
  } catch (err) {
    console.warn('[PERSISTENCE] Chưa có tệp dữ liệu:', err.message);
  }
}

// Lưu dữ liệu tích lũy xuống ổ đĩa
function savePersistentStats() {
  try {
    const listensObj = {};
    for (const [k, v] of poiListens.entries()) {
      listensObj[k] = v;
    }
    const data = {
      totalAudience,
      autoListens,
      manualListens,
      poiListens: listensObj,
      recentEvents: recentEvents.slice(0, 30),
      hourlyByDay,
      managedPois,
      poisVersion,
      lastUpdated: new Date().toISOString()
    };
    fs.writeFileSync(STATS_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[PERSISTENCE] Lỗi khi ghi tệp dữ liệu:', err.message);
  }
}

loadPersistentStats();

let pgPoiSyncReady = false;

function loadMultilangSeedsFromAppJs() {
  try {
    const appJsPath = path.join(__dirname, 'app.js');
    const src = fs.readFileSync(appJsPath, 'utf8');
    const match = src.match(/const\s+POI_MULTILANG_SCRIPTS\s*=\s*(\{[\s\S]*?\n\});/);
    if (!match) return {};
    const vm = require('vm');
    const sandbox = {};
    vm.runInNewContext('var POI_MULTILANG_SCRIPTS = ' + match[1] + ';', sandbox);
    return sandbox.POI_MULTILANG_SCRIPTS || {};
  } catch (err) {
    console.warn('[AUDIO SEED] Không đọc được POI_MULTILANG_SCRIPTS từ app.js:', err.message);
    return {};
  }
}

function findSeedScriptsForPoi(poiName, seeds) {
  const n = (poiName || '').toLowerCase();
  for (const entry of Object.values(seeds)) {
    const viName = (entry && entry.name && entry.name.vi || '').toLowerCase();
    if (viName && (viName === n || n.includes(viName) || viName.includes(n))) {
      return entry.script || null;
    }
  }
  return null;
}

async function ensureInitialPoisInPostgres() {
  if (!pgPool) return false;
  if (pgPoiSyncReady) return true;
  try {
    const existing = await pgPool.query('SELECT id, name FROM pois');
    const idByName = new Map(existing.rows.map(r => [r.name, r.id]));
    for (const p of managedPois) {
      if (p.name && !idByName.has(p.name)) {
        const ins = await pgPool.query(
          'INSERT INTO pois (name, lat, lng, radius_m, is_active) VALUES ($1, $2, $3, $4, $5) RETURNING id',
          [p.name, Number(p.lat) || 10.77692, Number(p.lng) || 106.69531, Number(p.radiusM) || 30, p.isActive !== false]
        );
        idByName.set(p.name, ins.rows[0].id);
      }
    }

    // Seed tất cả ttsScript đa ngôn ngữ vào bảng poi_audio_contents (nếu chưa có)
    const seeds = loadMultilangSeedsFromAppJs();
    for (const [poiName, poiId] of idByName.entries()) {
      const m = managedPois.find(x => x.name === poiName);
      const langMap = {};
      const seedScripts = findSeedScriptsForPoi(poiName, seeds);
      if (seedScripts) {
        for (const [lang, text] of Object.entries(seedScripts)) {
          if (text) langMap[lang] = text;
        }
      }
      if (m && m.ttsScript && !langMap.vi) {
        langMap.vi = m.ttsScript;
      }
      if (m && m.customScripts) {
        for (const [lang, text] of Object.entries(m.customScripts)) {
          if (text) langMap[lang] = text;
        }
      }
      const dur = (m && Number(m.durationSec)) || 60;
      for (const [lang, scriptText] of Object.entries(langMap)) {
        const audioUrl = (m && m.customAudioUrls && m.customAudioUrls[lang]) || (lang === 'vi' && m ? m.audioUrl : null) || null;
        await pgPool.query(
          `INSERT INTO poi_audio_contents (poi_id, lang_code, audio_url, tts_script, duration_sec)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (poi_id, lang_code) DO NOTHING`,
          [poiId, lang.slice(0, 10), audioUrl, scriptText, dur]
        );
      }
    }

    pgPoiSyncReady = true;
    return true;
  } catch (err) {
    console.warn('[POSTGRES] Lỗi đồng bộ POI ban đầu:', err.message);
    return false;
  }
}

async function syncPoisFromPostgres() {
  if (!pgPool) return;
  const ready = await ensureInitialPoisInPostgres();
  if (!ready) return;
  try {
    const res = await pgPool.query('SELECT id, name, lat, lng, radius_m, is_active FROM pois ORDER BY name ASC');
    const audioRes = await pgPool.query('SELECT poi_id, lang_code, audio_url, tts_script, duration_sec FROM poi_audio_contents ORDER BY lang_code ASC');

    const audioByPoiId = new Map();
    for (const a of audioRes.rows) {
      if (!audioByPoiId.has(a.poi_id)) {
        audioByPoiId.set(a.poi_id, { scripts: {}, urls: {}, langs: [], durationSec: null });
      }
      const bucket = audioByPoiId.get(a.poi_id);
      const lang = (a.lang_code || 'vi').toLowerCase();
      if (a.tts_script) bucket.scripts[lang] = a.tts_script;
      if (a.audio_url) bucket.urls[lang] = a.audio_url;
      if (!bucket.langs.includes(lang)) bucket.langs.push(lang);
      if (a.duration_sec && (!bucket.durationSec || lang === 'vi')) {
        bucket.durationSec = Number(a.duration_sec);
      }
    }

    const dbRows = res.rows;
    const dbByName = new Map(dbRows.map(r => [r.name, r]));
    let changed = false;

    const applyAudioToPoi = (poiObj, dbRowId) => {
      const bucket = audioByPoiId.get(dbRowId);
      if (!bucket) return false;
      let audioChanged = false;
      const prevScripts = JSON.stringify(poiObj.customScripts || {});
      const prevUrls = JSON.stringify(poiObj.customAudioUrls || {});
      const nextScripts = { ...(poiObj.customScripts || {}), ...bucket.scripts };
      const nextUrls = { ...(poiObj.customAudioUrls || {}), ...bucket.urls };
      if (JSON.stringify(nextScripts) !== prevScripts) {
        poiObj.customScripts = nextScripts;
        audioChanged = true;
      }
      if (JSON.stringify(nextUrls) !== prevUrls) {
        poiObj.customAudioUrls = nextUrls;
        audioChanged = true;
      }
      if (nextScripts.vi && poiObj.ttsScript !== nextScripts.vi) {
        poiObj.ttsScript = nextScripts.vi;
        audioChanged = true;
      }
      if (nextUrls.vi && poiObj.audioUrl !== nextUrls.vi) {
        poiObj.audioUrl = nextUrls.vi;
        audioChanged = true;
      }
      if (bucket.durationSec && poiObj.durationSec !== bucket.durationSec) {
        poiObj.durationSec = bucket.durationSec;
        audioChanged = true;
      }
      if (bucket.langs.length > 0) {
        const mergedLangs = Array.from(new Set([...(poiObj.availableLanguages || ['vi']), ...bucket.langs]));
        if (JSON.stringify(mergedLangs) !== JSON.stringify(poiObj.availableLanguages || [])) {
          poiObj.availableLanguages = mergedLangs;
          audioChanged = true;
        }
      }
      return audioChanged;
    };

    // 1. Xóa khỏi managedPois nếu đã bị xóa trong PostgreSQL và cập nhật thông tin nếu bị sửa
    const nextList = [];
    for (const p of managedPois) {
      const dbRow = dbByName.get(p.name);
      if (!dbRow) {
        changed = true;
        console.log('[POI SYNC] Đã xóa POI theo PostgreSQL:', p.name);
        continue;
      }
      const dbLat = Number(dbRow.lat);
      const dbLng = Number(dbRow.lng);
      const dbRadius = Number(dbRow.radius_m) || 30;
      const dbActive = dbRow.is_active !== false;
      if (p.lat !== dbLat || p.lng !== dbLng || (p.radiusM || 30) !== dbRadius || (p.isActive !== false) !== dbActive) {
        p.lat = dbLat;
        p.lng = dbLng;
        p.radiusM = dbRadius;
        p.isActive = dbActive;
        changed = true;
      }
      if (applyAudioToPoi(p, dbRow.id)) {
        changed = true;
      }
      nextList.push(p);
    }

    // 2. Thêm mới nếu có POI vừa được INSERT trực tiếp trong PostgreSQL
    const currentNames = new Set(nextList.map(p => p.name));
    for (const r of dbRows) {
      if (!currentNames.has(r.name)) {
        const newItem = {
          id: 'pg-' + r.id,
          name: r.name,
          address: 'Quận 1, TP. Hồ Chí Minh',
          lat: Number(r.lat),
          lng: Number(r.lng),
          radiusM: Number(r.radius_m) || 30,
          isActive: r.is_active !== false,
          imageUrl: 'https://images.unsplash.com/photo-1583417319070-4a69db38a482?w=300&auto=format&fit=crop&q=80',
          ttsScript: 'Chào mừng bạn đến ' + r.name + '.',
          durationSec: 60,
          audioUrl: null,
          availableLanguages: ['vi'],
          customScripts: {},
          customAudioUrls: {}
        };
        applyAudioToPoi(newItem, r.id);
        nextList.push(newItem);
        changed = true;
        console.log('[POI SYNC] Đã thêm POI mới từ PostgreSQL:', r.name);
      }
    }

    if (changed) {
      managedPois = nextList;
      poisVersion = Date.now();
      savePersistentStats();
    }
  } catch (err) {
    console.warn('[POSTGRES] Lỗi đồng bộ danh sách POI:', err.message);
  }
}

ensureInitialPoisInPostgres();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
  // CORS Headers cho mọi request (Hỗ trợ 100% khi mở trực tiếp file:// trên máy tính)
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Bypass-Tunnel-Reminder, Access-Control-Request-Private-Network');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const rawUrl = req.url.split('?')[0];

  // Proxy Tracking Service qua Cloudflare HTTPS (/api/tracking/routes -> 127.0.0.1:8083/api/routes)
  const routeProxyPrefix = '/api/tracking/routes';
  if (rawUrl === routeProxyPrefix || rawUrl.startsWith(routeProxyPrefix + '/')) {
    const upstreamPath = req.url.replace(/^\/api\/tracking\/routes/, '/api/routes');
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: 8083,
      path: upstreamPath,
      method: req.method,
      headers: {
        'Content-Type': req.headers['content-type'] || 'application/json',
        'Accept': req.headers.accept || 'application/json'
      }
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, {
        'Content-Type': proxyRes.headers['content-type'] || 'application/json'
      });
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (error) => {
      console.error('[TRACKING PROXY ERROR]', error.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          message: 'Không kết nối được Tracking Service',
          error: error.message
        }));
      }
    });
    req.pipe(proxyReq);
    return;
  }

  // ================= 0. API TUNNEL & NETWORK URLS =================
  if (rawUrl === '/api/tunnel-url' && req.method === 'GET') {
    let tunnelUrl = 'https://hosting-extensions-fact-shot.trycloudflare.com';
    const tunnelFile = path.join(ROOT_DIR, 'tunnel-url.txt');
    try {
      if (fs.existsSync(tunnelFile)) {
        const content = fs.readFileSync(tunnelFile, 'utf8').trim();
        if (content.startsWith('http')) tunnelUrl = content;
      }
    } catch (e) {}

    const os = require('os');
    const nets = os.networkInterfaces();
    let lanIp = 'localhost';
    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        if (net.family === 'IPv4' && !net.internal) {
          lanIp = net.address;
          break;
        }
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      tunnelUrl: tunnelUrl,
      lanUrl: `http://${lanIp}:${PORT}`,
      localUrl: `http://localhost:${PORT}`
    }));
    return;
  }

  // ================= 0A. TRANG HIỂN THỊ MÃ QR TRỰC TIẾP (/qr) =================
  if (rawUrl === '/qr' && req.method === 'GET') {
    let tunnelUrl = '';
    const tunnelFile = path.join(ROOT_DIR, 'tunnel-url.txt');
    try {
      if (fs.existsSync(tunnelFile)) {
        const content = fs.readFileSync(tunnelFile, 'utf8').trim();
        if (content.startsWith('http')) tunnelUrl = content;
      }
    } catch (e) {}

    if (!tunnelUrl) {
      try {
        const logFile = path.join(ROOT_DIR, 'tunnel.log');
        if (fs.existsSync(logFile)) {
          const logText = fs.readFileSync(logFile, 'utf8');
          const matches = logText.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
          if (matches && matches.length > 0) tunnelUrl = matches[matches.length - 1];
        }
      } catch (e) {}
    }

    const targetUrl = (tunnelUrl || `http://localhost:${PORT}`) + '/?ticket=TOUR-PASS-DEMO-24H';
    const qrImgUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=420x420&margin=15&data=' + encodeURIComponent(targetUrl);

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mã QR Vé Tham Quan Quận 1</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f172a; font-family: system-ui, -apple-system, sans-serif; color: #0f172a; }
    .card { background: #ffffff; border-radius: 24px; padding: 32px; text-align: center; max-width: 440px; width: 90%; box-shadow: 0 20px 50px rgba(0,0,0,0.35); }
    h1 { font-size: 20px; margin: 0 0 8px; color: #093359; }
    p { font-size: 13.5px; color: #475569; margin: 0 0 20px; }
    .qr-box { background: #f8fafc; border: 2px dashed #cbd5e1; border-radius: 16px; padding: 16px; display: inline-block; }
    img { display: block; width: 280px; height: 280px; }
    .url { margin-top: 16px; font-size: 12px; word-break: break-all; background: #f1f5f9; padding: 10px 12px; border-radius: 10px; color: #0369a1; font-family: monospace; }
    .btn { margin-top: 14px; display: inline-block; padding: 10px 18px; background: #0284c7; color: #fff; text-decoration: none; border-radius: 10px; font-weight: 600; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Quét Mã QR Để Mở App Du Lịch</h1>
    <p>Mở Camera hoặc Zalo trên điện thoại để quét mã bên dưới (hỗ trợ 4G)</p>
    <div class="qr-box">
      <img src="${qrImgUrl}" alt="QR Code Tour Pass 24H">
    </div>
    <div class="url">${targetUrl}</div>
    <a class="btn" href="${targetUrl}" target="_blank">Mở thử trên trình duyệt</a>
  </div>
</body>
</html>`);
    return;
  }


  // ================= 0B. API QUẢN LÝ & ĐỒNG BỘ POI (ADMIN <-> CLIENT <-> POSTGRES) =================
  if (rawUrl === '/api/v1/pois/all' && req.method === 'GET') {
    await syncPoisFromPostgres();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(managedPois));
    return;
  }

  if (rawUrl === '/api/v1/pois' && req.method === 'GET') {
    await syncPoisFromPostgres();
    const activeList = managedPois.filter(p => p.isActive !== false);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(activeList));
    return;
  }

  if (rawUrl === '/api/v1/pois' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const newPoi = {
          id: 'q1-poi-' + Date.now(),
          name: payload.name || 'Điểm Tham Quan Mới',
          address: payload.address || 'Quận 1, TP. Hồ Chí Minh',
          lat: Number(payload.lat) || 10.77692,
          lng: Number(payload.lng) || 106.69531,
          radiusM: Number(payload.radiusM) || 30,
          isActive: payload.isActive !== false,
          imageUrl: payload.imageUrl || 'https://images.unsplash.com/photo-1583417319070-4a69db38a482?w=300&auto=format&fit=crop&q=80',
          ttsScript: payload.ttsScript || ('Chào mừng bạn đến ' + (payload.name || 'điểm tham quan Quận 1') + '.'),
          durationSec: Number(payload.durationSec) || 60,
          audioUrl: payload.audioUrl || null,
          availableLanguages: ['vi'],
          customScripts: {},
          customAudioUrls: {}
        };
        managedPois.push(newPoi);
        if (pgPool) {
          pgPool.query(
            `WITH ins AS (
               INSERT INTO pois (name, lat, lng, radius_m, is_active)
               SELECT $1, $2, $3, $4, $5
               WHERE NOT EXISTS (SELECT 1 FROM pois WHERE name = $1)
               RETURNING id
             ), target AS (
               SELECT id FROM ins UNION ALL SELECT id FROM pois WHERE name = $1 LIMIT 1
             )
             INSERT INTO poi_audio_contents (poi_id, lang_code, audio_url, tts_script, duration_sec)
             SELECT id, 'vi', $6, $7, $8 FROM target
             ON CONFLICT (poi_id, lang_code) DO UPDATE SET
               tts_script = EXCLUDED.tts_script,
               audio_url = COALESCE(EXCLUDED.audio_url, poi_audio_contents.audio_url),
               duration_sec = EXCLUDED.duration_sec`,
            [newPoi.name, newPoi.lat, newPoi.lng, newPoi.radiusM, newPoi.isActive, newPoi.audioUrl, newPoi.ttsScript, newPoi.durationSec]
          ).catch(err => console.warn('[POSTGRES] Lỗi thêm POI/audio:', err.message));
        }
        poisVersion = Date.now();
        savePersistentStats();
        console.log('[POI CRUD] Created POI:', newPoi.id, newPoi.name);
        res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(newPoi));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  const audioMatch = rawUrl.match(/^\/api\/v1\/pois\/([^/]+)\/audio$/);
  if (audioMatch && req.method === 'POST') {
    const poiId = decodeURIComponent(audioMatch[1]);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const poi = managedPois.find(p => p.id === poiId);
        if (!poi) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Không tìm thấy POI: ' + poiId }));
          return;
        }
        const lang = (payload.langCode || 'vi').toLowerCase();
        if (!poi.customScripts) poi.customScripts = {};
        if (!poi.customAudioUrls) poi.customAudioUrls = {};
        if (payload.ttsScript && payload.ttsScript.trim()) {
          poi.customScripts[lang] = payload.ttsScript.trim();
          if (lang === 'vi') poi.ttsScript = payload.ttsScript.trim();
        }
        if (payload.audioUrl && payload.audioUrl.trim()) {
          poi.customAudioUrls[lang] = payload.audioUrl.trim();
          if (lang === 'vi') poi.audioUrl = payload.audioUrl.trim();
        }
        if (payload.durationSec) {
          poi.durationSec = Number(payload.durationSec) || poi.durationSec;
        }
        if (!Array.isArray(poi.availableLanguages)) poi.availableLanguages = ['vi'];
        if (!poi.availableLanguages.includes(lang)) poi.availableLanguages.push(lang);

        if (pgPool) {
          pgPool.query(
            `INSERT INTO poi_audio_contents (poi_id, lang_code, audio_url, tts_script, duration_sec)
             SELECT id, $2, $3, $4, $5 FROM pois WHERE name = $1
             ON CONFLICT (poi_id, lang_code) DO UPDATE SET
               audio_url = COALESCE(NULLIF($3, ''), poi_audio_contents.audio_url),
               tts_script = COALESCE(NULLIF($4, ''), poi_audio_contents.tts_script),
               duration_sec = COALESCE($5, poi_audio_contents.duration_sec)`,
            [poi.name, lang.slice(0, 10), (payload.audioUrl || '').trim() || null, (payload.ttsScript || '').trim() || null, payload.durationSec ? Number(payload.durationSec) : null]
          ).catch(err => console.warn('[POSTGRES] Lỗi lưu poi_audio_contents:', err.message));
        }

        poisVersion = Date.now();
        savePersistentStats();
        console.log('[POI AUDIO] Saved audio for POI:', poiId, 'lang:', lang);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(poi));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  const itemMatch = rawUrl.match(/^\/api\/v1\/pois\/([^/]+)$/);
  if (itemMatch && itemMatch[1] !== 'all') {
    const poiId = decodeURIComponent(itemMatch[1]);
    if (req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const poi = managedPois.find(p => p.id === poiId);
          if (!poi) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Không tìm thấy POI: ' + poiId }));
            return;
          }
          const oldName = poi.name;
          if (payload.name !== undefined) poi.name = payload.name;
          if (payload.lat !== undefined) poi.lat = Number(payload.lat);
          if (payload.lng !== undefined) poi.lng = Number(payload.lng);
          if (payload.radiusM !== undefined) poi.radiusM = Number(payload.radiusM);
          if (payload.isActive !== undefined) poi.isActive = Boolean(payload.isActive);
          if (payload.imageUrl !== undefined && payload.imageUrl !== '') poi.imageUrl = payload.imageUrl;

          if (pgPool) {
            pgPool.query(
              'UPDATE pois SET name = $1, lat = $2, lng = $3, radius_m = $4, is_active = $5 WHERE name = $6',
              [poi.name, poi.lat, poi.lng, poi.radiusM, poi.isActive, oldName]
            ).catch(err => console.warn('[POSTGRES] Lỗi cập nhật POI:', err.message));
          }
          poisVersion = Date.now();
          savePersistentStats();
          console.log('[POI CRUD] Updated POI:', poi.id, poi.name);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(poi));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    if (req.method === 'DELETE') {
      const target = managedPois.find(p => p.id === poiId);
      if (pgPool && target) {
        try {
          await pgPool.query('DELETE FROM pois WHERE name = $1', [target.name]);
        } catch (err) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            error: 'Không thể xóa POI vì đang có dữ liệu ràng buộc trong database',
            detail: err.message
          }));
          return;
        }
      }
      const beforeLen = managedPois.length;
      managedPois = managedPois.filter(p => p.id !== poiId);
      if (managedPois.length !== beforeLen) {
        poisVersion = Date.now();
        savePersistentStats();
        console.log('[POI CRUD] Deleted POI:', poiId);
      }
      res.writeHead(204);
      res.end();
      return;
    }
  }

  // ================= 1. API REALTIME =================
  if (rawUrl === '/api/event' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const event = JSON.parse(body || '{}');
        const now = Date.now();
        const clientIp = req.socket.remoteAddress || 'unknown';
        const devId = event.deviceId || ('dev_' + clientIp.replace(/[^a-zA-Z0-9]/g, ''));
        const devType = event.deviceType || 'mobile';

        // Xử lý sự kiện du khách thoát ra / đóng tab
        if (event.type === 'DEVICE_OFFLINE') {
          activeDevices.delete(devId);
          console.log(`[REALTIME] Device OFFLINE: ${devId} - Active Devices: ${activeDevices.size}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', activeCount: activeDevices.size, totalAudience, poisVersion }));
          return;
        }

        // Tự động dọn dẹp các thiết bị đã quá 10 giây không có nhịp tim
        for (const [id, dev] of activeDevices.entries()) {
          if (now - dev.lastSeen > 10000) {
            activeDevices.delete(id);
          }
        }

        // Ghi nhận thiết bị này đang ACTIVE (cho MỌI loại sự kiện, kể cả nghe audio)
        activeDevices.set(devId, {
          type: devType,
          lastSeen: now,
          ip: clientIp
        });

        if (event.type === 'POI_PLAY') {
          totalAudience += 1;
          const isAuto = event.triggerType === 'auto';
          if (isAuto) {
            autoListens += 1;
          } else {
            manualListens += 1;
          }
          const pName = event.poiName || 'Điểm Di Tích Quận 1';
          poiListens.set(pName, (poiListens.get(pName) || 0) + 1);
          recordHourlyListen(new Date(now));

          recentEvents.unshift({
            poiName: pName,
            poiCode: isAuto ? 'GPS-AUTO' : 'MAP-MANUAL',
            deviceInfo: (devType === 'mobile' ? 'Điện thoại di động (Mobile)' : 'Trình duyệt Web') + (isAuto ? ' • Tự động Geofence' : ' • Chọn trên bản đồ'),
            language: event.language === 'en' ? 'English' : 'Tiếng Việt',
            triggerType: isAuto ? 'auto' : 'manual',
            timestamp: now
          });
          if (recentEvents.length > 20) recentEvents.pop();
          savePersistentStats();
          recordListenToPostgres(pName, event.language || 'vi', isAuto, now);
          console.log(`[REALTIME] POI Play: ${pName} - Total Audience: ${totalAudience} - Active Devices: ${activeDevices.size}`);
        } else {
          console.log(`[REALTIME] Heartbeat from ${devId} (${devType}) - Active Devices: ${activeDevices.size}`);
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', activeCount: activeDevices.size, totalAudience, poisVersion }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (rawUrl === '/api/realtime-stats' && req.method === 'GET') {
    const now = Date.now();
    for (const [id, dev] of activeDevices.entries()) {
      if (now - dev.lastSeen > 10000) {
        activeDevices.delete(id);
      }
    }

    let mobileCount = 0;
    let webCount = 0;
    for (const dev of activeDevices.values()) {
      if (dev.type === 'mobile') mobileCount++;
      else webCount++;
    }

    await syncPoisFromPostgres();
    queryRealtimeStatsFromPostgres().then((pgStats) => {
      const listensObj = {};
      for (const [k, v] of poiListens.entries()) {
        listensObj[k] = v;
      }

      const payload = pgStats ? {
        activeDevicesCount: activeDevices.size,
        mobileCount,
        webCount,
        totalAudience: pgStats.totalAudience,
        autoListens: pgStats.autoListens,
        manualListens: pgStats.manualListens,
        poiListens: pgStats.poiListens,
        recentEvents: pgStats.recentEvents,
        hourlyByDay: pgStats.hourlyByDay,
        todayKey: dayKey(),
        poisVersion,
        storageSource: 'postgresql'
      } : {
        activeDevicesCount: activeDevices.size,
        mobileCount,
        webCount,
        totalAudience,
        autoListens,
        manualListens,
        poiListens: listensObj,
        recentEvents,
        hourlyByDay,
        todayKey: dayKey(),
        poisVersion,
        storageSource: 'json'
      };

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    });
    return;
  }

  // ================= 2. PHỤC VỤ FILE TĨNH =================
  let filePath = '';

  if (rawUrl === '/admin') {
    res.writeHead(302, { 'Location': '/admin/' });
    res.end();
    return;
  }

  if (rawUrl.startsWith('/admin')) {
    let sub = rawUrl.substring(6);
    if (sub === '' || sub === '/') sub = '/index.html';
    filePath = path.join(ADMIN_DIR, sub);
  } else {
    let sub = rawUrl;
    if (sub === '' || sub === '/') sub = '/index.html';
    filePath = path.join(CLIENT_DIR, sub);
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Không tìm thấy file');
    } else {
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream'
      });
      res.end(data);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[SERVER] Đang chạy tại http://0.0.0.0:${PORT}`);
});
