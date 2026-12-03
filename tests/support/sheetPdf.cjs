// A made-up entry sheet as the tracks' generator writes it: text placed with Tm/TJ, in Flate + ASCII85 streams.
const { deflateSync } = require('node:zlib');

function ascii85(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i += 4) {
    const part = buf.subarray(i, i + 4);
    let n = 0;
    for (let k = 0; k < 4; k++) n = n * 256 + (part[k] ?? 0);
    if (n === 0 && part.length === 4) { out += 'z'; continue; }
    let five = '';
    for (let k = 0; k < 5; k++) { five = String.fromCharCode(33 + (n % 85)) + five; n = Math.floor(n / 85); }
    out += five.slice(0, part.length + 1);
  }
  return out + '~>';
}
const text = (x, y, s) => `1 0 0 1 ${x.toFixed(1)} ${y.toFixed(3)} Tm [${s.split(' ').map((w) => `(${w.replace(/[\\()]/g, '\\$&')})`).join(' -228.0 ')} ] TJ\n`;
/** lines: each an array of [x, text]; a line "right" starts the right column at the top. */
exports.sheetPdf = (lines) => {
  let y = 940;
  let page = 'BT\n/F20 8.0 Tf\n';
  for (const line of lines) {
    if (line === 'right') { y = 940; continue; }
    // Prices sit a little higher than the rest of their line, as on the real ones.
    for (const [x, s] of line) page += text(x, /^\$/.test(s) ? y + 0.4 : y, s);
    y -= 9.9;
  }
  const stream = ascii85(deflateSync(Buffer.from(page + 'ET', 'latin1')));
  return Buffer.from(`%PDF-1.3\n5 0 obj\n<< /Length ${stream.length} /Filter [ /ASCII85Decode /FlateDecode ]\n >>\nstream\n${stream}\nendstream\nendobj\n`, 'latin1');
};
