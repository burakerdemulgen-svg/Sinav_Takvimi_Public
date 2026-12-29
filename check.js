const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const vm = require("vm");

const DATA_PATH = path.join(__dirname, "sinavlar.js");
const HOMEPAGE_URL = "https://econ.hacettepe.edu.tr/";
const TARGET_CODES = new Set(["EKO223", "EKO363", "EKO229", "EKO355", "EKO353", "EKO329"]);

const TR_MONTHS = {
  ocak: "01",
  şubat: "02",
  subat: "02",
  mart: "03",
  nisan: "04",
  mayıs: "05",
  mayis: "05",
  haziran: "06",
  temmuz: "07",
  ağustos: "08",
  agustos: "08",
  eylül: "09",
  eylul: "09",
  ekim: "10",
  kasım: "11",
  kasim: "11",
  aralık: "12",
  aralik: "12",
};

function getIstanbulTimestamp() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const hour = map.hour === "24" ? "00" : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

function fetchUrl(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) return reject(new Error("Çok fazla yönlendirme"));
    const mod = url.startsWith("https:") ? https : http;
    const req = mod.get(url, { headers: { "User-Agent": "Mozilla/5.0 SinavTakvimi/1.0" }, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchUrl(new URL(res.headers.location, url).toString(), redirectCount + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("timeout", () => req.destroy(new Error("Zaman aşımı")));
    req.on("error", reject);
  });
}

function findFinalPdfUrl(html) {
  for (const re of [
    /href=["']([^"']*final[^"']*program[^"']*\.pdf)["']/gi,
    /href=["']([^"']*final[^"']*\.pdf)["']/gi,
  ]) {
    const m = re.exec(html);
    if (m) return new URL(m[1], HOMEPAGE_URL).toString();
  }
  throw new Error("Final PDF bağlantısı bulunamadı.");
}

function readData() {
  const raw = fs.readFileSync(DATA_PATH, "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(raw, sandbox, { timeout: 1000 });
  return sandbox.window.SINAV_VERISI;
}

function writeData(data) {
  fs.writeFileSync(DATA_PATH, `window.SINAV_VERISI = ${JSON.stringify(data, null, 2)};\n`, "utf8");
}

function extractPdfObjects(buf) {
  const s = buf.toString("latin1");
  const objects = new Map();
  const objRegex = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = objRegex.exec(s)) !== null) {
    const objNum = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const endObjIdx = s.indexOf("endobj", bodyStart);
    if (endObjIdx === -1) continue;
    const rawBody = s.slice(bodyStart, endObjIdx);
    const streamKw = rawBody.indexOf("stream");
    let dict = rawBody;
    let streamData = null;
    if (streamKw !== -1) {
      dict = rawBody.slice(0, streamKw);
      let sStart = bodyStart + streamKw + 6;
      if (buf[sStart] === 13 && buf[sStart + 1] === 10) sStart += 2;
      else if (buf[sStart] === 10 || buf[sStart] === 13) sStart += 1;
      const sEnd = s.indexOf("endstream", sStart);
      if (sEnd !== -1) {
        let slice = buf.subarray(sStart, sEnd);
        while (slice.length && (slice[slice.length - 1] === 10 || slice[slice.length - 1] === 13)) {
          slice = slice.subarray(0, slice.length - 1);
        }
        streamData = slice;
      }
    }
    objects.set(objNum, { dict, streamData });
  }
  return objects;
}

function inflateObj(obj) {
  if (!obj || !obj.streamData) return null;
  if (/\/FlateDecode\b/.test(obj.dict)) {
    try { return zlib.inflateSync(obj.streamData); } catch { return null; }
  }
  return obj.streamData;
}

