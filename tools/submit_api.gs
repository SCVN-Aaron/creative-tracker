/**
 * Creative Tracker — API cho tab "Nộp video" + đồng bộ Drive VN → Drive Hàn.
 *
 * HAI DRIVE:
 *  - Drive VN  (VN_ROOT): thư mục của team VN, mỗi game 1 thư mục con, trong có 1.16x9 / 2.9x16 / 3.1x1.
 *    Video nộp, chờ duyệt, duyệt đều nằm ở đây.
 *  - Drive Hàn (KR_ROOT): CHỈ ĐƯỢC THÊM FILE vào thư mục tên "VN 제작" (hoặc "VN제작") của từng game.
 *    Script không bao giờ sửa / xoá / đổi tên / di chuyển gì bên Drive Hàn, không đụng thư mục nào khác
 *    (영상, 이미지, project, VN영상…). Mỗi lần chép đều kiểm tra lại tên thư mục đích trước khi ghi.
 *
 * LUỒNG:
 *  1. Creator nộp trên dashboard (không cần đăng nhập Google) → file vào "_Nộp video (chờ duyệt)" trên Drive VN.
 *  2. Admin duyệt (nút "Duyệt video" trên dashboard) → đổi tên chuẩn, chuyển vào thư mục game trên Drive VN
 *     (đúng thư mục khổ), rồi chép 1 bản sang "VN 제작" của game đó trên Drive Hàn.
 *     Từ chối → file chuyển vào _Nộp video (chờ duyệt)/_Rejected, kèm lý do.
 *  3. syncKR() chạy mỗi 15 phút: video MỚI do các bạn tự upload thẳng lên Drive VN cũng được chép sang
 *     "VN 제작" bên Hàn. File trùng tên bên Hàn → bỏ qua (không ghi đè, không chép đôi).
 *  Mọi lần chép / bỏ qua đều ghi vào tab "Sync log" của Sheet để anh kiểm tra.
 *
 * CÀI 1 LẦN (Sheet "Creative Tracker — Submissions" → Extensions → Apps Script):
 *  1. Xoá code cũ, dán toàn bộ file này → Save.
 *  2. Project Settings → Script properties: ADMIN_PASSWORD = mật khẩu admin (bắt buộc).
 *  3. Chạy hàm showGameMap() (Run → Allow) → mở tab "Game map" trong Sheet, xem game nào trên Drive VN
 *     khớp với "VN 제작" nào bên Hàn. Game ghi "KHÔNG CÓ VN 제작" sẽ không được chép.
 *  4. Chạy installSyncTrigger() 1 lần → tự đồng bộ mỗi 15 phút (chỉ video tạo từ lúc cài trở đi).
 *  5. Deploy → Manage deployments → Edit → Version: New version → Deploy (giữ nguyên link /exec).
 *     (Lần đầu: Deploy → New deployment → Web app · Execute as: Me · Who has access: Anyone.)
 *  Tắt đồng bộ: chạy removeSyncTrigger().
 *  Ghép tay 1 game (tên khác nhau giữa 2 drive): Script properties → GAME_MAP =
 *    {"tên game bên Drive VN":"ID thư mục VN 제작 bên Hàn"}  — thư mục đích vẫn phải tên "VN 제작"/"VN제작".
 */
const VN_ROOT = '19rcLTcHoOOsAUPHcdEkFSw8cvzDc_vMd';   // Drive VN: thư mục chứa các game
const KR_ROOT = '1HD_G0IuI2ZySmDJ5YgbfsqqblnxKAvyi';   // Drive Hàn: thư mục chứa các game
const KR_TARGET_RE = /^\s*(\d+\.\s*)?VN\s*제작\s*$/;    // chỉ ghi vào thư mục tên này bên Drive Hàn
const SKIP_RE = /^(TEST|Please Delete|_Rejected)$/i;
const PENDING_NAME = '_Nộp video (chờ duyệt)';
const HEAD = ['ID', 'Time', 'Creator', 'Game', 'Task', 'Number', 'Lang', 'Width', 'Height', 'Duration',
  'Original name', 'Bytes', 'Final name', 'Folder ID', 'File ID', 'Status', 'Note', 'Decided', 'KR file ID'];
