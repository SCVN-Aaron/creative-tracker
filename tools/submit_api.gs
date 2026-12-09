/**
 * Creative Tracker — API cho tab "Nộp video" trên dashboard.
 *
 * LUỒNG (đơn giản):
 *  1. Creator nộp trên dashboard (không cần đăng nhập Google) → file vào thư mục tạm
 *     "_Nộp video (chờ duyệt)" trên Drive VN (script tự tạo).
 *  2. Admin bấm "Duyệt video" trên dashboard → Duyệt:
 *       - Drive VN : đổi tên chuẩn, chuyển vào thư mục game, đúng thư mục khổ (1.16x9 / 2.9x16 / 3.1x1).
 *       - Drive Hàn: chép 1 bản vào thư mục "VN 제작" của game (đúng thư mục khổ).
 *         CHỈ ghi vào thư mục tên "VN 제작"/"VN제작"; không sửa / xoá / di chuyển gì khác bên Hàn.
 *     Từ chối → file chuyển vào _Nộp video (chờ duyệt)/_Rejected, kèm lý do.
 *  Nộp lại cùng số + cùng khổ: bản chờ duyệt cũ tự chuyển "replaced"; khi duyệt, file cũ cùng số + khổ trong
 *  thư mục đích (Drive VN, và thư mục khổ trong "VN 제작" bên Hàn) được bỏ vào thùng rác (khôi phục được 30 ngày)
 *  rồi thay bằng bản mới.
 *
 * CÀI 1 LẦN:
 *  1. Dán toàn bộ file này vào Code.gs → Save.
 *  2. Project Settings → Script properties: ADMIN_PASSWORD = mật khẩu admin.
 *  3. Chọn hàm "setup" → Run → Allow (chỉ để cấp quyền, chạy vài giây).
 *  4. Deploy → Manage deployments → Edit → Version: New version → Deploy (giữ nguyên link /exec).
 */
const VN_ROOT = '19rcLTcHoOOsAUPHcdEkFSw8cvzDc_vMd';   // Drive VN: thư mục chứa các game
const KR_ROOT = '1HD_G0IuI2ZySmDJ5YgbfsqqblnxKAvyi';   // Drive Hàn: thư mục chứa các game
const KR_TARGET_RE = /^\s*(\d+\.\s*)?VN\s*제작\s*$/;    // chỉ ghi vào thư mục tên này bên Drive Hàn
const SKIP_RE = /^(TEST|Please Delete|_Rejected)$/i;
const PENDING_NAME = '_Nộp video (chờ duyệt)';
const HEAD = ['ID', 'Time', 'Creator', 'Game', 'Task', 'Number', 'Lang', 'Width', 'Height', 'Duration',
  'Original name', 'Bytes', 'Final name', 'Folder ID', 'File ID', 'Status', 'Note', 'Decided', 'KR file ID',
  'Concept Name', 'Concept Media', 'Script'];   // 3 cột cuối: thông tin ghi Crebo/Slack theo creative
const MAX_BYTES = 100 * 1024 * 1024;   // tối đa 100 MB mỗi file (dashboard cũng chặn)
const SIZES = ['1920x1080', '1080x1080', '1080x1920'], MAX_SEC = 60;   // khổ chuẩn, tối đa 1 phút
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
  else if (sh.getLastColumn() < head.length) sh.getRange(1, 1, 1, head.length).setValues([head]);   // thêm tiêu đề cột mới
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
// Chỉ có getRootFolder thì Google chỉ cấp quyền Drive "chỉ đọc" → ghi bị 403. Hàm dưới (KHÔNG BAO GIỜ chạy)
// có lệnh tạo thư mục để Google cấp quyền Drive đầy đủ (đọc + ghi).
function driveWriteScope_() { if (false) DriveApp.createFolder('never'); }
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
// Chỉ tìm (không tạo) thư mục khổ — dùng khi kiểm tra trước
function findSizeFolder_(parent, w, h) {
  const key = orient_(w, h), f = children_(parent, true).find(x => sizeKey_(x.name) === key);
  return f ? f.id : '';
}
function sizeFolder_(parent, w, h) {
  const key = orient_(w, h);
  const f = children_(parent, true).find(x => sizeKey_(x.name) === key);
  return f ? f.id : subfolder_(parent, { '16x9': '1.16x9', '9x16': '2.9x16', '1x1': '3.1x1' }[key]);
}