function decodeHexUtf16(hex) {
  let out = "";
  for (let i = 0; i < hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return out;
}

function parseCMap(cmapStr) {
  const map = new Map();
  let m;
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((m = bfcharRe.exec(cmapStr)) !== null) {
    let p;
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    while ((p = pairRe.exec(m[1])) !== null) map.set(p[1].toUpperCase(), decodeHexUtf16(p[2]));
  }
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(cmapStr)) !== null) {
    let r;
    const lineRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
    while ((r = lineRe.exec(m[1])) !== null) {
      const start = parseInt(r[1], 16);
      const end = parseInt(r[2], 16);
      const width = r[1].length;
      if (r[3]) {
        let dst = parseInt(r[3], 16);
        for (let code = start; code <= end; code++) {
          map.set(code.toString(16).toUpperCase().padStart(width, "0"), String.fromCodePoint(dst++));
        }
      } else if (r[4]) {
        const arr = r[4].match(/<([0-9A-Fa-f]+)>/g) || [];
        for (let i = 0; i < arr.length; i++) {
          map.set((start + i).toString(16).toUpperCase().padStart(width, "0"), decodeHexUtf16(arr[i].slice(1, -1)));
        }
      }
    }
  }
  return map;
}

function decodeHexString(hex, cmap) {
  if (!cmap || cmap.size === 0) return Buffer.from(hex, "hex").toString("latin1");
  const clean = hex.replace(/\s+/g, "").toUpperCase();
  const keyLen = cmap.keys().next().value.length;
  let out = "";
  for (let i = 0; i + keyLen <= clean.length; i += keyLen) {
    const k = clean.slice(i, i + keyLen);
    if (cmap.has(k)) out += cmap.get(k);
  }
  return out;
}

function parsePdfPages(buf) {
  const objects = extractPdfObjects(buf);
  const pages = [];
  for (const [, obj] of objects) {
    if (!/\/Type\s*\/Page\b/.test(obj.dict) || /\/Type\s*\/Pages\b/.test(obj.dict)) continue;
    const fontCMaps = new Map();
    let resDictStr = obj.dict;
    const resRef = obj.dict.match(/\/Resources\s+(\d+)\s+0\s+R/);
    if (resRef && objects.has(Number(resRef[1]))) resDictStr = objects.get(Number(resRef[1])).dict;
    const resFontObj = resDictStr.match(/\/Font\s+(\d+)\s+0\s+R/);
    let fontDictStr = "";
    if (resFontObj && objects.has(Number(resFontObj[1]))) fontDictStr = objects.get(Number(resFontObj[1])).dict;
    else {
      const inlineFont = resDictStr.match(/\/Font\s*<<([\s\S]*?)>>/);
      if (inlineFont) fontDictStr = inlineFont[1];
    }
    const fRe = /\/([A-Za-z0-9_+-]+)\s+(\d+)\s+0\s+R/g;
    let fm;
    while ((fm = fRe.exec(fontDictStr)) !== null) {
      const fObj = objects.get(Number(fm[2]));
      if (!fObj) continue;
      const tu = fObj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
      if (tu && objects.has(Number(tu[1]))) {
        const cmBuf = inflateObj(objects.get(Number(tu[1])));
        if (cmBuf) fontCMaps.set(fm[1], parseCMap(cmBuf.toString("latin1")));
      }
    }
    const contRef = obj.dict.match(/\/Contents\s+(\d+)\s+0\s+R/);
    if (!contRef || !objects.has(Number(contRef[1]))) continue;
    const cBuf = inflateObj(objects.get(Number(contRef[1])));
    if (!cBuf) continue;
    const content = cBuf.toString("latin1");
    let curFont = null, tmX = 0, tmY = 0;
    const items = [];
    const btRe = /BT([\s\S]*?)ET/g;
    let btm;
    while ((btm = btRe.exec(content)) !== null) {
      const tokRe = /\/([A-Za-z0-9_+-]+)\s+[\d.]+\s+Tf|(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+Tm|(-?[\d.]+)\s+(-?[\d.]+)\s+T[dD]|<([0-9A-Fa-f]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ|\(([^)]*)\)\s*Tj/g;
      let t;
      while ((t = tokRe.exec(btm[1])) !== null) {
        if (t[1]) curFont = t[1];
        else if (t[6] !== undefined) { tmX = parseFloat(t[6]); tmY = parseFloat(t[7]); }
        else if (t[8] !== undefined) { tmX += parseFloat(t[8]); tmY += parseFloat(t[9]); }
        else if (t[10]) {
          const str = decodeHexString(t[10], fontCMaps.get(curFont)).trim();
          if (str) items.push({ x: tmX, y: tmY, text: str });
        } else if (t[11]) {
          let str = "";
          const subRe = /<([0-9A-Fa-f]+)>|\(([^)]*)\)/g;
          let sm;
          while ((sm = subRe.exec(t[11])) !== null) {
            if (sm[1]) str += decodeHexString(sm[1], fontCMaps.get(curFont));
            else if (sm[2]) str += sm[2];
          }
          str = str.trim();
          if (str) items.push({ x: tmX, y: tmY, text: str });
        } else if (t[12]) {
          const str = t[12].trim();
          if (str) items.push({ x: tmX, y: tmY, text: str });
        }
      }
    }
    pages.push(items);
  }
  return pages;
}