const MAX_BYTES = 2 * 1024 * 1024 * 1024;   // tối đa 2 GB mỗi file
const MAX_PER_HOUR = 300;                    // chặn spam: tối đa số file nhận mỗi giờ
const MAX_FAILS = 8, FAIL_WINDOW = 600;      // sai mật khẩu quá 8 lần / 10 phút thì khoá tạm
const DRIVE = 'https://www.googleapis.com/drive/v3';
const DEFAULTS = { ALLOWED_ORIGINS: 'https://scvn-aaron.github.io' };
// Tên game khác nhau giữa 2 drive → cùng 1 khoá
const ALIAS = { mosquitoio: 'mosquito', superbigslime: 'slime', outletrush: 'outletsrush', downhillracer: 'downhill',
  suzyrestaurant: 'suzysrestaurant', dinosauruniverse: 'dinouniverse', arrowfever: 'arrowflow' };

function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k) || DEFAULTS[k] || ''; }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
const clean_ = (v, n) => String(v == null ? '' : v).replace(/[\r\n\t]/g, ' ').trim().slice(0, n || 200);
const gk_ = s => { const k = String(s || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, ''); return ALIAS[k] || k; };
const orient_ = (w, h) => w > h ? '16x9' : h > w ? '9x16' : '1x1';
const sizeKey_ = name => String(name).toLowerCase().replace(/:/g, 'x').replace(/^\s*\d+\s*\.\s*/, '').replace(/\s+/g, '');

// ---------------------------------------------------------------- Sheet
// Sheet ghi danh sách nộp / Sync log / Game map: Sheet đang gắn script; nếu script tạo riêng (không gắn Sheet)
// thì tự tạo Sheet "Creative Tracker — Submissions" trong My Drive của anh 1 lần và nhớ ID (Script property SHEET_ID).
let SS_ = null;
function ss_() {
  if (SS_) return SS_;
  // Sheet gắn script: thử đọc 1 lần; Google báo lỗi "Service Spreadsheets failed…" thì chuyển sang Sheet riêng
  try { const a = SpreadsheetApp.getActiveSpreadsheet(); if (a) { a.getSheets(); return (SS_ = a); } } catch (e) { console.log('Sheet gắn script lỗi: ' + e.message + ' → dùng Sheet riêng'); }
  const p = PropertiesService.getScriptProperties(), id = p.getProperty('SHEET_ID');
  if (id) { try { return (SS_ = SpreadsheetApp.openById(id)); } catch (e) {} }
  const ss = SpreadsheetApp.create('Creative Tracker — Submissions (log)');
  p.setProperty('SHEET_ID', ss.getId());
  return (SS_ = ss);
}
function tab_(name, head) {
  const ss = ss_();
  let sh = name ? ss.getSheetByName(name) : ss.getSheets()[0];
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) { sh.appendRow(head); sh.setFrozenRows(1); }
  return sh;
}
const sheet_ = () => tab_(null, HEAD);
function rows_() {
  const sh = sheet_(), n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, HEAD.length).getDisplayValues().map((r, i) => {
    const o = { row: i + 2 };
    HEAD.forEach((h, j) => { o[h] = String(r[j] || ''); });
    return o;
  });
}
function set_(row, field, v) { sheet_().getRange(row, HEAD.indexOf(field) + 1).setValue(v); }
function find_(id) { return rows_().find(r => r['ID'] === String(id)); }
function log_(file, game, result, target) {
  try { tab_('Sync log', ['Time', 'File', 'Game', 'Result', 'KR folder']).appendRow([new Date(), file, game, result, target || '']); } catch (e) {}
}

