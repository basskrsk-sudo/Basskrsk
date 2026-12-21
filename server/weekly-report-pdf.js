'use strict';
// Pure PDF renderer. Deliberately never imports ./db: worker startup must not
// repeat schema migrations or open a second writable SQLite connection.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

function findFont() {
  const candidates = [
    process.env.REPORT_FONT_PATH,
    '/usr/share/fonts/dejavu/DejaVuSans.ttf',           // Alpine (пакет font-dejavu)
    '/usr/share/fonts/ttf-dejavu/DejaVuSans.ttf',       // старые Alpine / Arch
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',  // Debian / Ubuntu
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found) return found;
  // Запасной вариант: ищем DejaVuSans.ttf рекурсивно по стандартным папкам
  // шрифтов — на случай, если пакет в очередной версии ОС переедет в новый путь.
  for (const dir of ['/usr/share/fonts', '/usr/local/share/fonts']) {
    const hit = findFontRecursive(dir, 'DejaVuSans.ttf', 4);
    if (hit) return hit;
  }
  throw new Error('Шрифт DejaVu Sans для PDF не найден');
}

function findFontRecursive(dir, name, depth) {
  if (depth < 0) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    const full = dir + '/' + entry.name;
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const hit = findFontRecursive(full, name, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

function mvgEscape(value) { return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, ' '); }
const {WeeklyPageBase,buildWeeklyPages}=require('./weekly-report-layout.cjs');

class ReportPage extends WeeklyPageBase {
  constructor(font, title, subtitle) {
    super();
    this.font = font;
    this.commands = [
      'push graphic-context', 'viewbox 0 0 1240 1754', "fill '#F7F5EF'", 'rectangle 0,0 1240,1754',
      "fill '#1C3A2F'", 'rectangle 0,0 1240,175', "font '" + mvgEscape(font) + "'",
    ];
    this.text(62, 78, title, 38, '#FFFFFF');
    this.text(62, 128, subtitle, 22, '#D9F0E5');
  }
  rect(x1, y1, x2, y2, fill, radius) {
    this.commands.push("fill '" + fill + "'", radius ? 'roundrectangle ' + [x1,y1,x2,y2,radius,radius].join(',') : 'rectangle ' + [x1,y1,x2,y2].join(','));
  }
  text(x, y, value, size, color, bold) {
    this.commands.push("font '" + mvgEscape(this.font) + "'", 'font-size ' + size, "fill '" + (color || '#2A2218') + "'", 'font-weight ' + (bold ? 700 : 400), "text " + x + ',' + y + " '" + mvgEscape(value) + "'");
  }
  finish() { return this.commands.concat(['pop graphic-context']).join('\n'); }
}

function buildPdfPages(report,font){return buildWeeklyPages(report,font,ReportPage);}

function imageMagickCommand() {
  if (spawnSync('convert', ['-version'], { stdio: 'ignore' }).status === 0) return 'convert';
  if (spawnSync('magick', ['-version'], { stdio: 'ignore' }).status === 0) return 'magick';
  throw new Error('ImageMagick не найден — PDF не может быть сформирован');
}

// Собираем PDF сами из JPEG-страниц. Это намеренно не поручается ImageMagick:
// в серверных сборках его security policy нередко запрещает PDF-кодер, даже
// когда Ghostscript установлен. JPEG поддерживается тем же ImageMagick,
// который уже обязателен для фотографий товаров, а простой PDF-контейнер не
// требует дополнительных npm-пакетов или системных делегатов.
function writePdfFromJpegs(jpegPaths, outputPath) {
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const objects = [];
  const pageRefs = jpegPaths.map((_, index) => 3 + index * 3);
  objects.push(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'));
  objects.push(Buffer.from(
    '<< /Type /Pages /Kids [' + pageRefs.map((id) => id + ' 0 R').join(' ') + '] /Count ' + jpegPaths.length + ' >>',
    'ascii'
  ));

  jpegPaths.forEach((jpegPath, index) => {
    const pageId = 3 + index * 3;
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const imageName = 'Im' + (index + 1);
    const image = fs.readFileSync(jpegPath);
    const paint = Buffer.from(
      'q\n' + pageWidth + ' 0 0 ' + pageHeight + ' 0 0 cm\n/' + imageName + ' Do\nQ\n',
      'ascii'
    );
    objects.push(Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageWidth + ' ' + pageHeight + '] ' +
      '/Resources << /XObject << /' + imageName + ' ' + imageId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>',
      'ascii'
    ));
    objects.push(Buffer.concat([
      Buffer.from('<< /Length ' + paint.length + ' >>\nstream\n', 'ascii'),
      paint,
      Buffer.from('endstream', 'ascii'),
    ]));
    objects.push(Buffer.concat([
      Buffer.from(
        '<< /Type /XObject /Subtype /Image /Width 1240 /Height 1754 /ColorSpace /DeviceRGB ' +
        '/BitsPerComponent 8 /Filter /DCTDecode /Length ' + image.length + ' >>\nstream\n',
        'ascii'
      ),
      image,
      Buffer.from('\nendstream', 'ascii'),
    ]));
  });

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  const offsets = [0];
  let length = chunks[0].length;
  objects.forEach((object, index) => {
    offsets.push(length);
    const wrapped = Buffer.concat([
      Buffer.from((index + 1) + ' 0 obj\n', 'ascii'), object, Buffer.from('\nendobj\n', 'ascii'),
    ]);
    chunks.push(wrapped);
    length += wrapped.length;
  });
  const xrefOffset = length;
  const xref = ['xref', '0 ' + (objects.length + 1), '0000000000 65535 f '];
  for (let id = 1; id <= objects.length; id += 1) {
    xref.push(String(offsets[id]).padStart(10, '0') + ' 00000 n ');
  }
  chunks.push(Buffer.from(
    xref.join('\n') + '\ntrailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\n' +
    'startxref\n' + xrefOffset + '\n%%EOF\n',
    'ascii'
  ));
  fs.writeFileSync(outputPath, Buffer.concat(chunks));
}


/**
 * Assemble JPEG-backed PDFs without blocking the HTTP event loop on disk I/O
 * or buffering every page in the Node.js heap. Same binary layout as the
 * legacy synchronous builder, which still runs in the weekly-report worker.
 */
async function writePdfFromJpegsAsync(jpegPaths, outputPath, {checkpoint=()=>{}}={}) {
  if (!Array.isArray(jpegPaths)) throw new TypeError('JPEG pages must be an array');
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const pageRefs = jpegPaths.map((_, index) => 3 + index * 3);
  const objectCount = 2 + jpegPaths.length * 3;
  const offsets = [0];
  const writer = await fs.promises.open(outputPath, 'w', 0o600);
  let position = 0, completed = false;

  async function emit(data) {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'ascii');
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await writer.write(buffer, offset, buffer.length - offset, null);
      if (bytesWritten <= 0) throw new Error('PDF write did not make progress');
      offset += bytesWritten;
      position += bytesWritten;
    }
  }
  async function pdfObject(id, contents) {
    offsets[id] = position;
    await emit(id + ' 0 obj\n');
    await contents();
    await emit('\nendobj\n');
  }

  try {
    await emit(Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary'));
    await pdfObject(1, () => emit('<< /Type /Catalog /Pages 2 0 R >>'));
    await pdfObject(2, () => emit(
      '<< /Type /Pages /Kids [' + pageRefs.map((id) => id + ' 0 R').join(' ') +
      '] /Count ' + jpegPaths.length + ' >>'
    ));

    for (let index = 0; index < jpegPaths.length; index++) {
      checkpoint();
      const pageId = 3 + index * 3;
      const contentId = pageId + 1;
      const imageId = pageId + 2;
      const imageName = 'Im' + (index + 1);
      const paint = Buffer.from(
        'q\n' + pageWidth + ' 0 0 ' + pageHeight + ' 0 0 cm\n/' + imageName + ' Do\nQ\n', 'ascii'
      );
      await pdfObject(pageId, () => emit(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageWidth + ' ' + pageHeight + '] ' +
        '/Resources << /XObject << /' + imageName + ' ' + imageId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>'
      ));
      await pdfObject(contentId, async () => {
        await emit('<< /Length ' + paint.length + ' >>\nstream\n');
        await emit(paint);
        await emit('endstream');
      });
      await pdfObject(imageId, async () => {
        const stat = await fs.promises.stat(jpegPaths[index]);
        await emit(
          '<< /Type /XObject /Subtype /Image /Width 1240 /Height 1754 /ColorSpace /DeviceRGB ' +
          '/BitsPerComponent 8 /Filter /DCTDecode /Length ' + stat.size + ' >>\nstream\n'
        );
        // Fixed-size chunks: a multi-page report must not buffer all JPEGs
        // and the final PDF in RAM at once.
        const input = fs.createReadStream(jpegPaths[index], { highWaterMark: 64 * 1024 });
        for await (const chunk of input) await emit(chunk);
        await emit('\nendstream');
      });
    }

    const xrefOffset = position;
    const xref = ['xref', '0 ' + (objectCount + 1), '0000000000 65535 f '];
    for (let id = 1; id <= objectCount; id++) {
      xref.push(String(offsets[id]).padStart(10, '0') + ' 00000 n ');
    }
    await emit(
      xref.join('\n') + '\ntrailer\n<< /Size ' + (objectCount + 1) + ' /Root 1 0 R >>\n' +
      'startxref\n' + xrefOffset + '\n%%EOF\n'
    );
    completed = true;
  } finally {
    await writer.close();
    if (!completed) await fs.promises.unlink(outputPath).catch(() => {});
  }
}

