/**
 * Creative Tracker — API cho tab "Nộp video" trên dashboard.
 *
 * Creator nộp video trên dashboard (không cần đăng nhập Google): chọn tên + game, kéo thả file.
 * Dashboard tự đọc khổ + thời lượng, gán số creative theo task Notion và đặt tên chuẩn.
 * File được tải thẳng lên một thư mục "chờ duyệt" trên Drive (qua link tải lên tạm do script này cấp,
 * file không đi qua máy chủ Apps Script nên không giới hạn 50 MB).
 * Admin (anh) duyệt trên dashboard bằng mật khẩu → script đổi tên file và chuyển vào thư mục VN của game,
 * đúng thư mục khổ (1.16x9 / 2.9x16 / 3.1x1), và chép thêm 1 bản vào thư mục Drive Hàn của game
 * (thư mục "영상" cạnh thư mục VN, đúng thư mục khổ 16x9 / 1x1 / 9x16). Từ chối → file chuyển vào thư mục _Rejected, kèm lý do.
 *
 * Cài 1 lần:
 *  1. Tạo Google Sheet mới tên "Creative Tracker — Submissions" (để trống) → Extensions → Apps Script
 *     → xoá code mẫu, dán toàn bộ file này → Save.
 *  2. Thư mục chờ duyệt "_Nộp video (chờ duyệt)" đã tạo sẵn (cùng shared drive với các thư mục game),
 *     ID ghi trong DEFAULTS bên dưới — không cần làm gì.
 *  3. Project Settings (bánh răng) → Script properties → Add script property:
 *       ADMIN_PASSWORD   = mật khẩu admin anh chọn   (bắt buộc)
 *     Thư mục chờ duyệt và trang dashboard đã ghi sẵn trong DEFAULTS bên dưới; chỉ cần thêm
 *     PENDING_FOLDER_ID / ALLOWED_ORIGINS vào Script properties nếu muốn đổi.
 *  4. Deploy → New deployment → Web app · Execute as: Me · Who has access: Anyone → Deploy → cho phép quyền.
 *  5. Copy "Web app URL" (…/exec) gửi Claude để gắn vào dashboard (hằng SUB_API trong index.html).
 *  Sửa code sau này: Deploy → Manage deployments → Edit → Version: New version → Deploy (giữ nguyên URL).
 *
 * Mọi file tải lên đều nằm ở thư mục chờ duyệt cho tới khi admin duyệt — người ngoài có link cũng
 * không đưa được file vào thư mục game.
 */
const HEAD = ['ID', 'Time', 'Creator', 'Game', 'Task', 'Number', 'Lang', 'Width', 'Height', 'Duration',
  'Original name', 'Bytes', 'Final name', 'Folder ID', 'File ID', 'Status', 'Note', 'Decided', 'KR file ID'];
const MAX_BYTES = 2 * 1024 * 1024 * 1024;   // tối đa 2 GB mỗi file
const MAX_PER_HOUR = 300;                    // chặn spam: tối đa số file nhận mỗi giờ
const MAX_FAILS = 8, FAIL_WINDOW = 600;      // sai mật khẩu quá 8 lần / 10 phút thì khoá tạm
const DRIVE = 'https://www.googleapis.com/drive/v3';

// Giá trị mặc định khi chưa nhập trong Script properties (mật khẩu thì bắt buộc nhập, không để ở đây)
const DEFAULTS = {
  PENDING_FOLDER_ID: '1ZLMU0ul4L1AHqAarlC2v5sFWayvgZaQQ',   // "_Nộp video (chờ duyệt)" trong shared drive của các thư mục game
  ALLOWED_ORIGINS: 'https://scvn-aaron.github.io'
};
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k) || DEFAULTS[k] || ''; }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function sheet_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  if (sh.getLastRow() === 0) { sh.appendRow(HEAD); sh.setFrozenRows(1); }
  return sh;
}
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

// Drive REST (hỗ trợ shared drive)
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
  return drv_('get', '/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)&pageSize=200&includeItemsFromAllDrives=true&corpora=allDrives').files || [];
}
function subfolder_(parent, name) {
  const f = children_(parent, true).find(x => x.name === name);
  if (f) return f.id;
  return drv_('post', '/files', { name: name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }).id;
}
// Thư mục khổ trong thư mục VN: 16x9 / 9x16 / 1x1 (nhận cả "1.16x9", "16:9", "16x9"…); chưa có thì tạo "1.16x9"…
// plain = true (Drive Hàn): tạo thư mục tên "16x9" / "9x16" / "1x1"
function sizeFolder_(vn, w, h, plain) {
  const key = w > h ? '16x9' : h > w ? '9x16' : '1x1';
  const make = plain ? key : { '16x9': '1.16x9', '9x16': '2.9x16', '1x1': '3.1x1' }[key];
  const f = children_(vn, true).find(x => x.name.replace(/:/g, 'x').replace(/^\s*\d+\.\s*/, '').trim() === key);
  return f ? f.id : subfolder_(vn, make);
}
// Thư mục Drive Hàn của game: thư mục "영상" nằm cạnh thư mục VN (cùng thư mục game); không có thì null
function krFolder_(vn) {
  const game = (drv_('get', '/files/' + vn + '?fields=parents').parents || [])[0];
  if (!game) return null;
  const f = children_(game, true).find(x => /영상/.test(x.name) && !/VN|베트남|제작/i.test(x.name));
  return f ? f.id : null;
}