// ---------------------------------------------------------------- Drive REST (hỗ trợ shared drive)
// Apps Script chỉ xin quyền Drive đầy đủ khi trong code có gọi DriveApp → hàm này giữ quyền đó
// (thiếu thì Drive báo 403 "insufficient authentication scopes"). Không cần chạy hàm này.
function driveScope_() { return DriveApp.getRootFolder(); }
function drv_(method, path, body) {
  const opt = { method: method, muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } };
  if (body) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(body); }
  const r = UrlFetchApp.fetch(DRIVE + path + (path.indexOf('?') < 0 ? '?' : '&') + 'supportsAllDrives=true', opt);
  const t = r.getContentText();
  if (r.getResponseCode() >= 300) throw new Error('Drive ' + r.getResponseCode() + ': ' + t.slice(0, 200));
  return t ? JSON.parse(t) : {};
}
function q_(s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
function children_(parent, foldersOnly) {
  const q = q_(parent) + ' in parents and trashed=false' + (foldersOnly ? " and mimeType='application/vnd.google-apps.folder'" : '');
  let out = [], token = '';
  do {
    const r = drv_('get', '/files?q=' + encodeURIComponent(q) + '&fields=nextPageToken,files(id,name)&pageSize=1000&includeItemsFromAllDrives=true&corpora=allDrives' + (token ? '&pageToken=' + token : ''));
    out = out.concat(r.files || []); token = r.nextPageToken || '';
  } while (token);
  return out;
}
const meta_ = id => drv_('get', '/files/' + id + '?fields=id,name,parents,driveId');
// Tạo thư mục — CHỈ dùng bên Drive VN, hoặc bên trong thư mục VN 제작 bên Hàn (kiểm tra ở krSizeFolder_)
function subfolder_(parent, name) {
  const f = children_(parent, true).find(x => x.name === name);
  if (f) return f.id;
  return drv_('post', '/files', { name: name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }).id;
}
// Thư mục khổ trong 1 thư mục game/VN: nhận "1.16x9", "16x9", "16:9"…; chưa có thì tạo "1.16x9" / "2.9x16" / "3.1x1"
function sizeFolder_(parent, w, h) {
  const key = orient_(w, h);
  const f = children_(parent, true).find(x => sizeKey_(x.name) === key);
  return f ? f.id : subfolder_(parent, { '16x9': '1.16x9', '9x16': '2.9x16', '1x1': '3.1x1' }[key]);
}

// ---------------------------------------------------------------- Drive VN
function pendingId_() {
  const p = PropertiesService.getScriptProperties(), id = p.getProperty('PENDING_FOLDER_ID_VN');
  if (id) return id;
  const nid = subfolder_(VN_ROOT, PENDING_NAME);
  p.setProperty('PENDING_FOLDER_ID_VN', nid);
  return nid;
}
let VN_GAMES_ = null;
function vnGames_() { return VN_GAMES_ || (VN_GAMES_ = children_(VN_ROOT, true).filter(f => f.name !== PENDING_NAME)); }
// Thư mục game trên Drive VN theo tên game (tạo mới nếu chưa có)
function vnGameFolder_(game) {
  const k = gk_(game), f = vnGames_().find(x => gk_(x.name) === k);
  return f ? f.id : subfolder_(VN_ROOT, clean_(game, 80));
}

// ---------------------------------------------------------------- Drive Hàn (chỉ "VN 제작")
let KR_MAP_ = null;   // khoá game → {game, folderId (VN 제작), name}
function krMap_() {
  if (KR_MAP_) return KR_MAP_;
  const c = CacheService.getScriptCache(), hit = c.get('krmap');   // dò 200+ thư mục game mất thời gian → nhớ 6 giờ
  if (hit) { try { return (KR_MAP_ = JSON.parse(hit)); } catch (e) {} }
  KR_MAP_ = {};
  // Tìm thẳng mọi thư mục có chữ "VN" trên Drive Hàn (1–2 lần gọi), lọc đúng tên "VN 제작"/"VN제작",
  // rồi đi ngược lên tới thư mục game (con trực tiếp của KR_ROOT). Nhanh hơn nhiều so với mở từng game.
  const driveId = meta_(KR_ROOT).driveId, up = {};
  const parentOf = id => up[id] !== undefined ? up[id] : (up[id] = (meta_(id).parents || [])[0] || null);
  let token = '';
  do {
    const q = "mimeType='application/vnd.google-apps.folder' and trashed=false and name contains 'VN'";
    const r = drv_('get', '/files?q=' + encodeURIComponent(q) + '&corpora=drive&driveId=' + driveId +
      '&includeItemsFromAllDrives=true&pageSize=1000&fields=nextPageToken,files(id,name,parents)' + (token ? '&pageToken=' + token : ''));
    (r.files || []).filter(f => KR_TARGET_RE.test(f.name)).forEach(f => {
      let child = f.id, p = (f.parents || [])[0], guard = 0;
      while (p && p !== KR_ROOT && guard++ < 3) { child = p; p = parentOf(p); }
      if (p !== KR_ROOT || child === f.id) return;          // không nằm dưới thư mục game của Drive Hàn
      const game = meta_(child).name, k = gk_(game);
      if (k && !KR_MAP_[k]) KR_MAP_[k] = { game: game, folderId: f.id, name: f.name };
    });
    token = r.nextPageToken || '';
  } while (token);
  let over = {}; try { over = JSON.parse(prop_('GAME_MAP') || '{}'); } catch (e) {}
  Object.keys(over).forEach(name => { KR_MAP_[gk_(name)] = { game: name + ' (GAME_MAP)', folderId: over[name], name: '' }; });
  try { c.put('krmap', JSON.stringify(KR_MAP_), 21600); } catch (e) {}
  return KR_MAP_;
}
// Thư mục khổ bên trong "VN 제작" của game; kiểm tra lại: đúng Drive Hàn, đúng tên VN 제작 → mới trả về
function krSizeFolder_(game, w, h) {
  const t = krMap_()[gk_(game)];
  if (!t) return { err: 'no VN 제작 on Korea Drive' };
  const m = meta_(t.folderId), root = meta_(KR_ROOT);
  if (!KR_TARGET_RE.test(m.name)) return { err: 'target folder is not "VN 제작": ' + m.name };
  if (m.driveId !== root.driveId) return { err: 'target folder is not on the Korea Drive' };
  return { id: sizeFolder_(t.folderId, w, h), vn: t.folderId };
}
// Chép 1 file sang Drive Hàn (chỉ thêm, không ghi đè). Trả 'ok' / 'exists' / lý do lỗi.
function copyToKR_(fileId, name, game, w, h) {
  try {
    if (!w || !h) { const m = String(name).match(/(\d{3,4})x(\d{3,4})/); if (m) { w = +m[1]; h = +m[2]; } }
    if (!w || !h) { log_(name, game, 'skip: unknown size'); return 'unknown size'; }
    const t = krSizeFolder_(game, w, h);
    if (t.err) { log_(name, game, 'skip: ' + t.err); return t.err; }
    if (children_(t.id, false).some(x => x.name === name)) { log_(name, game, 'skip: already there', t.id); return 'exists'; }
    const c = drv_('post', '/files/' + fileId + '/copy', { name: name, parents: [t.id] });
    log_(name, game, 'copied', t.id);
    return 'ok:' + c.id;
  } catch (err) { const e = String(err.message || err).slice(0, 150); log_(name, game, 'error: ' + e); return e; }
}

// ---------------------------------------------------------------- Web app
function checkPw_(pw) {
  const cache = CacheService.getScriptCache(), fails = +(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) throw new Error('locked');
  const real = prop_('ADMIN_PASSWORD');
  if (!real || String(pw || '') !== real) { cache.put('fails', String(fails + 1), FAIL_WINDOW); throw new Error('password'); }
}
// GET ?action=list → danh sách đã nộp (không có link file); dashboard dùng để hiện trạng thái cho creator
function doGet(e) {
  try {
    return out_({ ok: true, rows: rows_().filter(r => r['Status'] !== 'uploading').map(pub_) });
  } catch (err) { return out_({ ok: false, error: String(err.message || err) }); }
}
function pub_(r) {
  return { id: r['ID'], time: r['Time'], creator: r['Creator'], game: r['Game'], task: r['Task'], number: r['Number'],
    lang: r['Lang'], w: r['Width'], h: r['Height'], dur: r['Duration'], name: r['Final name'], status: r['Status'],
    note: r['Note'], decided: r['Decided'] };
}
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const b = JSON.parse(e.postData.contents || '{}');
    lock.waitLock(20000);
    if (b.action === 'init') return out_(init_(b));
    if (b.action === 'done') return out_(done_(b));
    if (b.action === 'cancel') return out_(cancel_(b));
    checkPw_(b.pw);
    if (b.action === 'admin') return out_({ ok: true, rows: rows_().map(r => Object.assign(pub_(r), { fileId: r['File ID'], folderId: r['Folder ID'], orig: r['Original name'], bytes: r['Bytes'] })) });
    if (b.action === 'approve') return out_(approve_(b));
    if (b.action === 'reject') return out_(reject_(b));
    return out_({ ok: false, error: 'action' });
  } catch (err) {
    return out_({ ok: false, error: String(err.message || err) });
  } finally { try { lock.releaseLock(); } catch (x) {} }
}