function normalizeRoom(s) {
  return s.replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").trim();
}

function normalizeTimeRange(timeStr) {
  const m = timeStr.replace(/\u00a0/g, " ").replace(/[–—−]/g, "-").replace(/\s+/g, "").match(/^(\d{2})[:.](\d{2})-(\d{2})[:.](\d{2})$/);
  return m ? { baslangic: `${m[1]}:${m[2]}`, bitis: `${m[3]}:${m[4]}` } : null;
}

function parseTrDate(text, baseYear, nextYear) {
  const m = text.replace(/\u00a0/g, " ").trim().match(/^(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)(?:\s+(\d{4}))?$/);
  if (!m) return null;
  const mm = TR_MONTHS[m[2].toLocaleLowerCase("tr-TR")];
  if (!mm) return null;
  const yyyy = m[3] || (Number(mm) <= 7 ? String(nextYear) : String(baseYear));
  return `${yyyy}-${mm}-${m[1].padStart(2, "0")}`;
}

function parseExams(buf) {
  const pages = parsePdfPages(buf);
  let preparedDate = "", baseYear = new Date().getFullYear(), nextYear = baseYear + 1;
  for (const items of pages) {
    for (const it of items) {
      const text = it.text.replace(/\u00a0/g, " ");
      const pm = text.match(/(\d{1,2}\s+[A-Za-zÇĞİÖŞÜçğıöşü]+\s+\d{4})\s*tarihli\s*program/i);
      if (pm && !preparedDate) { preparedDate = pm[1]; }
      const ay = text.match(/(\d{4})\s*[–—-]\s*(\d{4})\s*Güz/i);
      if (ay) { baseYear = Number(ay[1]); nextYear = Number(ay[2]); }
    }
  }
  const exams = [];
  let curDate = null, curTime = null;
  for (const items of pages) {
    if (!items.some((it) => /İktisat\s*\(\s*Türkçe\s*\)\s*Lisans/i.test(it.text.replace(/\u00a0/g, " ")))) continue;
    const dateMarks = items.filter((it) => it.x < 85).map((it) => ({ y: it.y, iso: parseTrDate(it.text, baseYear, nextYear) })).filter((d) => d.iso).sort((a, b) => b.y - a.y);
    const timeMarks = items.filter((it) => it.x >= 85 && it.x < 155).map((it) => ({ y: it.y, range: normalizeTimeRange(it.text) })).filter((t) => t.range).sort((a, b) => b.y - a.y);
    const anchors = items.filter((it) => it.x >= 155 && it.x < 200 && /^[A-ZÇĞİÖŞÜ]{2,5}\d{3}$/.test(it.text.trim())).sort((a, b) => b.y - a.y);
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      const code = anchor.text.trim();
      const ld = dateMarks.filter((d) => d.y >= anchor.y - 6).sort((a, b) => a.y - b.y)[0];
      const rd = ld ? ld.iso : curDate;
      if (ld) curDate = ld.iso;
      const lt = timeMarks.filter((t) => t.y >= anchor.y - 6).sort((a, b) => a.y - b.y)[0];
      const rt = lt ? lt.range : curTime;
      if (lt) curTime = lt.range;
      if (!TARGET_CODES.has(code)) continue;
      const prevY = i > 0 ? anchors[i - 1].y : anchor.y + 40;
      const nextY = i + 1 < anchors.length ? anchors[i + 1].y : anchor.y - 40;
      const band = items.filter((it) => it.y <= Math.min(anchor.y + 6, prevY - 4) && it.y >= Math.max(anchor.y - 30, nextY + 4));
      const titleText = band.filter((it) => it.x >= 200 && it.x < 355).sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x)).map((it) => it.text.replace(/\u00a0/g, " ")).join(" ");
      const subeMatch = titleText.match(/şube\s*(\d+)/i);
      const hoca = band.filter((it) => it.x >= 355 && it.x < 465).sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x)).map((it) => it.text.replace(/\u00a0/g, " ")).join(" ").trim();
      const salon = normalizeRoom(band.filter((it) => it.x >= 465 && !/Salon/i.test(it.text)).sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x)).map((it) => it.text.replace(/\u00a0/g, " ")).join(" "));
      if (rd && rt && salon) {
        exams.push({ kod: code, sube: subeMatch ? subeMatch[1] : "", hoca, tarih: rd, baslangic: rt.baslangic, bitis: rt.bitis, salon });
      }
    }
  }
  return { exams, preparedDate };
}