function checkPw_(pw) {
  const cache = CacheService.getScriptCache(), fails = +(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) throw new Error('locked');
  const real = prop_('ADMIN_PASSWORD');
  if (!real || String(pw || '') !== real) { cache.put('fails', String(fails + 1), FAIL_WINDOW); throw new Error('password'); }
}
const clean_ = (v, n) => String(v == null ? '' : v).replace(/[\r\n\t]/g, ' ').trim().slice(0, n || 200);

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

// Cấp link tải lên tạm (resumable upload) vào thư mục chờ duyệt. Trình duyệt tải file thẳng lên Drive.
function init_(b) {
  const pending = prop_('PENDING_FOLDER_ID');
  if (!pending) throw new Error('PENDING_FOLDER_ID chưa cài');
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
    +b.w || '', +b.h || '', +b.dur || '', clean_(b.orig, 200), bytes, name, clean_(b.folderId, 80), '', 'uploading', '', '']);
  return { ok: true, id: id, url: url };
}

// Trình duyệt báo đã tải xong → kiểm tra file nằm đúng thư mục chờ duyệt rồi chuyển sang "pending"
function done_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'uploading') return { ok: true };
  const f = drv_('get', '/files/' + encodeURIComponent(clean_(b.fileId, 80)) + '?fields=id,name,parents,size');
  if ((f.parents || []).indexOf(prop_('PENDING_FOLDER_ID')) < 0 || f.name.indexOf('[' + r['ID'] + ']') !== 0) throw new Error('file');
  set_(r.row, 'File ID', f.id); set_(r.row, 'Status', 'pending');
  return { ok: true };
}
function cancel_(b) {
  const r = find_(b.id); if (r && r['Status'] === 'uploading') set_(r.row, 'Status', 'failed');
  return { ok: true };
}

function approve_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'pending') throw new Error('status ' + r['Status']);
  const name = clean_(b.name || r['Final name'], 200), vn = clean_(b.folderId || r['Folder ID'], 80);
  if (!vn) throw new Error('folder');
  const target = sizeFolder_(vn, +r['Width'], +r['Height']);
  if (children_(target, false).some(x => x.name === name)) throw new Error('duplicate name');
  const f = drv_('get', '/files/' + r['File ID'] + '?fields=parents');
  drv_('patch', '/files/' + r['File ID'] + '?addParents=' + target + '&removeParents=' + (f.parents || []).join(','), { name: name, description: '' });
  set_(r.row, 'Final name', name); set_(r.row, 'Folder ID', vn);
  set_(r.row, 'Status', 'approved'); set_(r.row, 'Decided', new Date());
  // Chép 1 bản sang Drive Hàn (shared drive không cho 1 file nằm 2 thư mục nên phải chép)
  let kr = '';
  if (b.kr !== false) {
    try {
      const krRoot = krFolder_(vn);
      if (!krRoot) kr = 'no KR folder';
      else {
        const krDir = sizeFolder_(krRoot, +r['Width'], +r['Height'], true);
        if (children_(krDir, false).some(x => x.name === name)) kr = 'KR: duplicate name';
        else { const c = drv_('post', '/files/' + r['File ID'] + '/copy', { name: name, parents: [krDir] }); set_(r.row, 'KR file ID', c.id); kr = 'ok'; }
      }
    } catch (err) { kr = 'KR: ' + String(err.message || err).slice(0, 150); }
    if (kr !== 'ok') set_(r.row, 'Note', kr);
  }
  return { ok: true, kr: kr };
}

function reject_(b) {
  const r = find_(b.id); if (!r) throw new Error('not found');
  if (r['Status'] !== 'pending') throw new Error('status ' + r['Status']);
  if (r['File ID']) {
    const bin = subfolder_(prop_('PENDING_FOLDER_ID'), '_Rejected');
    drv_('patch', '/files/' + r['File ID'] + '?addParents=' + bin + '&removeParents=' + prop_('PENDING_FOLDER_ID'), {});
  }
  set_(r.row, 'Status', 'rejected'); set_(r.row, 'Note', clean_(b.note, 300)); set_(r.row, 'Decided', new Date());
  return { ok: true };
}

// Chạy tay 1 lần trong editor (Run → authorize) để cấp quyền Drive + Sheet trước khi Deploy
function setup() {
  sheet_();
  DriveApp.getFolderById(prop_('PENDING_FOLDER_ID')).getName();
}