// Cấp link tải lên tạm (resumable upload) vào thư mục chờ duyệt trên Drive VN. Trình duyệt tải file thẳng lên Drive.
function init_(b) {
  const pending = pendingId_();
  const origins = prop_('ALLOWED_ORIGINS').split(',').map(s => s.trim()).filter(Boolean);
  const origin = clean_(b.origin, 200);
  if (origins.length && origins.indexOf(origin) < 0) throw new Error('origin');
  const bytes = +b.bytes || 0, mime = clean_(b.mime, 100) || 'video/mp4';
  if (!/^video\//.test(mime)) throw new Error('not a video');
  if (!bytes || bytes > MAX_BYTES) throw new Error('size');
  const cache = CacheService.getScriptCache(), hour = +(cache.get('hour') || 0);
  if (hour >= MAX_PER_HOUR) throw new Error('busy');
  cache.put('hour', String(hour + 1), 3600);
  const creator = clean_(b.creator, 60), game = clean_(b.game, 80), name = clean_(b.name, 200);
  if (!creator || !game || !name) throw new Error('missing');
  const id = Utilities.getUuid().slice(0, 8);
  const r = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
    method: 'post', muteHttpExceptions: true, contentType: 'application/json; charset=UTF-8',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(bytes), Origin: origin },
    payload: JSON.stringify({ name: '[' + id + '] ' + name, parents: [pending], description: 'Creative Tracker submission ' + id })
  });
  const url = r.getHeaders()['Location'] || r.getHeaders()['location'];
  if (r.getResponseCode() >= 300 || !url) throw new Error('Drive ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  sheet_().appendRow([id, new Date(), creator, game, clean_(b.task, 200), clean_(b.number, 20), clean_(b.lang, 10),
    +b.w || '', +b.h || '', +b.dur || '', clean_(b.orig, 200), bytes, name, '', '', 'uploading', '', '', '']);
  return { ok: true, id: id, url: url };
}
// Trình duyệt báo đã tải xong → kiểm tra file nằm đúng thư mục chờ duyệt rồi chuyển sang "pending"
function done_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'uploading') return { ok: true };
  const f = drv_('get', '/files/' + encodeURIComponent(clean_(b.fileId, 80)) + '?fields=id,name,parents,size');
  if ((f.parents || []).indexOf(pendingId_()) < 0 || f.name.indexOf('[' + r['ID'] + ']') !== 0) throw new Error('file');
  set_(r.row, 'File ID', f.id); set_(r.row, 'Status', 'pending');
  return { ok: true };
}
function cancel_(b) {
  const r = find_(b.id); if (r && r['Status'] === 'uploading') set_(r.row, 'Status', 'failed');
  return { ok: true };
}
// Duyệt: đổi tên + chuyển vào thư mục game trên Drive VN (đúng khổ), rồi chép sang "VN 제작" bên Hàn
function approve_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'pending') throw new Error('status ' + r['Status']);
  const name = clean_(b.name || r['Final name'], 200), w = +r['Width'], h = +r['Height'];
  const game = clean_(b.folderId, 80) || vnGameFolder_(r['Game']);
  const target = sizeFolder_(game, w, h);
  if (meta_(target).driveId !== meta_(VN_ROOT).driveId) throw new Error('VN folder is not on the VN Drive');
  if (children_(target, false).some(x => x.name === name)) throw new Error('duplicate name');
  const f = drv_('get', '/files/' + r['File ID'] + '?fields=parents');
  drv_('patch', '/files/' + r['File ID'] + '?addParents=' + target + '&removeParents=' + (f.parents || []).join(','), { name: name, description: '' });
  set_(r.row, 'Final name', name); set_(r.row, 'Folder ID', game);
  set_(r.row, 'Status', 'approved'); set_(r.row, 'Decided', new Date());
  let kr = 'off';
  if (b.kr !== false) {
    kr = copyToKR_(r['File ID'], name, r['Game'], w, h);
    if (/^ok:/.test(kr)) { set_(r.row, 'KR file ID', kr.slice(3)); kr = 'ok'; }
    else if (kr === 'exists') kr = 'ok';
    else set_(r.row, 'Note', 'KR: ' + kr);
  }
  return { ok: true, kr: kr };
}
function reject_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'pending') throw new Error('status ' + r['Status']);
  if (r['File ID']) {
    const bin = subfolder_(pendingId_(), '_Rejected');
    drv_('patch', '/files/' + r['File ID'] + '?addParents=' + bin + '&removeParents=' + pendingId_(), {});
  }
  set_(r.row, 'Status', 'rejected'); set_(r.row, 'Note', clean_(b.note, 300)); set_(r.row, 'Decided', new Date());
  return { ok: true };
}