function renderReportJpegs(report,tempDir,checkpoint=()=>{}){
  checkpoint();
  const font=findFont();
  const command=imageMagickCommand();
  const pageMvgs=buildPdfPages(report,font);
  const pageJpegs=[];
  pageMvgs.forEach((content,index)=>{
    checkpoint();
    const mvgPath=path.join(tempDir,'page-'+index+'.mvg');
    const jpegPath=path.join(tempDir,'page-'+index+'.jpg');
    fs.writeFileSync(mvgPath,content,'utf8');
    execFileSync(command,[
      'mvg:'+mvgPath,'-background','white','-alpha','remove','-strip','-quality','90',jpegPath,
    ],{
      stdio:'pipe',
      timeout:60000,
      env:{...process.env,MAGICK_MEMORY_LIMIT:'32MiB',MAGICK_MAP_LIMIT:'32MiB',
        MAGICK_DISK_LIMIT:'512MiB',MAGICK_THREAD_LIMIT:'1'},
    });
    checkpoint();
    pageJpegs.push(jpegPath);
  });
  return pageJpegs;
}
// Keep the historical synchronous entry point for compatibility. Production
// weekly reports use the streaming writer below in their own worker.
function buildPdf(report,outputPath){
  const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),'taiga-weekly-report-'));
  try{writePdfFromJpegs(renderReportJpegs(report,tempDir),outputPath);}
  finally{fs.rmSync(tempDir,{recursive:true,force:true});}
}
// Write next to the destination and atomically replace it only on success.
// A failed memory checkpoint must not truncate an already archived report.
async function writePdfFromJpegsAtomic(jpegs,outputPath,{checkpoint=()=>{}}={}){
  const directory=await fs.promises.mkdtemp(path.join(path.dirname(path.resolve(outputPath)),'.hm-weekly-pdf-'));
  try{
    const staging=path.join(directory,'report.pdf');
    await writePdfFromJpegsAsync(jpegs,staging,{checkpoint});
    checkpoint();
    await fs.promises.rename(staging,outputPath);
  }finally{await fs.promises.rm(directory,{recursive:true,force:true});}
}
async function buildPdfAsync(report,outputPath,{checkpoint=()=>{}}={}){
  const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),'taiga-weekly-report-'));
  try{
    const jpegs=renderReportJpegs(report,tempDir,checkpoint);
    await writePdfFromJpegsAtomic(jpegs,outputPath,{checkpoint});
  }finally{await fs.promises.rm(tempDir,{recursive:true,force:true});}
}

module.exports={findFont,writePdfFromJpegs,writePdfFromJpegsAsync,writePdfFromJpegsAtomic,buildPdf,buildPdfAsync,buildPdfPages};