/* ======================================================================================
 * Đồng bộ Drive VN → Drive Hàn (tự động, không cần tool Nộp video)
 * Mỗi lần chạy: tìm video MỚI (tạo sau lần chạy trước) nằm trong thư mục VN của bất kỳ game nào
 * (VN 제작 / VN제작 / VN영상 / UA Creative_VN, ở mọi tầng con, trừ TEST / Please Delete),
 * rồi chép sang thư mục "영상" của cùng game, đúng thư mục khổ 16x9 / 1x1 / 9x16 (chưa có thì tạo).
 * File trùng tên bên Hàn thì bỏ qua (nên chạy nhiều lần cũng không chép đôi).
 *
 * Cài: chạy hàm installSyncTrigger() 1 lần trong editor → tự chạy syncKR() mỗi 15 phút.
 *      Chỉ chép video tạo từ lúc cài trở đi (không chép lại toàn bộ lịch sử).
 *      Muốn chép bù từ một ngày cụ thể: Script properties → SYNC_SINCE = 2026-12-01T00:00:00Z rồi chạy syncKR().
 *      Tắt: chạy removeSyncTrigger().
 * ====================================================================================== */
const ROOT_FOLDER_ID = '1HD_G0IuI2ZySmDJ5YgbfsqqblnxKAvyi';   // thư mục chứa các thư mục game
const VN_RE = /^\s*(\d+\.\s*)?(VN\s*제작|VN\s*영상|UA Creative_VN)\s*$/i;
const SKIP_RE = /^(TEST|Please Delete)$/i;

function syncKR() {
  const props = PropertiesService.getScriptProperties();
  const started = new Date();
  const since = props.getProperty('SYNC_SINCE') || new Date(started.getTime() - 15 * 60000).toISOString();
  const root = drv_('get', '/files/' + ROOT_FOLDER_ID + '?fields=id,driveId');
  const meta = {};   // cache thư mục: id → {name, parent}
  const folder = id => meta[id] || (meta[id] = (f => ({ name: f.name, parent: (f.parents || [])[0] }))(drv_('get', '/files/' + id + '?fields=name,parents')));
  const pending = prop_('PENDING_FOLDER_ID');
  let token = '', copied = 0, skipped = 0, errors = [];
  do {
    const q = "mimeType contains 'video/' and trashed=false and createdTime > '" + since + "'";
    const res = drv_('get', '/files?q=' + encodeURIComponent(q) + '&corpora=drive&driveId=' + root.driveId +
      '&includeItemsFromAllDrives=true&pageSize=200&fields=nextPageToken,files(id,name,parents,videoMediaMetadata(width,height))' + (token ? '&pageToken=' + token : ''));
    (res.files || []).forEach(f => {
      try {
        // đi ngược lên: size folder → … → VN → game → ROOT
        const chain = []; let id = (f.parents || [])[0], guard = 0;
        while (id && id !== ROOT_FOLDER_ID && guard++ < 12) { const m = folder(id); chain.push({ id: id, name: m.name }); id = m.parent; }
        if (id !== ROOT_FOLDER_ID || chain.some(c => c.id === pending || SKIP_RE.test(c.name.trim()))) return;
        const vnAt = chain.findIndex(c => VN_RE.test(c.name));
        if (vnAt < 0) return;                                   // không nằm trong thư mục VN
        const game = chain[chain.length - 1].id;
        const kr = children_(game, true).find(x => /영상/.test(x.name) && !/VN|베트남|제작/i.test(x.name));
        if (!kr) { skipped++; return; }
        let w = +(f.videoMediaMetadata || {}).width, h = +(f.videoMediaMetadata || {}).height;
        if (!w || !h) { const m = f.name.match(/(\d{3,4})x(\d{3,4})/); if (m) { w = +m[1]; h = +m[2]; } }
        if (!w || !h) { skipped++; return; }
        const dir = sizeFolder_(kr.id, w, h, true);
        if (children_(dir, false).some(x => x.name === f.name)) { skipped++; return; }
        drv_('post', '/files/' + f.id + '/copy', { name: f.name, parents: [dir] });
        copied++;
      } catch (err) { errors.push(f.name + ': ' + String(err.message || err).slice(0, 120)); }
    });
    token = res.nextPageToken || '';
  } while (token && new Date() - started < 4.5 * 60000);   // dừng trước giới hạn 6 phút của Apps Script
  if (!token) props.setProperty('SYNC_SINCE', started.toISOString());   // lần sau chỉ xét file mới hơn
  console.log('syncKR: copied ' + copied + ', skipped ' + skipped + (errors.length ? ', errors: ' + errors.join(' | ') : ''));
  return { copied: copied, skipped: skipped, errors: errors };
}
function installSyncTrigger() {
  removeSyncTrigger();
  if (!prop_('SYNC_SINCE')) PropertiesService.getScriptProperties().setProperty('SYNC_SINCE', new Date().toISOString());
  ScriptApp.newTrigger('syncKR').timeBased().everyMinutes(15).create();
}
function removeSyncTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncKR').forEach(t => ScriptApp.deleteTrigger(t));
}
