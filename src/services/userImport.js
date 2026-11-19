const zlib = require('zlib');
const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { normalizeLevel, accessChangeError, canEditUser, can } = require('../config/accessPolicy');

/**
 * Bulk user import (User Management → Import users): reads a CSV or Excel (.xlsx) sheet, checks
 * every row against the rules and the existing users, and creates or updates the users.
 *
 * Rows are matched to existing users by Employee ID or email: a match is updated, the rest are
 * created. New users get the password from their row's Password column, or the initial password
 * the administrator enters in the import dialog. Existing users' passwords are never changed.
 */

const MAX_ROWS = 1000;
const SALT_ROUNDS = 12;
const MIN_PASSWORD = 8;
const EMAIL_RE = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9._@-]{3,100}$/;

// Column -> field. Headers are matched without case, spaces or punctuation ("Date of Joining",
// "DOJ", "Join date" all work).
const HEADERS = {
  employee_id: ['employeeid', 'empid', 'employeeno', 'employeenumber', 'employeecode', 'empcode', 'staffid'],
  full_name: ['fullname', 'name', 'employeename'],
  email: ['email', 'emailaddress', 'emailid', 'mail', 'workemail'],
  username: ['username', 'loginname', 'login', 'userid'],
  department: ['department', 'dept', 'team'],
  join_date: ['dateofjoining', 'doj', 'joindate', 'joiningdate', 'dateofjoin', 'datejoined'],
  phone_number: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contactnumber'],
  role: ['role', 'jobtitle', 'designation', 'title', 'jobrole'],
  location: ['location', 'office', 'city'],
  manager_email: ['manageremail', 'reportingmanageremail', 'manageremailaddress'],
  access_level: ['accesslevel', 'access', 'permissionlevel'],
  password: ['password', 'initialpassword', 'temporarypassword'],
};
const REQUIRED = ['employee_id', 'full_name', 'email'];
const LABELS = {
  employee_id: 'Employee ID', full_name: 'Full Name', email: 'Email', username: 'Username', department: 'Department',
  join_date: 'Date of Joining', phone_number: 'Phone', role: 'Job Title', location: 'Location',
  manager_email: 'Manager Email', access_level: 'Access Level', password: 'Password',
};
const TEMPLATE_COLUMNS = ['Employee ID', 'Full Name', 'Email', 'Username', 'Department', 'Date of Joining', 'Phone', 'Job Title', 'Location', 'Manager Email', 'Access Level', 'Password'];
const TEMPLATE_SAMPLE = [
  ['EMP1001', 'Priya Raman', 'priya.raman@example.com', 'priya.raman', 'UI/UX', '2024-04-01', '+91 98765 43210', 'Software Engineer', 'Chennai', '', 'user', ''],
  ['EMP1002', 'Arun Kumar', 'arun.kumar@example.com', '', 'QA', '15/06/2025', '', 'Testing Engineer', 'Chennai', 'priya.raman@example.com', '', ''],
];