// File cùng creative (cùng số video9xxxx + cùng kích thước WxH) trong 1 thư mục → để thay bằng bản mới
function sameCreative_(folder, name, exceptId) {
  const n = (String(name).match(/^video(\d+)_/) || [])[1], sz = (String(name).match(/(\d{3,4}x\d{3,4})/) || [])[1];
  if (!n || !sz) return children_(folder, false).filter(x => x.name === name && x.id !== exceptId);
  return children_(folder, false).filter(x => x.id !== exceptId && (x.name === name ||
    ((x.name.match(/^video(\d+)_/) || [])[1] === n && (x.name.match(/(\d{3,4}x\d{3,4})/) || [])[1] === sz)));
}
// Bỏ file cũ vào thùng rác (không xoá vĩnh viễn — khôi phục được trong 30 ngày)
const trash_ = id => drv_('patch', '/files/' + id, { trashed: true });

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
// Thư mục khổ bên trong "VN 제작" (ID do dashboard gửi, lấy từ bản quét Drive). Kiểm tra trước khi ghi:
// đúng tên "VN 제작"/"VN제작" và đúng nằm trên Drive Hàn — sai thì không ghi gì.
function krSizeFolder_(krFolderId, w, h) {
  if (!krFolderId) return { err: 'no VN 제작 folder for this game' };
  const m = meta_(krFolderId), root = meta_(KR_ROOT);
  if (!KR_TARGET_RE.test(m.name)) return { err: 'folder is "' + m.name + '", not "VN 제작" — skipped' };
  if (m.driveId !== root.driveId) return { err: 'folder is not on the Korea Drive — skipped' };
  return { id: sizeFolder_(krFolderId, w, h) };
}
// Chép 1 file sang Drive Hàn (chỉ thêm, không ghi đè). Trả 'ok' / 'exists' / lý do lỗi.
function copyToKR_(fileId, name, krFolderId, w, h, game, replace) {
  try {
    if (!w || !h) { const m = String(name).match(/(\d{3,4})x(\d{3,4})/); if (m) { w = +m[1]; h = +m[2]; } }
    if (!w || !h) { log_(name, game, 'skip: unknown size'); return 'unknown size'; }
    const t = krSizeFolder_(krFolderId, w, h);
    if (t.err) { log_(name, game, 'skip: ' + t.err); return t.err; }
    // bản cũ cùng số + cùng khổ trong đúng thư mục khổ của "VN 제작" → bỏ vào thùng rác rồi chép bản mới
    const old = sameCreative_(t.id, name);
    if (old.length && replace === false) { log_(name, game, 'skip: same creative exists (' + old.map(x => x.name).join(', ') + ')', t.id); return 'trùng: ' + old.map(x => x.name).join(', '); }
    old.forEach(x => trash_(x.id));
    const c = drv_('post', '/files/' + fileId + '/copy', { name: name, parents: [t.id] });
    log_(name, game, old.length ? 'replaced ' + old.map(x => x.name).join(', ') : 'copied', t.id);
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
    // ?action=diag → kiểm tra quyền: script đang chạy với quyền Drive gì (không lộ mật khẩu / token)
    // ?action=vns → lịch phân bổ VN (admin sửa trên dashboard), lưu ở Script property VN_SCHEDULE
    if (e && e.parameter && e.parameter.action === 'vns') {
      const raw = PropertiesService.getScriptProperties().getProperty('VN_SCHEDULE');
      return out_({ ok: true, data: raw ? JSON.parse(raw) : null });
    }
    if (e && e.parameter && e.parameter.action === 'diag') {
      const info = JSON.parse(UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + ScriptApp.getOAuthToken(), { muteHttpExceptions: true }).getContentText() || '{}');
      const scopes = String(info.scope || '').split(' ');
      return out_({ ok: true, version: 'submit_api 2026-12-09i', driveFull: scopes.indexOf('https://www.googleapis.com/auth/drive') >= 0, scopes: scopes });
    }
    return out_({ ok: true, rows: rows_().filter(r => r['Status'] !== 'uploading').map(pub_) });
  } catch (err) { return out_({ ok: false, error: String(err.message || err) }); }
}
function pub_(r) {
  return { id: r['ID'], time: r['Time'], creator: r['Creator'], game: r['Game'], task: r['Task'], number: r['Number'],
    lang: r['Lang'], w: r['Width'], h: r['Height'], dur: r['Duration'], name: r['Final name'], status: r['Status'],
    note: r['Note'], decided: r['Decided'] };
}
// Không khoá cả request (duyệt / chép video lớn mất thời gian → các request khác chờ khoá quá lâu và lỗi).
// Chỉ khoá đúng lúc thêm dòng / nhận duyệt 1 dòng (withLock_), phần làm việc với Drive chạy ngoài khoá.
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function doPost(e) {
  try {
    const b = JSON.parse(e.postData.contents || '{}');
    if (b.action === 'init') return out_(init_(b));
    if (b.action === 'done') return out_(done_(b));
    if (b.action === 'cancel') return out_(cancel_(b));
    checkPw_(b.pw);
    if (b.action === 'admin') return out_({ ok: true, rows: rows_().map(r => Object.assign(pub_(r), { fileId: r['File ID'], folderId: r['Folder ID'], orig: r['Original name'], bytes: r['Bytes'] })) });
    if (b.action === 'approve') return out_(approve_(b));
    if (b.action === 'check') return out_(check_(b));
    if (b.action === 'vnsSave') {
      const d = b.data || {}, raw = JSON.stringify(d);
      if (!Array.isArray(d.weeks) || !Array.isArray(d.rows) || !d.quota) throw new Error('bad schedule');
      if (raw.length > 8500) throw new Error('schedule too large');
      PropertiesService.getScriptProperties().setProperty('VN_SCHEDULE', raw);
      return out_({ ok: true });
    }
    if (b.action === 'reject') return out_(reject_(b));
    return out_({ ok: false, error: 'action' });
  } catch (err) {
    return out_({ ok: false, error: String(err.message || err) });
  }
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
  if (SIZES.indexOf((+b.w) + 'x' + (+b.h)) < 0) throw new Error('wrong size ' + (+b.w) + 'x' + (+b.h));
  if (+b.dur > MAX_SEC) throw new Error('too long ' + (+b.dur) + 's');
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
  withLock_(() => sheet_().appendRow([id, new Date(), creator, game, clean_(b.task, 200), clean_(b.number, 20), clean_(b.lang, 10),
    +b.w || '', +b.h || '', +b.dur || '', clean_(b.orig, 200), bytes, name, '', '', 'uploading', '', '', '',
    clean_(b.concept, 120), clean_(b.media, 300), String(b.script == null ? '' : b.script).replace(/\t/g, ' ').trim().slice(0, 3000)]));
  return { ok: true, id: id, url: url };
}
// Trình duyệt báo đã tải xong → kiểm tra file nằm đúng thư mục chờ duyệt rồi chuyển sang "pending"
function done_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'uploading') return { ok: true };
  const f = drv_('get', '/files/' + encodeURIComponent(clean_(b.fileId, 80)) + '?fields=id,name,parents,size');
  if ((f.parents || []).indexOf(pendingId_()) < 0 || f.name.indexOf('[' + r['ID'] + ']') !== 0) throw new Error('file');
  set_(r.row, 'File ID', f.id); set_(r.row, 'Status', 'pending');
  // Bản nộp lại (cùng game + số + khổ) → bản cũ đang chờ duyệt chuyển sang "replaced", file cũ vào _Rejected
  rows_().filter(x => x['ID'] !== r['ID'] && x['Status'] === 'pending' && x['Game'] === r['Game'] && +x['Number'] === +r['Number'] &&
    +x['Width'] === +r['Width'] && +x['Height'] === +r['Height']).forEach(x => {
    try { if (x['File ID']) drv_('patch', '/files/' + x['File ID'] + '?addParents=' + subfolder_(pendingId_(), '_Rejected') + '&removeParents=' + pendingId_(), {}); } catch (e) {}
    set_(x.row, 'Status', 'replaced'); set_(x.row, 'Note', 'thay bằng bản nộp mới ' + r['ID']); set_(x.row, 'Decided', new Date());
  });
  return { ok: true };
}
function cancel_(b) {
  const r = find_(b.id); if (r && r['Status'] === 'uploading') set_(r.row, 'Status', 'failed');
  return { ok: true };
}
// Duyệt: đổi tên + chuyển vào thư mục game trên Drive VN (đúng khổ), rồi chép sang "VN 제작" bên Hàn
function approve_(b) {
  // Nhận duyệt dòng này (trong khoá, rất nhanh): pending → approving. Đang có người duyệt (< 5 phút) thì báo bận.
  const r = withLock_(() => {
    const x = find_(b.id); if (!x) throw new Error('not found');
    const busy = x['Status'] === 'approving' && Date.now() - new Date(x['Decided']).getTime() < 5 * 60000;
    if (x['Status'] !== 'pending' && !(x['Status'] === 'approving' && !busy)) throw new Error(busy ? 'đang được duyệt, đợi vài giây rồi tải lại' : 'status ' + x['Status']);
    set_(x.row, 'Status', 'approving'); set_(x.row, 'Decided', new Date());
    return x;
  });
  try { return approveWork_(b, r); }
  catch (err) { set_(r.row, 'Status', 'pending'); throw err; }   // lỗi → trả lại "chờ duyệt" để duyệt lại được
}
function approveWork_(b, r) {
  const name = clean_(b.name || r['Final name'], 200), w = +r['Width'], h = +r['Height'];
  const game = clean_(b.folderId, 80) || vnGameFolder_(r['Game']);
  const target = sizeFolder_(game, w, h);
  if (meta_(target).driveId !== meta_(VN_ROOT).driveId) throw new Error('VN folder is not on the VN Drive');
  const old = sameCreative_(target, name, r['File ID']);   // bản cũ cùng số + cùng khổ → thay bằng bản mới
  if (old.length && b.replace === false) throw new Error('trùng tên trên Drive VN: ' + old.map(x => x.name).join(', ') + ' — đổi tên hoặc tick "thay bản cũ"');
  old.forEach(x => trash_(x.id));
  if (old.length) set_(r.row, 'Note', 'đã thay bản cũ: ' + old.map(x => x.name).join(', '));
  const num = (name.match(/^video(\d+)_/) || [])[1]; if (num) set_(r.row, 'Number', num);
  const f = drv_('get', '/files/' + r['File ID'] + '?fields=parents');
  drv_('patch', '/files/' + r['File ID'] + '?addParents=' + target + '&removeParents=' + (f.parents || []).join(','), { name: name, description: '' });
  set_(r.row, 'Final name', name); set_(r.row, 'Folder ID', game);
  set_(r.row, 'Status', 'approved'); set_(r.row, 'Decided', new Date());
  let kr = 'off';
  if (b.kr !== false) {
    kr = copyToKR_(r['File ID'], name, clean_(b.krFolderId, 80), w, h, r['Game'], b.replace);
    if (/^ok:/.test(kr)) { set_(r.row, 'KR file ID', kr.slice(3)); kr = 'ok'; }
    else if (kr === 'exists') kr = 'ok';
    else set_(r.row, 'Note', 'KR: ' + kr);
  }
  return { ok: true, kr: kr };
}
// Kiểm tra 1 lượt trước khi duyệt (không ghi gì): mỗi video sẽ vào đâu, có trùng (cùng số + cùng khổ) với file nào
// đang có ở Drive VN / "VN 제작" bên Hàn không. items: [{id, name, folderId, krFolderId, kr}]
function check_(b) {
  const want = {}; (b.items || []).forEach(x => { want[String(x.id)] = x; });
  const link = x => ({ name: x.name, url: 'https://drive.google.com/file/d/' + x.id + '/view' });
  const out = rows_().filter(r => want[r['ID']] && (r['Status'] === 'pending' || r['Status'] === 'approving')).map(r => {
    const it = want[r['ID']], name = clean_(it.name || r['Final name'], 200), w = +r['Width'], h = +r['Height'];
    const res = { id: r['ID'], name: name, vn: [], kr: [], krErr: '', vnNote: '' };
    try {
      if (!/^video\d+_/.test(name)) res.vnNote = 'tên không bắt đầu bằng video<số>_';
      let game = clean_(it.folderId, 80);
      if (!game) { const g = vnGames_().find(x => gk_(x.name) === gk_(r['Game'])); game = g ? g.id : ''; if (!g) res.vnNote = 'chưa có thư mục game trên Drive VN — sẽ tạo mới'; }
      const dir = game && findSizeFolder_(game, w, h);
      if (dir) res.vn = sameCreative_(dir, name, r['File ID']).map(link);
      if (it.kr !== false) {
        const kid = clean_(it.krFolderId, 80);
        if (!kid) res.krErr = 'không có thư mục VN 제작 cho game này';
        else {
          const m = meta_(kid);
          if (!KR_TARGET_RE.test(m.name)) res.krErr = 'thư mục tên "' + m.name + '", không phải VN 제작';
          else { const kd = findSizeFolder_(kid, w, h); if (kd) res.kr = sameCreative_(kd, name).map(link); }
        }
      }
    } catch (err) { res.krErr = String(err.message || err).slice(0, 150); }
    return res;
  });
  return { ok: true, rows: out };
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

// Chạy 1 lần (chọn "setup" → Run → Allow): chỉ cấp quyền Drive + Sheet, tạo thư mục tạm. Vài giây là xong.
function setup() {
  sheet_(); driveScope_(); pendingId_();
  console.log('OK — thư mục tạm: https://drive.google.com/drive/folders/' + pendingId_() + ' · Sheet: ' + ss_().getUrl());
}