// ---------------------------------------------------------------- Đồng bộ Drive VN → Drive Hàn (VN 제작)
// Video MỚI (tạo sau lần chạy trước) ở bất kỳ đâu trong thư mục game trên Drive VN → chép sang "VN 제작"
// của cùng game bên Hàn, đúng thư mục khổ. Bỏ qua thư mục chờ duyệt, TEST, Please Delete.
function syncKR() {
  const props = PropertiesService.getScriptProperties();
  const started = new Date();
  const since = props.getProperty('SYNC_SINCE') || new Date(started.getTime() - 15 * 60000).toISOString();
  const root = meta_(VN_ROOT), pending = pendingId_(), cache = {};
  const folder = id => cache[id] || (cache[id] = (f => ({ name: f.name, parent: (f.parents || [])[0] }))(meta_(id)));
  let token = '', n = 0;
  do {
    const q = "mimeType contains 'video/' and trashed=false and createdTime > '" + since + "'";
    const res = drv_('get', '/files?q=' + encodeURIComponent(q) + '&corpora=drive&driveId=' + root.driveId +
      '&includeItemsFromAllDrives=true&pageSize=200&fields=nextPageToken,files(id,name,parents,videoMediaMetadata(width,height))' + (token ? '&pageToken=' + token : ''));
    (res.files || []).forEach(f => {
      const chain = []; let id = (f.parents || [])[0], guard = 0;
      while (id && id !== VN_ROOT && guard++ < 12) { const m = folder(id); chain.push({ id: id, name: m.name }); id = m.parent; }
      if (id !== VN_ROOT || !chain.length || chain.some(c => c.id === pending || SKIP_RE.test(c.name.trim()))) return;
      const game = chain[chain.length - 1].name;
      const v = f.videoMediaMetadata || {};
      copyToKR_(f.id, f.name, game, +v.width, +v.height); n++;
    });
    token = res.nextPageToken || '';
  } while (token && new Date() - started < 4.5 * 60000);   // dừng trước giới hạn 6 phút của Apps Script
  if (!token) props.setProperty('SYNC_SINCE', started.toISOString());
  console.log('syncKR: ' + n + ' new video(s) checked — see "Sync log"');
}
function installSyncTrigger() {
  removeSyncTrigger();
  if (!PropertiesService.getScriptProperties().getProperty('SYNC_SINCE'))
    PropertiesService.getScriptProperties().setProperty('SYNC_SINCE', new Date().toISOString());
  ScriptApp.newTrigger('syncKR').timeBased().everyMinutes(15).create();
}
function removeSyncTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncKR').forEach(t => ScriptApp.deleteTrigger(t));
}
// Ghi bảng ghép game Drive VN ↔ "VN 제작" bên Hàn vào tab "Game map" để anh kiểm tra trước khi bật đồng bộ
function showGameMap() {
  CacheService.getScriptCache().remove('krmap'); KR_MAP_ = null;   // dò lại từ đầu
  const sh = tab_('Game map', ['Game (Drive VN)', 'Game (Drive Hàn)', 'Thư mục đích bên Hàn', 'Link']);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 4).clearContent();
  const map = krMap_();
  const rows = vnGames_().map(g => { const t = map[gk_(g.name)];
    return [g.name, t ? t.game : '', t ? (t.name || 'VN 제작') : 'KHÔNG CÓ VN 제작 — sẽ không chép', t ? 'https://drive.google.com/drive/folders/' + t.folderId : '']; });
  if (rows.length) sh.getRange(2, 1, rows.length, 4).setValues(rows);
  else sh.getRange(2, 1, 1, 4).setValues([['(không đọc được thư mục game nào trên Drive VN — kiểm tra quyền truy cập Drive VN)', '', '', '']]);
  sh.getRange(1, 6).setValue('Cập nhật: ' + new Date().toLocaleString() + ' · Drive VN: ' + rows.length + ' game · khớp VN 제작: ' + rows.filter(r => r[3]).length);
  console.log('Game map: ' + rows.length + ' game trên Drive VN, ' + rows.filter(r => r[3]).length + ' game khớp "VN 제작" bên Hàn, ' + Object.keys(map).length + ' game bên Hàn có VN 제작');
  pendingId_();
}
// Chạy hàm này (chọn "setup" ở ô chọn hàm cạnh nút Debug → Run). Xong sẽ in link Sheet ở Execution log.
function setup() { sheet_(); showGameMap(); console.log('Mở Sheet → tab "Game map": ' + ss_().getUrl()); }