const keyOf = (header) => String(header || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const fieldOfHeader = (header) => {
  const k = keyOf(header);
  return Object.keys(HEADERS).find((field) => HEADERS[field].includes(k)) || null;
};

class ImportError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ---------- reading files ----------

/** CSV (comma, semicolon or tab separated; quoted values; UTF-8 with or without BOM). */
const parseCsv = (buffer) => {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const counts = { ',': (firstLine.match(/,/g) || []).length, ';': (firstLine.match(/;/g) || []).length, '\t': (firstLine.match(/\t/g) || []).length };
  const sep = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || ',';
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
};

/** Files inside a .xlsx (a zip): name -> Buffer, read through the central directory. */
const unzip = (buffer) => {
  const files = new Map();
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ImportError('The file is not a valid Excel (.xlsx) file.');
  const entries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(start, start + compressedSize);
    if (/\.(xml|rels)$/i.test(name)) {
      if (method === 0) files.set(name, Buffer.from(data));
      else if (method === 8) files.set(name, zlib.inflateRawSync(data));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
};

const xmlText = (value) => value
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&amp;/g, '&');

const columnIndex = (ref) => {
  const letters = String(ref || '').replace(/[0-9]/g, '');
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
  return index - 1;
};

/** First worksheet of an .xlsx as rows of text (numbers as written; dates stay serial numbers). */
const parseXlsx = (buffer) => {
  const files = unzip(buffer);
  const shared = [];
  const sst = files.get('xl/sharedStrings.xml');
  if (sst) {
    const xml = sst.toString('utf8');
    for (const match of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const parts = [...match[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1]));
      shared.push(parts.join(''));
    }
  }
  // The first sheet in workbook order.
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const workbook = files.get('xl/workbook.xml')?.toString('utf8');
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8');
  if (workbook && rels) {
    const rid = workbook.match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1];
    const target = rid && rels.match(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`))?.[1]
      || rid && rels.match(new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${rid}"`))?.[1];
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  }
  const sheet = files.get(sheetPath) || [...files.entries()].find(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))?.[1];
  if (!sheet) throw new ImportError('The Excel file has no worksheet.');
  const rows = [];
  const xml = sheet.toString('utf8');
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cell of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1];
      const inner = cell[2] || '';
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/\bt="([^"]+)"/)?.[1];
      let value = '';
      if (type === 's') value = shared[parseInt(inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] || '-1', 10)] ?? '';
      else if (type === 'inlineStr') value = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1])).join('');
      else value = xmlText(inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] || '');
      row[ref ? columnIndex(ref) : row.length] = value;
    }
    rows.push(Array.from(row, (v) => v ?? ''));
  }
  return rows;
};

// ---------- template (.xlsx written without extra libraries) ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const zip = (entries) => {
  const locals = [];
  const centrals = [];
  let offset = 0;
  entries.forEach(({ name, data }) => {
    const nameBuf = Buffer.from(name);
    const body = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(0, 12); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  });
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
};
const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i) => { let s = ''; let n = i + 1; while (n) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

const buildTemplateXlsx = () => {
  const rows = [TEMPLATE_COLUMNS, ...TEMPLATE_SAMPLE];
  const sheetRows = rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => `<c r="${colName(c)}${r + 1}" t="inlineStr"${r === 0 ? ' s="1"' : ''}><is><t>${esc(v)}</t></is></c>`).join('')}</row>`).join('');
  const cols = TEMPLATE_COLUMNS.map((_, i) => `<col min="${i + 1}" max="${i + 1}" width="${[14, 22, 30, 18, 16, 17, 18, 20, 14, 28, 13, 16][i]}" customWidth="1"/>`).join('');
  const files = [
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Users" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>'],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${sheetRows}</sheetData></worksheet>`],
  ];
  return zip(files.map(([name, xml]) => ({ name, data: Buffer.from(xml) })));
};

