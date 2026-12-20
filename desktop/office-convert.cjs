'use strict';
/**
 * Local Office -> HTML conversion for the desktop document preview.
 *
 * The forked DSH right dock renders Office files through its native
 * `officeKit/render` service (host-side conversion to PDF). In gateway
 * scope that service does not exist, so the desktop adapter implements
 * the same endpoint locally: the main process converts the (already
 * project-authorized) file bytes to HTML here and prints that HTML to
 * PDF with a hidden sandboxed window (see office-pdf.cjs). Everything
 * stays on this machine — no remote conversion service is contacted.
 *
 * Safety shape: ZIP entries are size-capped and CRC-checked, macro
 * documents (vbaProject / macroEnabled content types) are refused,
 * legacy binary formats are refused, and every text node is escaped
 * before it reaches HTML. Images become data URIs built only from
 * entries inside the same archive; links are limited to http/https/
 * mailto. The generated HTML contains no script.
 */
const zlib = require('node:zlib');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES_TOTAL = 16 * 1024 * 1024;

class OfficeConvertError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason; // matches DSH conversionErrorKey reasons
  }
}
const invalid = (message) => new OfficeConvertError('invalid-document', message);
const tooLarge = (message) => new OfficeConvertError('input-too-large', message);
const unsupported = (message) => new OfficeConvertError('unsupported-format', message);

// ---------------------------------------------------------------- ZIP ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function unzip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw invalid('文件不是有效的 ZIP 文档。');
  }
  let eocd = -1;
  const scanFloor = Math.max(0, buf.length - 22 - 65536);
  for (let i = buf.length - 22; i >= scanFloor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw invalid('ZIP 目录损坏。');
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) throw tooLarge('ZIP64 文档超出预览上限。');
  if (total > MAX_ZIP_ENTRIES) throw tooLarge('文档条目过多，超出预览上限。');
  const files = new Map();
  let totalSize = 0;
  let p = cdOffset;
  for (let index = 0; index < total; index++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw invalid('ZIP 目录损坏。');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw invalid('加密文档不受支持。');
    if (usize > MAX_ENTRY_BYTES) throw tooLarge('文档条目过大，超出预览上限。');
    totalSize += usize;
    if (totalSize > MAX_TOTAL_BYTES) throw tooLarge('文档总大小超出预览上限。');
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw invalid('ZIP 条目损坏。');
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const compressed = buf.subarray(dataStart, dataStart + csize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(usize, 1) }); }
      catch { throw invalid('ZIP 条目无法解压。'); }
    } else throw unsupported('不支持的 ZIP 压缩方式。');
    if (crc && crc32(data) !== crc) throw invalid('ZIP 条目校验失败。');
    files.set(name, data);
  }
  return files;
}

// ---------------------------------------------------------------- XML ----
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|apos|quot);/g, (whole, body) => {
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'amp') return '&';
    if (body === 'apos') return "'";
    if (body === 'quot') return '"';
    const code = (body[1] === 'x' || body[1] === 'X')
      ? parseInt(body.slice(2), 16)
      : parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function parseXml(text) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const pushText = (value) => { if (value) stack[stack.length - 1].children.push({ text: decodeEntities(value) }); };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { pushText(text.slice(i)); break; }
    if (lt > i) pushText(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) { const end = text.indexOf('-->', lt + 4); i = end < 0 ? n : end + 3; continue; }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      stack[stack.length - 1].children.push({ text: text.slice(lt + 9, end < 0 ? n : end) });
      i = end < 0 ? n : end + 3; continue;
    }
    if (text.startsWith('<?', lt)) { const end = text.indexOf('?>', lt + 2); i = end < 0 ? n : end + 2; continue; }
    if (text.startsWith('<!', lt)) { const end = text.indexOf('>', lt + 2); i = end < 0 ? n : end + 1; continue; }
    // Find the closing '>' outside quoted attribute values.
    let gt = lt + 1;
    let quote = '';
    while (gt < n) {
      const ch = text[gt];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      gt++;
    }
    if (gt >= n) break;
    let inside = text.slice(lt + 1, gt);
    if (inside.startsWith('/')) { if (stack.length > 1) stack.pop(); i = gt + 1; continue; }
    const selfClose = /\/\s*$/.test(inside);
    if (selfClose) inside = inside.replace(/\/\s*$/, '');
    const splitAt = inside.search(/\s/);
    const tag = splitAt < 0 ? inside : inside.slice(0, splitAt);
    const attrText = splitAt < 0 ? '' : inside.slice(splitAt + 1);
    const attrs = {};
    const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match;
    while ((match = attrRe.exec(attrText))) attrs[match[1]] = decodeEntities(match[2] ?? match[3] ?? '');
    const node = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
    i = gt + 1;
  }
  return root.children.find((child) => child.tag) || root;
}

const isElement = (node) => typeof node.tag === 'string';
const localName = (tag) => { const at = tag.indexOf(':'); return at < 0 ? tag : tag.slice(at + 1); };
const kids = (node, name) => node.children.filter((c) => isElement(c) && (name === undefined || localName(c.tag) === name));
const kid = (node, name) => kids(node, name)[0];
function findAll(node, name, out = []) {
  for (const child of node.children) {
    if (!isElement(child)) continue;
    if (localName(child.tag) === name) out.push(child);
    findAll(child, name, out);
  }
  return out;
}
function attr(node, ...names) {
  const attrs = node?.attrs || {};
  for (const name of names) if (attrs[name] !== undefined) return attrs[name];
  for (const key of Object.keys(attrs)) {
    if (names.some((name) => localName(key) === localName(name))) return node.attrs[key];
  }
  return undefined;
}
function textOf(node) {
  let out = '';
  for (const child of node.children) out += isElement(child) ? textOf(child) : child.text;
  return out;
}