(async () => {
  const checkedAt = getIstanbulTimestamp();
  const data = readData();
  const html = (await fetchUrl(HOMEPAGE_URL)).toString("utf8");
  const pdfUrl = findFinalPdfUrl(html);
  const pdfBuf = await fetchUrl(pdfUrl);
  const { exams: parsed, preparedDate } = parseExams(pdfBuf);
  const changes = [];
  let checkedCount = 0;

  for (const ex of data.sinavlar || []) {
    if (!TARGET_CODES.has(ex.kod)) continue;
    const cands = parsed.filter((p) => p.kod === ex.kod);
    if (!cands.length) continue;
    const found = (ex.sube && cands.find((c) => c.sube === ex.sube)) || cands[0];
    checkedCount++;
    const diffs = [];
    if (ex.tarih !== found.tarih) { diffs.push(`tarih ${ex.tarih} → ${found.tarih}`); ex.tarih = found.tarih; }
    if (ex.baslangic !== found.baslangic) { diffs.push(`başlangıç ${ex.baslangic} → ${found.baslangic}`); ex.baslangic = found.baslangic; }
    if (ex.bitis !== found.bitis) { diffs.push(`bitiş ${ex.bitis} → ${found.bitis}`); ex.bitis = found.bitis; }
    if (normalizeRoom(ex.salon || "") !== normalizeRoom(found.salon)) { diffs.push(`salon "${ex.salon}" → "${found.salon}"`); ex.salon = found.salon; }
    if (diffs.length) {
      ex.durum = "guncellendi";
      changes.push(`${ex.kod}: ${diffs.join(", ")}`);
    }
  }

  if (checkedCount < 6) {
    console.error(`Eksik ders okundu: ${checkedCount}/6`);
    process.exit(1);
  }

  const fileName = path.basename(decodeURIComponent(new URL(pdfUrl).pathname));
  const prepInfo = preparedDate ? `, PDF: ${preparedDate}` : "";
  const ozet = changes.length
    ? `Değişiklik bulundu ve güncellendi (${fileName}${prepInfo}): ${changes.join(" | ")}`
    : `econ.hacettepe.edu.tr (${fileName}${prepInfo}) kontrol edildi; 6 bölüm dersinin tamamı birebir eşleşiyor.`;

  if (changes.length) data.guncelleme_notu = `${checkedAt} kontrolünde değişiklik tespit edildi: ${changes.join(" | ")}`;
  data.kontroller = [{ zaman: checkedAt, durum: changes.length ? "degisti" : "degisiklik_yok", ozet }, ...(data.kontroller || [])].slice(0, 20);
  writeData(data);
  console.log(ozet);
})();
