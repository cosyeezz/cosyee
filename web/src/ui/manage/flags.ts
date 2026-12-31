// 与拓扑原有插画相同的 30 × 20 画布。仅在模块加载时拼静态图形，不拼接接口数据。
const red = '#dc3545', blue = '#19448e', green = '#128253', gold = '#ffce36', white = '#fff';
const rect = (fill: string, x = 0, y = 0, w = 30, h = 20) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;
const path = (fill: string, d: string) => `<path fill="${fill}" d="${d}"/>`;
const circle = (fill: string, x: number, y: number, r: number) => `<circle fill="${fill}" cx="${x}" cy="${y}" r="${r}"/>`;
const bands = (...colors: string[]) => colors.map((c, i) => rect(c, 0, i * 20 / colors.length)).join('');
const vertical = (...colors: string[]) => colors.map((c, i) => rect(c, i * 30 / colors.length)).join('');
const star = (c: string, x: number, y: number, size: number) => `<g transform="translate(${x} ${y}) scale(${size})">${path(c, 'M0-1 .23-.31 .95-.31 .37.12 .59.81 0 .38-.59.81-.37.12-.95-.31-.23-.31Z')}</g>`;
const cross = (c: string, width: number, x = 10) => rect(c, x - width / 2, 0, width) + rect(c, 0, 10 - width / 2, 30, width);
const jack = rect(blue) + '<path d="M0 0L30 20M0 20L30 0" stroke="white" stroke-width="4"/><path d="M0 0L30 20M0 20L30 0" stroke="#db3044" stroke-width="1.5"/>' + cross(white, 6, 15) + cross(red, 3.5, 15);
const pacific = rect(blue) + `<g transform="scale(.5)">${jack}</g>`;
const southern = (nz: boolean) => [[22,4],[18,9],[27,8],[22,16],...(nz ? [] : [[25,12]])].map(([x,y]) => star(white, x!, y!, 2) + (nz ? star(red, x!, y!, 1.4) : '')).join('');
const crescent = (c: string, bg: string) => circle(c, 12, 10, 5.5) + circle(bg, 13.6, 10, 4.4);
const petals = Array.from({length: 5}, (_, i) => `<path fill="white" transform="rotate(${72*i} 15 10)" d="M15 10Q10 5 16 2Q14 4 16 6Q17 8 15 10"/>`).join('');
const tri = (a: string,b: string,c: string) => bands(a,b,c);
export const extraFlags = {
  hk: rect(red) + petals,
  tw: rect(red) + rect(blue,0,0,15,10) + Array.from({length:12},(_,i) => `<path fill="white" transform="rotate(${i*30} 7.5 5)" d="M7.5 1L7 2.7H8Z"/>`).join('') + circle(white,7.5,5,2),
  kr: rect(white) + circle(red,15,10,5) + path(blue,'M10 10a2.5 2.5 0 0 0 5 0a2.5 2.5 0 0 1 5 0a5 5 0 0 1-10 0') + '<path stroke="#151515" d="M3 6l3-4M5 7l3-4M7 8l3-4M20 16l3-4M22 17l3-4M24 18l3-4M3 14l3 4M5 13l3 4M7 12l3 4M20 4l3 4M22 3l3 4M24 2l3 4"/><path stroke="white" d="M21 14l5 2M21 6l1-1M25 4l1-1M6 15l1-1"/>',
  gb: jack, de: tri('#171717',red,gold), fr: vertical(blue,white,red), nl: tri('#ba303c',white,blue),
  ca: rect(red) + rect(white,7,0,16) + path(red,'M15 2l2 4 2-1-1 5 3-2 1 4-6 2v4h-2v-4l-6-2 1-4 3 2-1-5 2 1Z'),
  au: pacific + star(white,7,15,3.5) + southern(false), nz: pacific + southern(true),
  in: tri('#ff9933',white,green) + circle(blue,15,10,2.9) + circle(white,15,10,2.1) + circle(blue,15,10,1),
  tr: rect(red) + crescent(white,red) + star(white,19,10,3), ru: tri(white,blue,red),
  br: rect(green) + path(gold,'M2 10 15 2 28 10 15 18Z') + circle(blue,15,10,5) + path(white,'M10 8Q16 8 20 12V13Q15 9 10 9Z'),
  ar: tri('#78bbed',white,'#78bbed') + circle(gold,15,10,2.7), vn: rect(red) + star(gold,15,10,7),
  th: rect(red) + rect(white,0,3,30,14) + rect('#302d62',0,6,30,8),
  my: bands(...Array.from({length:14},(_,i) => i%2 ? white : red)) + rect(blue,0,0,15,11.5) + `<g transform="translate(-2 0) scale(.57)">${crescent(gold,blue)}${star(gold,21,10,5)}</g>`,
  ph: bands(blue,red) + path(white,'M0 0 15 10 0 20Z') + circle(gold,5,10,2.6) + star(gold,2,3,1.4) + star(gold,2,17,1.4) + star(gold,12,10,1.4),
  id: bands(red,white), it: vertical(green,white,red), es: rect(red) + rect(gold,0,5,30,10) + path('#ba3336','M7 8h4v4l-2 1-2-1Z'),
  ch: rect(red) + path(white,'M13 3h4v5h5v4h-5v5h-4v-5H8V8h5Z'), se: rect('#076ca5') + cross(gold,4), pl: bands(white,red), ua: bands('#1476ce',gold),
  ae: tri(green,white,'black') + rect(red,0,0,8), il: rect(white) + rect(blue,0,2,30,2) + rect(blue,0,16,30,2) + '<path fill="none" stroke="#19448e" stroke-width="1.2" d="M15 5 20 13H10ZM15 15 10 7H20Z"/>',
  za: bands(red,blue) + path(white,'M0-4 15 6H30V14H15L0 24Z') + path(green,'M0-2 14 8H30V12H14L0 22Z') + path(gold,'M0 2 11 10 0 18Z') + path('black','M0 4 8 10 0 16Z'),
  ie: vertical(green,white,'#ff8b34'), fi: rect(white) + cross(blue,5), no: rect(red) + cross(white,6) + cross(blue,3), dk: rect(red) + cross(white,3),
  at: tri(red,white,red), be: vertical('black',gold,red), cz: bands(white,red) + path(blue,'M0 0 15 10 0 20Z'), ro: vertical(blue,gold,red), hu: tri(red,white,green),
  pt: rect(red) + rect('#016939',0,0,12) + circle(gold,12,10,5) + path(white,'M9 7h6v5l-3 2-3-2Z') + circle(red,12,10,1.8),
  mx: vertical(green,white,red) + circle(green,15,11,3.6) + circle(white,15,10,3) + path('#95602a','M12 8h6v4l-4-1Z'),
  cl: bands(white,red) + rect(blue,0,0,10,10) + star(white,5,5,3.5), kz: rect('#00abc2') + rect(gold,2,1,1.5,18) + circle(gold,16,8,4) + path(gold,'M8 12Q16 16 24 12L16 17Z'),
  mo: rect('#00785e') + path(white,'M6 10Q10 9 13 11L15 6 17 11Q20 9 24 10Q15 19 6 10M9 15H21L18 17H12Z') + [7,11,15,19,23].map(x => star(gold,x,3+Math.abs(15-x)/2,x===15?2.2:1.4)).join(''),
  cn: rect('#e62f24') + star(gold,5,5,3.6) + [[10,2],[12,4],[12,7],[10,9]].map(([x,y]) => star(gold,x!,y!,1.2)).join(''),
};

const names = new Intl.DisplayNames('zh-CN', { type: 'region' });
export const extraPlaces = Object.fromEntries(Object.keys(extraFlags).map(key => {
  const code = key.toUpperCase();
  return [key, { country: names.of(code) ?? code, city: '', code }];
})) as Record<keyof typeof extraFlags, { country: string; city: string; code: string }>;