const csvCell = (v) => (/[",\n;]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const buildTemplateCsv = () => `﻿${[TEMPLATE_COLUMNS, ...TEMPLATE_SAMPLE].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;

// ---------- values ----------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const iso = (y, m, d) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

/**
 * Date of joining: 2024-04-01, 01/04/2024, 01-04-2024, 01.04.2024 (day first), 1 Apr 2024,
 * Apr 1, 2024, or an Excel date cell. Returns 'YYYY-MM-DD', '' when empty, or null when invalid.
 */
const parseDate = (raw) => {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  let m;
  if ((m = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) return iso(+m[3], +m[2], +m[1]);
  const monthOf = (name) => MONTHS[name.toLowerCase()] || MONTHS[name.slice(0, 4).toLowerCase()] || MONTHS[name.slice(0, 3).toLowerCase()];
  if ((m = value.match(/^(\d{1,2})[\s-]([A-Za-z]{3,9})[\s,-]+(\d{4})$/)) && monthOf(m[2])) return iso(+m[3], monthOf(m[2]), +m[1]);
  if ((m = value.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/)) && monthOf(m[1])) return iso(+m[3], monthOf(m[1]), +m[2]);
  if (/^\d{4,5}(\.\d+)?$/.test(value)) { // Excel date serial (days since 1899-12-30)
    const serial = Math.floor(Number(value));
    if (serial > 0 && serial < 80000) {
      const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
      return iso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    }
  }
  return null;
};

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/** Rows of cells -> { rows: [{ rowNumber, values }], columns, ignoredColumns } (header row = first non-empty row). */
const toRecords = (table) => {
  const headerIndex = table.findIndex((row) => row.some((cell) => clean(cell)));
  if (headerIndex < 0) throw new ImportError('The file is empty.');
  const headers = table[headerIndex].map((h) => clean(h));
  const fields = headers.map(fieldOfHeader);
  const ignoredColumns = headers.filter((h, i) => h && !fields[i]);
  const missing = REQUIRED.filter((field) => !fields.includes(field));
  if (missing.length) {
    throw new ImportError(`Required column${missing.length > 1 ? 's' : ''} missing: ${missing.map((f) => LABELS[f]).join(', ')}. Use the template for the expected columns.`);
  }
  const rows = [];
  table.slice(headerIndex + 1).forEach((cells, i) => {
    if (!cells.some((cell) => clean(cell))) return; // blank line
    const values = {};
    fields.forEach((field, c) => { if (field && values[field] === undefined) values[field] = field === 'password' ? String(cells[c] ?? '') : clean(cells[c]); });
    rows.push({ rowNumber: headerIndex + i + 2, values });
  });
  if (!rows.length) throw new ImportError('The file has a header row but no users.');
  if (rows.length > MAX_ROWS) throw new ImportError(`At most ${MAX_ROWS} users per import (this file has ${rows.length}). Split it into smaller files.`);
  return { rows, columns: [...new Set(fields.filter(Boolean))], ignoredColumns };
};

const readFile = (file) => {
  const name = String(file?.originalname || '').toLowerCase();
  if (!file?.buffer?.length) throw new ImportError('Choose a file to import.');
  if (name.endsWith('.csv') || file.mimetype === 'text/csv') return toRecords(parseCsv(file.buffer));
  if (name.endsWith('.xlsx')) return toRecords(parseXlsx(file.buffer));
  if (name.endsWith('.xls')) throw new ImportError('Old Excel files (.xls) are not supported. In Excel choose File › Save As › Excel Workbook (.xlsx), or CSV.');
  throw new ImportError('Upload an Excel (.xlsx) or CSV file.');
};

// ---------- checking ----------

/**
 * Checks every row (fields, duplicates inside the file, conflicts with existing users, what the
 * administrator may do) and says what will happen: 'create', 'update' or nothing (errors).
 * values come from the file (preview) or from the client (import) — both are checked the same way.
 */
const checkRows = async (rawRows, actor) => {
  const rows = rawRows.map((row, i) => {
    const v = row.values || row.data || {};
    const pick = (k) => (k === 'password' ? String(v[k] ?? '') : clean(v[k]));
    return { rowNumber: Number(row.rowNumber) || i + 2, values: Object.fromEntries(Object.keys(LABELS).map((k) => [k, pick(k)])) };
  });

  const emails = rows.map((r) => r.values.email.toLowerCase()).filter(Boolean);
  const empIds = rows.map((r) => r.values.employee_id.toLowerCase()).filter(Boolean);
  const usernames = rows.map((r) => r.values.username.toLowerCase()).filter(Boolean);
  const managerEmails = rows.map((r) => r.values.manager_email.toLowerCase()).filter(Boolean);
  const { rows: existing } = await pool.query(
    `SELECT id, username, full_name, email, employee_id, access_level FROM users
      WHERE LOWER(email) = ANY($1) OR LOWER(employee_id) = ANY($2) OR LOWER(username) = ANY($3) OR LOWER(email) = ANY($4)`,
    [emails, empIds, usernames, managerEmails]
  );
  const byEmail = new Map(); const byEmp = new Map(); const byUsername = new Map();
  existing.forEach((u) => {
    if (u.email) byEmail.set(u.email.toLowerCase(), u);
    if (u.employee_id) byEmp.set(u.employee_id.toLowerCase(), u);
    byUsername.set(String(u.username).toLowerCase(), u);
  });
  const countIn = (list) => list.reduce((map, value) => map.set(value, (map.get(value) || 0) + 1), new Map());
  const emailCount = countIn(emails); const empCount = countIn(empIds);
  const fileEmails = new Set(emails);
  const usernamesInFile = new Set(); // given or made from the email, to catch two rows ending up with the same login

  const results = rows.map(({ rowNumber, values }) => {
    const errors = [];
    const warnings = [];
    const data = { ...values };
    REQUIRED.forEach((field) => { if (!data[field]) errors.push(`${LABELS[field]} is required.`); });
    if (data.email && !EMAIL_RE.test(data.email)) errors.push(`"${data.email}" is not a valid email address.`);
    if (data.full_name.length > 200) errors.push('Full Name is longer than 200 characters.');
    if (data.employee_id.length > 100) errors.push('Employee ID is longer than 100 characters.');
    if (data.department.length > 200) errors.push('Department is longer than 200 characters.');
    const emailKey = data.email.toLowerCase();
    const empKey = data.employee_id.toLowerCase();
    if (emailKey && emailCount.get(emailKey) > 1) errors.push(`Email ${data.email} appears more than once in the file.`);
    if (empKey && empCount.get(empKey) > 1) errors.push(`Employee ID ${data.employee_id} appears more than once in the file.`);

    if (data.join_date) {
      const parsed = parseDate(data.join_date);
      if (parsed === null) errors.push(`Date of Joining "${data.join_date}" is not a valid date (use YYYY-MM-DD or DD/MM/YYYY).`);
      else if (parsed > new Date(Date.now() + 366 * 86400000).toISOString().slice(0, 10) || parsed < '1950-01-01') errors.push(`Date of Joining ${parsed} is out of range.`);
      else data.join_date = parsed;
    }
    if (data.phone_number && !/^[+()\-\s\d]{7,20}$/.test(data.phone_number)) errors.push(`Phone "${data.phone_number}" is not a valid phone number.`);
    if (data.access_level) {
      const level = data.access_level.toLowerCase().replace(/\s+/g, '');
      const normalized = { user: 'user', admin: 'admin', administrator: 'admin', superadmin: 'superadmin' }[level];
      if (!normalized) errors.push(`Access Level "${data.access_level}" must be User, Admin or Superadmin.`);
      else data.access_level = normalized;
    }

    // Who is this? Employee ID and email must not point at two different people.
    const byE = emailKey ? byEmail.get(emailKey) : null;
    const byId = empKey ? byEmp.get(empKey) : null;
    let match = null;
    if (byE && byId && byE.id !== byId.id) {
      errors.push(`Email ${data.email} belongs to ${byE.full_name || byE.username} but Employee ID ${data.employee_id} belongs to ${byId.full_name || byId.username}.`);
    } else match = byE || byId || null;

    // Username (login): given, or the part of the email before @ for new users.
    if (data.username) {
      if (!USERNAME_RE.test(data.username)) errors.push(`Username "${data.username}" may only contain letters, digits, dot, dash, underscore and @ (3–100 characters).`);
      const owner = byUsername.get(data.username.toLowerCase());
      if (owner && (!match || owner.id !== match.id)) errors.push(`Username ${data.username} is already used by ${owner.full_name || owner.username}.`);
    }
    if (!match && !data.username && data.email && EMAIL_RE.test(data.email)) {
      data.username = data.email.split('@')[0].slice(0, 100);
      const owner = byUsername.get(data.username.toLowerCase());
      if (owner) errors.push(`Username ${data.username} (from the email) is already used by ${owner.full_name || owner.username}. Add a Username column value.`);
      else if (!USERNAME_RE.test(data.username)) errors.push('Add a Username: one cannot be made from this email.');
    }
    if (data.username) {
      const key = data.username.toLowerCase();
      if (usernamesInFile.has(key)) errors.push(`Username ${data.username} appears more than once in the file.`);
      usernamesInFile.add(key);
    }

    if (data.manager_email) {
      const managerKey = data.manager_email.toLowerCase();
      if (!EMAIL_RE.test(data.manager_email)) errors.push(`Manager Email "${data.manager_email}" is not a valid email address.`);
      else if (managerKey === emailKey) errors.push('A person cannot be their own manager.');
      else if (!byEmail.has(managerKey) && !fileEmails.has(managerKey)) errors.push(`No user with Manager Email ${data.manager_email}.`);
    }

    // What the administrator may do.
    const action = match ? 'update' : 'create';
    if (match) {
      if (!can(actor.access_level, 'users.edit') || !canEditUser(actor.access_level, match.access_level)) {
        errors.push(`You are not allowed to change ${match.full_name || match.username} (${normalizeLevel(match.access_level)}).`);
      }
      if (data.password) warnings.push('Password ignored: an existing user keeps their password.');
      if (data.access_level && data.access_level !== normalizeLevel(match.access_level)) {
        const accessError = accessChangeError({ actorId: actor.id, actorLevel: actor.access_level, targetId: match.id, fromLevel: match.access_level, toLevel: data.access_level });
        if (accessError) errors.push(accessError);
      }
    } else {
      if (!can(actor.access_level, 'users.create')) errors.push('You are not allowed to add users.');
      if (data.access_level && data.access_level !== 'user') {
        const accessError = accessChangeError({ actorId: actor.id, actorLevel: actor.access_level, targetId: null, fromLevel: 'user', toLevel: data.access_level });
        if (accessError) errors.push(accessError);
      }
      if (data.password && data.password.length < MIN_PASSWORD) errors.push(`Password must be at least ${MIN_PASSWORD} characters.`);
    }

    return {
      rowNumber,
      action: errors.length ? 'error' : action,
      matchedUser: match ? { id: match.id, name: match.full_name || match.username, email: match.email } : null,
      data: { ...data, password: data.password ? '••••••••' : '' },
      hasPassword: Boolean(data.password),
      errors,
      warnings,
      _values: data,
    };
  });

  const summary = {
    total: results.length,
    create: results.filter((r) => r.action === 'create').length,
    update: results.filter((r) => r.action === 'update').length,
    errors: results.filter((r) => r.action === 'error').length,
    needPassword: results.filter((r) => r.action === 'create' && !r.hasPassword).length,
  };
  return { results, summary };
};

const publicResults = (results) => results.map(({ _values, ...rest }) => rest); // eslint-disable-line no-unused-vars

/** Preview: what would happen, without changing anything. */
const preview = async (file, actor) => {
  const { rows, ignoredColumns } = readFile(file);
  const { results, summary } = await checkRows(rows, actor);
  // The client sends these values back to import (the passwords from the file stay with the client).
  return {
    rows: publicResults(results).map((r, i) => ({ ...r, values: { ...rows[i].values } })),
    summary,
    ignoredColumns: ignoredColumns.filter(Boolean),
  };
};

/**
 * Import: checks the rows again (the file may have been edited, other users added meanwhile) and
 * creates / updates every valid one, each in its own transaction so one bad row never blocks the rest.
 */
const runImport = async (rows, { actor, defaultPassword = '' }) => {
  if (!Array.isArray(rows) || !rows.length) throw new ImportError('There are no rows to import.');
  if (rows.length > MAX_ROWS) throw new ImportError(`At most ${MAX_ROWS} users per import.`);
  const { results } = await checkRows(rows, actor);
  const needsDefault = results.some((r) => r.action === 'create' && !r.hasPassword);
  if (needsDefault && String(defaultPassword).length < MIN_PASSWORD) {
    throw new ImportError(`Enter an initial password of at least ${MIN_PASSWORD} characters for the new users without a password in the file.`);
  }
  const defaultHash = needsDefault ? await bcrypt.hash(String(defaultPassword), SALT_ROUNDS) : null;

  const created = [];
  const updated = [];
  const failed = results.filter((r) => r.action === 'error').map((r) => ({ rowNumber: r.rowNumber, email: r.data.email, errors: r.errors }));
  // Managers may be people created in this same import: create everyone first, then link managers.
  const managerLinks = [];
  for (const r of results.filter((x) => x.action !== 'error')) {
    const v = r._values;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let userId;
      if (r.action === 'create') {
        const hash = v.password ? await bcrypt.hash(v.password, SALT_ROUNDS) : defaultHash;
        const level = v.access_level || 'user';
        const { rows: [user] } = await client.query(
          `INSERT INTO users (username, password, full_name, email, phone_number, department, role, location, employee_id, join_date, is_admin, access_level)
           VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), COALESCE(NULLIF($7, ''), 'user'), NULLIF($8, ''), $9, NULLIF($10, '')::date, $11, $12)
           RETURNING id`,
          [v.username, hash, v.full_name, v.email, v.phone_number, v.department, v.role, v.location, v.employee_id, v.join_date, level !== 'user', level]
        );
        userId = user.id;
        created.push({ rowNumber: r.rowNumber, id: userId, name: v.full_name, email: v.email, username: v.username });
      } else {
        userId = r.matchedUser.id;
        await client.query(
          `UPDATE users SET
              full_name = $2, email = $3, employee_id = $4,
              username = COALESCE(NULLIF($5, ''), username),
              department = COALESCE(NULLIF($6, ''), department),
              join_date = COALESCE(NULLIF($7, '')::date, join_date),
              phone_number = COALESCE(NULLIF($8, ''), phone_number),
              role = COALESCE(NULLIF($9, ''), role),
              location = COALESCE(NULLIF($10, ''), location)
            WHERE id = $1`,
          [userId, v.full_name, v.email, v.employee_id, v.username, v.department, v.join_date, v.phone_number, v.role, v.location]
        );
        if (v.access_level) await client.query('UPDATE users SET access_level = $2 WHERE id = $1 AND access_level <> $2', [userId, v.access_level]);
        updated.push({ rowNumber: r.rowNumber, id: userId, name: v.full_name, email: v.email });
      }
      await client.query('COMMIT');
      if (v.manager_email) managerLinks.push({ userId, managerEmail: v.manager_email.toLowerCase(), rowNumber: r.rowNumber });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      let message = 'Could not be saved.';
      if (error.code === '23505') message = 'A user with this username, email or Employee ID was added meanwhile.';
      else if (String(error.message).includes('ADMS_LAST_SUPERADMIN')) message = 'At least one Superadmin must remain.';
      else console.error('[user import] row failed:', error.message);
      failed.push({ rowNumber: r.rowNumber, email: v.email, errors: [message] });
    } finally {
      client.release();
    }
  }
  for (const link of managerLinks) {
    await pool.query(
      `UPDATE users u SET manager_id = m.id, manager = COALESCE(NULLIF(TRIM(m.full_name), ''), m.username)
         FROM users m WHERE u.id = $1 AND LOWER(m.email) = $2 AND m.id <> u.id`,
      [link.userId, link.managerEmail]
    ).catch((error) => console.error('[user import] manager link failed:', error.message));
  }
  failed.sort((a, b) => a.rowNumber - b.rowNumber);
  return { created, updated, failed, summary: { created: created.length, updated: updated.length, failed: failed.length } };
};

module.exports = { preview, runImport, readFile, buildTemplateXlsx, buildTemplateCsv, ImportError, parseDate, parseCsv, parseXlsx, MIN_PASSWORD, MAX_ROWS };