// ------------------------------------------------------------ escaping ----
const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (value) => escapeHtml(value).replace(/"/g, '&quot;');
/** Preserve runs of spaces (code-like text) without blocking line wrap elsewhere. */
function textHtml(value) {
  return escapeHtml(value).replace(/ {2,}/g, (run) => '&nbsp;'.repeat(run.length));
}
const SAFE_FONT = /^[\w\s\-\u4e00-\u9fff.,"']{1,80}$/;
function fontFamilyCss(font) {
  if (!font || !SAFE_FONT.test(font)) return '';
  const quoted = font.split(',').map((part) => {
    const name = part.trim().replace(/"/g, '');
    return name ? `"${name}"` : '';
  }).filter(Boolean).join(',');
  return quoted ? `${quoted},serif` : '';
}
const HIGHLIGHT_COLORS = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff',
  blue: '#0000ff', red: '#ff0000', darkBlue: '#0000ff', darkCyan: '#00ffff',
  darkGray: '#808080', darkGreen: '#008000', darkMagenta: '#ff00ff',
  darkRed: '#ff0000', darkYellow: '#808000', lightGray: '#c0c0c0', black: '#000000',
};
function hexColor(value) {
  if (!value) return '';
  if (/^[0-9a-fA-F]{6}$/.test(value) && value.toLowerCase() !== 'auto') return `#${value.toLowerCase()}`;
  return HIGHLIGHT_COLORS[value] || '';
}

// -------------------------------------------------------------- parts -----
function partDir(part) {
  const at = part.lastIndexOf('/');
  return at < 0 ? '' : part.slice(0, at);
}
function resolvePartPath(basePart, target) {
  const base = target.startsWith('/') ? '' : partDir(basePart);
  const joined = (base ? `${base}/` : '') + target.replace(/^\/+/, '');
  const segments = [];
  for (const segment of joined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') { segments.pop(); continue; }
    segments.push(segment);
  }
  return segments.join('/');
}
function parseRels(files, part) {
  const dir = partDir(part);
  const relsPart = dir ? `${dir}/_rels/${part.slice(dir.length + 1)}.rels` : `_rels/${part}.rels`;
  const raw = files.get(relsPart);
  const rels = new Map();
  if (!raw) return rels;
  const root = parseXml(raw.toString('utf8'));
  for (const rel of findAll(root, 'Relationship')) {
    const id = attr(rel, 'Id');
    if (id) rels.set(id, { target: attr(rel, 'Target') || '', type: attr(rel, 'Type') || '', mode: attr(rel, 'TargetMode') || '' });
  }
  return rels;
}
const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
};
class Converter {
  constructor(files) {
    this.files = files;
    this.imageBytes = 0;
  }
  imageDataUri(part, rels, relId) {
    const rel = rels.get(relId);
    if (!rel) return '';
    const targetPath = resolvePartPath(part, rel.target);
    const ext = (targetPath.split('.').pop() || '').toLowerCase();
    const mime = IMAGE_MIME[ext];
    const data = this.files.get(targetPath);
    if (!mime || !data || data.length === 0 || data.length > MAX_IMAGE_BYTES) return '';
    if (this.imageBytes + data.length > MAX_IMAGES_TOTAL) return '';
    this.imageBytes += data.length;
    return `data:${mime};base64,${data.toString('base64')}`;
  }
  /** First blip/imagedata embed id under a drawing node. */
  imageRelId(node) {
    for (const blip of findAll(node, 'blip')) {
      const id = attr(blip, 'r:embed', 'embed');
      if (id) return id;
    }
    for (const imagedata of findAll(node, 'imagedata')) {
      const id = attr(imagedata, 'r:id', 'id');
      if (id) return id;
    }
    return '';
  }
  imageExtentPt(node) {
    for (const ext of findAll(node, 'ext')) {
      const cx = Number(attr(ext, 'cx'));
      if (Number.isFinite(cx) && cx > 0) return cx / 12700; // EMU -> pt
    }
    return 0;
  }
}

// ------------------------------------------------------------ DOCX --------
function parseRPr(rPr, base = {}) {
  const out = { ...base };
  if (!rPr) return out;
  const toggle = (name) => {
    const el = kid(rPr, name);
    if (!el) return undefined;
    const value = attr(el, 'w:val', 'val');
    return !(value === '0' || value === 'false' || value === 'off' || value === 'none');
  };
  const bold = toggle('b'); if (bold !== undefined) out.bold = bold;
  const italic = toggle('i'); if (italic !== undefined) out.italic = italic;
  const strike = toggle('strike'); if (strike !== undefined) out.strike = strike;
  const underlineEl = kid(rPr, 'u');
  if (underlineEl) out.underline = attr(underlineEl, 'w:val', 'val') !== 'none';
  const color = hexColor(attr(kid(rPr, 'color') || {}, 'w:val', 'val'));
  if (color) out.color = color;
  const szEl = kid(rPr, 'sz');
  const sz = szEl ? Number(attr(szEl, 'w:val', 'val')) : NaN;
  if (Number.isFinite(sz) && sz > 0) out.sizePt = sz / 2;
  const highlight = hexColor(attr(kid(rPr, 'highlight') || {}, 'w:val', 'val'));
  if (highlight) out.background = highlight;
  const shd = kid(rPr, 'shd');
  const shdFill = shd ? hexColor(attr(shd, 'w:fill', 'fill')) : '';
  if (shdFill) out.background = shdFill;
  const fonts = kid(rPr, 'rFonts');
  if (fonts) {
    const font = attr(fonts, 'w:eastAsia', 'eastAsia') || attr(fonts, 'w:ascii', 'ascii') || attr(fonts, 'w:hAnsi', 'hAnsi');
    if (font) out.font = font;
  }
  const vert = attr(kid(rPr, 'vertAlign') || {}, 'w:val', 'val');
  if (vert === 'superscript') out.vert = 'super';
  else if (vert === 'subscript') out.vert = 'sub';
  return out;
}
function runStyleCss(props) {
  const parts = [];
  if (props.bold) parts.push('font-weight:700');
  if (props.italic) parts.push('font-style:italic');
  const decorations = [];
  if (props.underline) decorations.push('underline');
  if (props.strike) decorations.push('line-through');
  if (decorations.length) parts.push(`text-decoration:${decorations.join(' ')}`);
  if (props.color) parts.push(`color:${props.color}`);
  if (props.background) parts.push(`background:${props.background}`);
  if (props.sizePt) parts.push(`font-size:${props.sizePt}pt`);
  const family = fontFamilyCss(props.font);
  if (family) parts.push(`font-family:${family}`);
  if (props.vert) parts.push(`vertical-align:${props.vert};font-size:${props.sizePt ? props.sizePt * 0.7 : 0.7}em`);
  return parts.join(';');
}
function parseParagraphProps(pPr) {
  const out = {};
  if (!pPr) return out;
  const jc = attr(kid(pPr, 'jc') || {}, 'w:val', 'val');
  if (jc === 'center') out.align = 'center';
  else if (jc === 'right' || jc === 'end') out.align = 'right';
  else if (jc === 'both' || jc === 'distribute') out.align = 'justify';
  const outline = Number(attr(kid(pPr, 'outlineLvl') || {}, 'w:val', 'val'));
  if (Number.isInteger(outline) && outline >= 0 && outline <= 8) out.outlineLvl = outline;
  const styleEl = kid(pPr, 'pStyle');
  if (styleEl) out.styleId = attr(styleEl, 'w:val', 'val') || '';
  const numPr = kid(pPr, 'numPr');
  if (numPr) {
    const numId = Number(attr(kid(numPr, 'numId') || {}, 'w:val', 'val'));
    const ilvl = Number(attr(kid(numPr, 'ilvl') || {}, 'w:val', 'val'));
    if (Number.isFinite(numId)) out.numId = numId, out.ilvl = Number.isFinite(ilvl) ? ilvl : 0;
  }
  const spacing = kid(pPr, 'spacing');
  if (spacing) {
    const before = Number(attr(spacing, 'w:before', 'before'));
    const after = Number(attr(spacing, 'w:after', 'after'));
    const line = Number(attr(spacing, 'w:line', 'line'));
    const lineRule = attr(spacing, 'w:lineRule', 'lineRule');
    if (Number.isFinite(before) && before > 0) out.spaceBeforePt = before / 20;
    if (Number.isFinite(after) && after > 0) out.spaceAfterPt = after / 20;
    if (Number.isFinite(line) && line > 0) out.lineHeight = lineRule === 'auto' ? line / 240 : null;
  }
  const ind = kid(pPr, 'ind');
  if (ind) {
    const left = Number(attr(ind, 'w:left', 'left'));
    const firstLine = Number(attr(ind, 'w:firstLine', 'firstLine'));
    if (Number.isFinite(left) && left > 0) out.indentLeftPt = left / 20;
    if (Number.isFinite(firstLine) && firstLine > 0) out.indentFirstPt = firstLine / 20;
  }
  const shd = kid(pPr, 'shd');
  const shdFill = shd ? hexColor(attr(shd, 'w:fill', 'fill')) : '';
  if (shdFill) out.background = shdFill;
  return out;
}

class DocxConverter extends Converter {
  constructor(files) {
    super(files);
    this.part = 'word/document.xml';
    this.rels = parseRels(files, this.part);
    this.styles = new Map();
    this.defaultRPr = {};
    this.numbering = new Map(); // numId -> {ilvl -> numFmt}
    this.footnoteRefs = [];
    this.endnoteRefs = [];
    this.footnoteText = new Map();
    this.endnoteText = new Map();
    this.inNote = false;
  }
  loadStyles() {
    const raw = this.files.get('word/styles.xml');
    if (!raw) return;
    const root = parseXml(raw.toString('utf8'));
    const defaults = kid(root, 'docDefaults');
    const defaultRPr = defaults ? kid(kid(defaults, 'rPrDefault') || {}, 'rPr') : null;
    if (defaultRPr) this.defaultRPr = parseRPr(defaultRPr);
    for (const style of kids(root, 'style')) {
      const id = attr(style, 'w:styleId', 'styleId');
      if (!id) continue;
      const nameEl = kid(style, 'name');
      const basedOnEl = kid(style, 'basedOn');
      this.styles.set(id, {
        name: nameEl ? attr(nameEl, 'w:val', 'val') || '' : '',
        basedOn: basedOnEl ? attr(basedOnEl, 'w:val', 'val') || '' : '',
        rPr: parseRPr(kid(style, 'rPr')),
        pPr: parseParagraphProps(kid(style, 'pPr')),
      });
    }
  }
  resolveStyle(id, seen = new Set()) {
    const own = this.styles.get(id);
    if (!own || seen.has(id)) return { rPr: {}, pPr: {}, name: own ? own.name : '' };
    seen.add(id);
    const parent = own.basedOn ? this.resolveStyle(own.basedOn, seen) : { rPr: {}, pPr: {}, name: '' };
    return {
      name: own.name || parent.name,
      rPr: { ...parent.rPr, ...own.rPr },
      pPr: { ...parent.pPr, ...own.pPr },
    };
  }
  loadNumbering() {
    const raw = this.files.get('word/numbering.xml');
    if (!raw) return;
    const root = parseXml(raw.toString('utf8'));
    const abstracts = new Map();
    for (const abs of kids(root, 'abstractNum')) {
      const abstractId = attr(abs, 'w:abstractNumId', 'abstractNumId');
      if (abstractId === undefined) continue;
      const levels = new Map();
      for (const lvl of kids(abs, 'lvl')) {
        const ilvl = Number(attr(lvl, 'w:ilvl', 'ilvl'));
        const fmt = attr(kid(lvl, 'numFmt') || {}, 'w:val', 'val') || '';
        if (Number.isFinite(ilvl)) levels.set(ilvl, fmt);
      }
      abstracts.set(abstractId, levels);
    }
    for (const num of kids(root, 'num')) {
      const numId = attr(num, 'w:numId', 'numId');
      const absRef = kid(num, 'abstractNumId');
      const abstractId = absRef ? attr(absRef, 'w:val', 'val') : undefined;
      if (numId !== undefined && abstractId !== undefined && abstracts.has(abstractId)) {
        this.numbering.set(Number(numId), abstracts.get(abstractId));
      }
    }
  }
  isBullet(numId, ilvl) {
    const levels = this.numbering.get(numId);
    const fmt = levels ? levels.get(ilvl) : undefined;
    return fmt ? /bullet/i.test(fmt) : true;
  }
  headingLevel(styleName, pPr) {
    if (Number.isInteger(pPr.outlineLvl)) return Math.min(pPr.outlineLvl + 1, 6);
    const match = /(?:heading|标题)\s*([1-6])/i.exec(styleName || '')
      || /^Heading([1-6])$/i.exec(styleName || '');
    return match ? Number(match[1]) : 0;
  }
  renderMath(node) {
    let out = '';
    for (const child of node.children) {
      if (!isElement(child)) continue;
      const name = localName(child.tag);
      if (name === 't') out += textHtml(textOf(child));
      else if (name === 'f') {
        const num = kid(child, 'num');
        const den = kid(child, 'den');
        out += `${num ? this.renderMath(num) : ''} / ${den ? this.renderMath(den) : ''}`;
      } else if (name === 'rad') {
        const inner = kid(child, 'e');
        out += `√(${inner ? this.renderMath(inner) : ''})`;
      } else if (name === 'sSub') {
        const base = kid(child, 'e'); const sub = kid(child, 'sub');
        out += `${base ? this.renderMath(base) : ''}<sub>${sub ? this.renderMath(sub) : ''}</sub>`;
      } else if (name === 'sSup') {
        const base = kid(child, 'e'); const sup = kid(child, 'sup');
        out += `${base ? this.renderMath(base) : ''}<sup>${sup ? this.renderMath(sup) : ''}</sup>`;
      } else if (name === 'sSubSup') {
        const base = kid(child, 'e');
        out += `${base ? this.renderMath(base) : ''}`;
      } else if (name === 'func') {
        const fname = kid(child, 'fName');
        const arg = kid(child, 'e');
        out += `${fname ? this.renderMath(fname) : ''}(${arg ? this.renderMath(arg) : ''})`;
      } else if (name === 'nary') {
        const chrEl = kid(child, 'chr');
        const chr = chrEl ? attr(chrEl, 'm:val', 'val') || '' : '';
        const inner = kid(child, 'e');
        out += `${escapeHtml(chr)}(${inner ? this.renderMath(inner) : ''})`;
      } else {
        out += this.renderMath(child);
      }
    }
    return out;
  }
  renderRun(run, paraRPr) {
    const rPrEl = kid(run, 'rPr');
    let props = parseRPr(rPrEl, { ...this.defaultRPr, ...paraRPr });
    const charStyleEl = rPrEl ? kid(rPrEl, 'rStyle') : null;
    if (charStyleEl) {
      const styleId = attr(charStyleEl, 'w:val', 'val');
      if (styleId) props = { ...props, ...parseRPr(null, this.resolveStyle(styleId).rPr), ...parseRPr(rPrEl) };
    }
    const css = runStyleCss(props);
    let inner = '';
    for (const child of run.children) {
      if (!isElement(child)) continue;
      const name = localName(child.tag);
      if (name === 'rPr') continue;
      if (name === 't') inner += textHtml(textOf(child));
      else if (name === 'tab') inner += '&nbsp;&nbsp;&nbsp;&nbsp;';
      else if (name === 'br') {
        inner += attr(child, 'w:type', 'type') === 'page'
          ? '<span style="display:block;page-break-after:always"></span>'
          : '<br>';
      } else if (name === 'cr') inner += '<br>';
      else if (name === 'noBreakHyphen') inner += '-';
      else if (name === 'sym') {
        const code = parseInt(attr(child, 'w:char', 'char') || '', 16);
        if (Number.isFinite(code)) inner += escapeHtml(String.fromCodePoint(code));
      } else if (name === 'drawing' || name === 'pict' || name === 'object') {
        const relId = this.imageRelId(child);
        const uri = relId ? this.imageDataUri(this.part, this.rels, relId) : '';
        if (uri) {
          const widthPt = this.imageExtentPt(child);
          const style = widthPt > 0 ? ` style="max-width:${Math.min(widthPt, 520)}pt"` : ' style="max-width:100%"';
          inner += `<img src="${uri}" alt=""${style}>`;
        } else inner += '[图片]';
      } else if (name === 'footnoteReference' || name === 'endnoteReference') {
        if (this.inNote) continue;
        const id = attr(child, 'w:id', 'id') || '';
        const list = name === 'footnoteReference' ? this.footnoteRefs : this.endnoteRefs;
        if (!list.includes(id)) list.push(id);
        inner += `<sup>[${list.indexOf(id) + 1}]</sup>`;
      }
      // instrText / fldChar / delText / commentReference: no visible text.
    }
    if (!inner) return '';
    return css ? `<span style="${escapeAttr(css)}">${inner}</span>` : inner;
  }
  renderParaContent(node, paraRPr) {
    let out = '';
    for (const child of node.children) {
      if (!isElement(child)) continue;
      const name = localName(child.tag);
      if (name === 'pPr' || name === 'rPr') continue;
      if (name === 'r') out += this.renderRun(child, paraRPr);
      else if (name === 'oMath' || name === 'oMathPara') out += `<span class="math">${this.renderMath(child)}</span>`;
      else if (name === 'hyperlink') {
        const relId = attr(child, 'r:id', 'id');
        const rel = relId ? this.rels.get(relId) : null;
        const anchor = attr(child, 'w:anchor', 'anchor');
        let href = '';
        if (rel && rel.target && /^(?:https?|mailto):/i.test(rel.target)) href = rel.target;
        else if (anchor) href = `#${anchor}`;
        const inner = this.renderParaContent(child, paraRPr);
        out += href ? `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : inner;
      } else if (name === 'del' || name === 'moveFrom') {
        continue; // deleted text is not part of the document
      } else if (name === 'sdt') {
        const content = kid(child, 'sdtContent');
        if (content) out += this.renderParaContent(content, paraRPr);
      } else {
        out += this.renderParaContent(child, paraRPr);
      }
    }
    return out;
  }
  renderParagraph(p) {
    const pPrEl = kid(p, 'pPr');
    const direct = parseParagraphProps(pPrEl);
    const resolved = direct.styleId ? this.resolveStyle(direct.styleId) : { rPr: {}, pPr: {}, name: '' };
    const pPr = { ...resolved.pPr, ...direct };
    const paraRPr = resolved.rPr;
    const content = this.renderParaContent(p, paraRPr);
    const level = this.headingLevel(resolved.name, pPr);
    const tag = level ? `h${level}` : 'p';
    const styleParts = [];
    if (pPr.align) styleParts.push(`text-align:${pPr.align}`);
    if (pPr.background) styleParts.push(`background:${pPr.background}`);
    if (pPr.spaceBeforePt) styleParts.push(`margin-top:${pPr.spaceBeforePt}pt`);
    if (pPr.spaceAfterPt) styleParts.push(`margin-bottom:${pPr.spaceAfterPt}pt`);
    if (pPr.lineHeight) styleParts.push(`line-height:${pPr.lineHeight}`);
    if (pPr.indentLeftPt) styleParts.push(`margin-left:${pPr.indentLeftPt}pt`);
    if (pPr.indentFirstPt) styleParts.push(`text-indent:${pPr.indentFirstPt}pt`);
    const style = styleParts.length ? ` style="${escapeAttr(styleParts.join(';'))}"` : '';
    return { html: `<${tag}${style}>${content || '&nbsp;'}</${tag}>`, pPr, level };
  }
  renderTable(tbl) {
    const rows = kids(tbl, 'tr');
    let head = '';
    let body = '';
    let inHead = true;
    rows.forEach((tr, rowIndex) => {
      const trPr = kid(tr, 'trPr');
      const isHeader = Boolean(trPr && kid(trPr, 'tblHeader'));
      if (!isHeader) inHead = false;
      const cells = kids(tr, 'tc').map((tc) => {
        const tcPr = kid(tc, 'tcPr');
        const span = tcPr ? Number(attr(kid(tcPr, 'gridSpan') || {}, 'w:val', 'val')) : NaN;
        const colspan = Number.isFinite(span) && span > 1 ? ` colspan="${span}"` : '';
        const fill = tcPr ? hexColor(attr(kid(tcPr, 'shd') || {}, 'w:fill', 'fill')) : '';
        const style = fill ? ` style="background:${fill}"` : '';
        const parts = [];
        for (const child of tc.children) {
          if (!isElement(child)) continue;
          const name = localName(child.tag);
          if (name === 'p') parts.push(this.renderParagraph(child).html.replace(/^<p/, '<p'));
          else if (name === 'tbl') parts.push(this.renderTable(child));
          else if (name === 'sdt') {
            const content = kid(child, 'sdtContent');
            if (content) for (const sub of content.children) {
              if (isElement(sub) && localName(sub.tag) === 'p') parts.push(this.renderParagraph(sub).html);
              else if (isElement(sub) && localName(sub.tag) === 'tbl') parts.push(this.renderTable(sub));
            }
          }
        }
        const cellTag = isHeader ? 'th' : 'td';
        return `<${cellTag}${colspan}${style}>${parts.join('')}</${cellTag}>`;
      });
      const rowHtml = `<tr>${cells.join('')}</tr>`;
      if (inHead && isHeader) head += rowHtml;
      else body += rowHtml;
      void rowIndex;
    });
    return `<table>${head ? `<thead>${head}</thead>` : ''}<tbody>${body}</tbody></table>`;
  }
  renderBlocks(children) {
    const out = [];
    let list = null; // {key, items}
    const flushList = () => {
      if (!list) return;
      const tag = list.bullet ? 'ul' : 'ol';
      out.push(`<${tag}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${tag}>`);
      list = null;
    };
    for (const child of children) {
      if (!isElement(child)) continue;
      const name = localName(child.tag);
      if (name === 'sectPr') continue;
      if (name === 'p') {
        const rendered = this.renderParagraph(child);
        const numId = rendered.pPr.numId;
        if (numId !== undefined && !rendered.level) {
          const ilvl = rendered.pPr.ilvl || 0;
          const key = `${numId}:${ilvl}`;
          const bullet = this.isBullet(numId, ilvl);
          if (list && list.key === key) list.items.push(rendered.html.replace(/^<p[^>]*>|<\/p>$/g, ''));
          else {
            flushList();
            list = { key, bullet, items: [rendered.html.replace(/^<p[^>]*>|<\/p>$/g, '')] };
          }
          continue;
        }
        flushList();
        out.push(rendered.html);
      } else if (name === 'tbl') {
        flushList();
        out.push(this.renderTable(child));
      } else if (name === 'sdt') {
        flushList();
        const content = kid(child, 'sdtContent');
        if (content) out.push(this.renderBlocks(content.children));
      }
      // bookmarks / proofing marks carry no visible content
    }
    flushList();
    return out.join('\n');
  }
  loadNotes(partName, target) {
    const raw = this.files.get(partName);
    if (!raw) return;
    const root = parseXml(raw.toString('utf8'));
    for (const note of root.children) {
      if (!isElement(note)) continue;
      const id = attr(note, 'w:id', 'id');
      if (!id) continue;
      const type = attr(note, 'w:type', 'type');
      if (type === 'separator' || type === 'continuationSeparator' || type === 'continuationNotice') continue;
      this.inNote = true;
      const html = this.renderBlocks(note.children);
      this.inNote = false;
      target.set(id, html);
    }
  }
  sectionSetup(body) {
    const sectPr = [...findAll(body, 'sectPr')].pop();
    let page = { widthMm: 210, heightMm: 297, marginTopMm: 25.4, marginRightMm: 25.4, marginBottomMm: 25.4, marginLeftMm: 25.4 };
    let header = '';
    let footer = '';
    if (!sectPr) return { page, header, footer };
    const pgSz = kid(sectPr, 'pgSz');
    if (pgSz) {
      const w = Number(attr(pgSz, 'w:w', 'w'));
      const h = Number(attr(pgSz, 'w:h', 'h'));
      if (Number.isFinite(w) && w > 0) page.widthMm = (w / 1440) * 25.4;
      if (Number.isFinite(h) && h > 0) page.heightMm = (h / 1440) * 25.4;
    }
    const pgMar = kid(sectPr, 'pgMar');
    if (pgMar) {
      const twips = (name) => Number(attr(pgMar, `w:${name}`, name));
      const top = twips('top'); const right = twips('right');
      const bottom = twips('bottom'); const left = twips('left');
      if (Number.isFinite(top) && top >= 0) page.marginTopMm = (top / 1440) * 25.4;
      if (Number.isFinite(right) && right >= 0) page.marginRightMm = (right / 1440) * 25.4;
      if (Number.isFinite(bottom) && bottom >= 0) page.marginBottomMm = (bottom / 1440) * 25.4;
      if (Number.isFinite(left) && left >= 0) page.marginLeftMm = (left / 1440) * 25.4;
    }
    const renderRef = (kind) => {
      const rendered = [];
      for (const ref of kids(sectPr, kind)) {
        if ((attr(ref, 'w:type', 'type') || 'default') !== 'default') continue;
        const relId = attr(ref, 'r:id', 'id');
        const rel = relId ? this.rels.get(relId) : null;
        if (!rel) continue;
        const targetPath = resolvePartPath(this.part, rel.target);
        const raw = this.files.get(targetPath);
        if (!raw) continue;
        const savedPart = this.part;
        const savedRels = this.rels;
        this.part = targetPath;
        this.rels = parseRels(this.files, targetPath);
        const partRoot = parseXml(raw.toString('utf8'));
        rendered.push(this.renderBlocks(partRoot.children || []));
        this.part = savedPart;
        this.rels = savedRels;
      }
      return rendered.join('\n');
    };
    header = renderRef('headerReference');
    footer = renderRef('footerReference');
    return { page, header, footer };
  }
  convert() {
    this.loadStyles();
    this.loadNumbering();
    const raw = this.files.get(this.part);
    if (!raw) throw invalid('文档缺少正文部件。');
    const root = parseXml(raw.toString('utf8'));
    const body = kid(root, 'body') || root;
    const { page, header, footer } = this.sectionSetup(body);
    let html = '';
    if (header) html += `<div class="doc-header">${header}</div>\n`;
    html += this.renderBlocks(body.children);
    if (footer) html += `\n<div class="doc-footer">${footer}</div>`;
    if (this.footnoteRefs.length) {
      this.loadNotes('word/footnotes.xml', this.footnoteText);
      const items = this.footnoteRefs
        .map((id, i) => this.footnoteText.get(id) ? `<p><sup>[${i + 1}]</sup> ${this.footnoteText.get(id)}</p>` : '')
        .filter(Boolean)
        .join('\n');
      if (items) html += `\n<section class="doc-notes">${items}</section>`;
    }
    if (this.endnoteRefs && this.endnoteRefs.length) {
      this.loadNotes('word/endnotes.xml', this.endnoteText);
      const items = this.endnoteRefs
        .map((id, i) => this.endnoteText.get(id) ? `<p><sup>[${i + 1}]</sup> ${this.endnoteText.get(id)}</p>` : '')
        .filter(Boolean)
        .join('\n');
      if (items) html += `\n<section class="doc-notes">${items}</section>`;
    }
    const font = fontFamilyCss(this.defaultRPr.font) || '"Times New Roman","宋体",SimSun,serif';
    const mm = (v) => Math.round(v * 10) / 10;
    const css = [
      `@page{size:${mm(page.widthMm)}mm ${mm(page.heightMm)}mm;margin:${mm(page.marginTopMm)}mm ${mm(page.marginRightMm)}mm ${mm(page.marginBottomMm)}mm ${mm(page.marginLeftMm)}mm}`,
      `body{font-family:${font};font-size:10.5pt;line-height:1.6;color:#000;margin:0}`,
      'p{margin:0 0 6pt 0}',
      'h1{font-size:18pt;margin:14pt 0 8pt 0;line-height:1.4}',
      'h2{font-size:15pt;margin:12pt 0 6pt 0;line-height:1.4}',
      'h3{font-size:13pt;margin:10pt 0 6pt 0;line-height:1.4}',
      'h4,h5,h6{font-size:11pt;margin:8pt 0 4pt 0;line-height:1.4}',
      'ul,ol{margin:0 0 6pt 0;padding-left:24pt}',
      'li{margin-bottom:2pt}',
      'table{border-collapse:collapse;margin:6pt 0;width:100%}',
      'td,th{border:1px solid #888;padding:4pt 6pt;font-size:10pt;vertical-align:top}',
      'th{font-weight:700}',
      'img{max-width:100%}',
      'a{color:#1a56db;text-decoration:none}',
      '.math{font-family:"Cambria Math","Times New Roman",serif}',
      '.doc-header{font-size:9pt;color:#444;border-bottom:1pt solid #999;padding-bottom:4pt;margin-bottom:10pt}',
      '.doc-footer{font-size:9pt;color:#444;border-top:1pt solid #999;padding-top:4pt;margin-top:10pt;text-align:center}',
      '.doc-notes{border-top:1pt solid #999;margin-top:14pt;padding-top:6pt;font-size:9pt}',
      '.doc-notes p{margin:0 0 3pt 0}',
    ].join('\n');
    return `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>文档预览</title><style>${css}</style></head><body>\n${html}\n</body></html>`;
  }
}
// ------------------------------------------------------------ PPTX --------
class PptxConverter extends Converter {
  constructor(files) {
    super(files);
    this.presentationPart = 'ppt/presentation.xml';
  }
  slideParagraphs(txBody, rels, part) {
    const out = [];
    for (const p of kids(txBody, 'p')) {
      const pPr = kid(p, 'pPr');
      const lvl = pPr ? Number(attr(pPr, 'lvl')) : 0;
      let inner = '';
      const walk = (node) => {
        for (const child of node.children) {
          if (!isElement(child)) continue;
          const name = localName(child.tag);
          if (name === 'r') {
            const rPr = kid(child, 'rPr');
            const textEl = kid(child, 't');
            if (!textEl) continue;
            const text = textHtml(textOf(textEl));
            const styleParts = [];
            const sz = rPr ? Number(attr(rPr, 'sz')) : NaN;
            if (Number.isFinite(sz) && sz > 0) styleParts.push(`font-size:${sz / 100}pt`);
            if (rPr && attr(rPr, 'b') === '1') styleParts.push('font-weight:700');
            if (rPr && attr(rPr, 'i') === '1') styleParts.push('font-style:italic');
            inner += styleParts.length ? `<span style="${escapeAttr(styleParts.join(';'))}">${text}</span>` : text;
          } else if (name === 'br') inner += '<br>';
          else if (name === 'fld') walk(child);
          else if (name === 'pic') {
            const relId = this.imageRelId(child);
            const uri = relId ? this.imageDataUri(part, rels, relId) : '';
            inner += uri ? `<img src="${uri}" alt="">` : '[图片]';
          }
        }
      };
      walk(p);
      const indent = Number.isFinite(lvl) && lvl > 0 ? ` style="margin-left:${lvl * 18}pt"` : '';
      out.push(`<p${indent}>${inner || '&nbsp;'}</p>`);
    }
    return out.join('\n');
  }
  shapeHtml(shape, rels, part) {
    const name = localName(shape.tag);
    if (name === 'pic') {
      const relId = this.imageRelId(shape);
      const uri = relId ? this.imageDataUri(part, rels, relId) : '';
      return uri ? `<img class="shape-img" src="${uri}" alt="">` : '';
    }
    const txBody = kid(shape, 'txBody');
    if (txBody) return this.slideParagraphs(txBody, rels, part);
    const graphicFrame = kid(shape, 'graphicFrame') || shape;
    const tbl = findAll(graphicFrame, 'tbl')[0];
    if (tbl && name !== 'sp') {
      const rows = kids(tbl, 'tr').map((tr) => {
        const cells = kids(tr, 'tc').map((tc) => {
          const body = kid(tc, 'txBody');
          return `<td>${body ? this.slideParagraphs(body, rels, part) : ''}</td>`;
        }).join('');
        return `<tr>${cells}</tr>`;
      }).join('');
      return `<table>${rows}</table>`;
    }
    let out = '';
    for (const child of shape.children) {
      if (isElement(child)) out += this.shapeHtml(child, rels, part);
    }
    return out;
  }
  convert() {
    const presRaw = this.files.get(this.presentationPart);
    if (!presRaw) throw invalid('演示文稿缺少正文部件。');
    const pres = parseXml(presRaw.toString('utf8'));
    const presRels = parseRels(this.files, this.presentationPart);
    let widthMm = 338;
    let heightMm = 190;
    const sldSz = findAll(pres, 'sldSz')[0];
    if (sldSz) {
      const cx = Number(attr(sldSz, 'cx'));
      const cy = Number(attr(sldSz, 'cy'));
      if (Number.isFinite(cx) && cx > 0) widthMm = (cx / 914400) * 25.4;
      if (Number.isFinite(cy) && cy > 0) heightMm = (cy / 914400) * 25.4;
    }
    const slideIds = [];
    const list = findAll(pres, 'sldIdLst')[0];
    if (list) {
      for (const entry of kids(list, 'sldId')) {
        const relId = attr(entry, 'r:id', 'id');
        const rel = relId ? presRels.get(relId) : null;
        if (rel) slideIds.push(resolvePartPath(this.presentationPart, rel.target));
      }
    }
    if (!slideIds.length) {
      for (const name of [...this.files.keys()].filter((key) => /^ppt\/slides\/slide\d+\.xml$/.test(key)).sort()) slideIds.push(name);
    }
    if (!slideIds.length) throw invalid('演示文稿没有幻灯片。');
    const slidesHtml = [];
    for (const part of slideIds) {
      const raw = this.files.get(part);
      if (!raw) continue;
      const rels = parseRels(this.files, part);
      const root = parseXml(raw.toString('utf8'));
      const tree = findAll(root, 'spTree')[0] || root;
      let body = '';
      for (const child of tree.children) {
        if (!isElement(child)) continue;
        body += this.shapeHtml(child, rels, part);
      }
      slidesHtml.push(`<section class="slide">${body}</section>`);
    }
    const mm = (v) => Math.round(v * 10) / 10;
    const css = [
      `@page{size:${mm(widthMm)}mm ${mm(heightMm)}mm;margin:10mm}`,
      'body{font-family:"Microsoft YaHei","PingFang SC",sans-serif;font-size:14pt;line-height:1.5;margin:0;color:#000}',
      'p{margin:0 0 6pt 0}',
      'table{border-collapse:collapse;width:100%;margin:6pt 0}',
      'td,th{border:1px solid #888;padding:4pt 6pt;font-size:12pt;vertical-align:top}',
      'img{max-width:100%}',
      '.slide{page-break-after:always;overflow:hidden}',
      '.slide:last-child{page-break-after:auto}',
    ].join('\n');
    return `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>演示文稿预览</title><style>${css}</style></head><body>\n${slidesHtml.join('\n')}\n</body></html>`;
  }
}

// ------------------------------------------------------------- entry ------
function hasMacro(files) {
  for (const name of files.keys()) {
    if (/vbaProject\.bin$/i.test(name)) return true;
  }
  const contentTypes = files.get('[Content_Types].xml');
  return contentTypes ? /macroEnabled/i.test(contentTypes.toString('utf8')) : false;
}

function convertOfficeToHtml(bytes, name) {
  if (!bytes || !bytes.length) throw invalid('文件为空。');
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length > MAX_INPUT_BYTES) throw tooLarge('文件大小超出预览上限。');
  const ext = (String(name || '').split('.').pop() || '').toLowerCase();
  const isOle = buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;
  if (isOle) throw unsupported('旧格式 Office 文档不受支持，请改用 .docx / .pptx 后重试。');
  if (ext === 'docx') {
    const files = unzip(buffer);
    if (hasMacro(files)) throw unsupported('包含宏的文档不在预览范围内。');
    return new DocxConverter(files).convert();
  }
  if (ext === 'pptx') {
    const files = unzip(buffer);
    if (hasMacro(files)) throw unsupported('包含宏的文档不在预览范围内。');
    return new PptxConverter(files).convert();
  }
  throw unsupported('此 Office 格式不受支持。');
}

module.exports = { convertOfficeToHtml, OfficeConvertError, MAX_INPUT_BYTES };
