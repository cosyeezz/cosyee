const names: Record<string, string> = {
  US: '美国|美國|美西|美东|洛杉矶|旧金山|纽约|西雅图|圣何塞|芝加哥|达拉斯|United States|USA|America|Los Angeles|San Francisco|New York|Seattle|San Jose|Chicago|Dallas|LAX|SFO|NYC',
  JP: '日本|东京|東京|大阪|横滨|Japan|Tokyo|Osaka|Yokohama|NRT',
  SG: '新加坡|狮城|獅城|Singapore|SIN', HK: '香港|港岛|Hong Kong|Hongkong|HKG',
  TW: '台湾|台灣|臺灣|台北|臺北|高雄|Taiwan|Taipei|Kaohsiung|TPE', KR: '韩国|韓國|首尔|首爾|釜山|South Korea|Korea|Seoul|Busan',
  GB: '英国|英國|伦敦|倫敦|曼彻斯特|United Kingdom|Great Britain|Britain|England|London|Manchester|UK',
  DE: '德国|德國|法兰克福|柏林|Germany|Frankfurt|Berlin', FR: '法国|法國|巴黎|France|Paris',
  NL: '荷兰|荷蘭|阿姆斯特丹|Netherlands|Holland|Amsterdam', CA: '加拿大|多伦多|温哥华|蒙特利尔|Canada|Toronto|Vancouver|Montreal',
  AU: '澳大利亚|澳洲|悉尼|雪梨|墨尔本|Australia|Sydney|Melbourne', IN: '印度(?!尼西亚)|孟买|新德里|班加罗尔|India|Mumbai|Delhi|Bangalore',
  TR: '土耳其|伊斯坦布尔|Turkey|Türkiye|Istanbul', BR: '巴西|圣保罗|Brazil|São Paulo|Sao Paulo', RU: '俄罗斯|俄羅斯|莫斯科|圣彼得堡|Russia|Moscow|Saint Petersburg',
  TH: '泰国|泰國|曼谷|Thailand|Bangkok', VN: '越南|河内|胡志明|Vietnam|Hanoi|Ho Chi Minh', MY: '马来西亚|馬來西亞|吉隆坡|Malaysia|Kuala Lumpur',
  PH: '菲律宾|菲律賓|马尼拉|Philippines|Manila', ID: '印度尼西亚|印尼|雅加达|Indonesia|Jakarta', AR: '阿根廷|布宜诺斯艾利斯|Argentina|Buenos Aires',
  CH: '瑞士|苏黎世|日内瓦|Switzerland|Zurich|Zürich|Geneva', SE: '瑞典|斯德哥尔摩|Sweden|Stockholm', IT: '意大利|義大利|米兰|罗马|Italy|Milan|Rome',
  ES: '西班牙|马德里|巴塞罗那|Spain|Madrid|Barcelona', PL: '波兰|波蘭|华沙|Poland|Warsaw', FI: '芬兰|芬蘭|赫尔辛基|Finland|Helsinki',
  NO: '挪威|奥斯陆|Norway|Oslo', IE: '爱尔兰|愛爾蘭|都柏林|Ireland|Dublin', AE: '阿联酋|阿聯酋|迪拜|杜拜|阿布扎比|United Arab Emirates|UAE|Dubai|Abu Dhabi',
  ZA: '南非|约翰内斯堡|开普敦|South Africa|Johannesburg|Cape Town', UA: '乌克兰|烏克蘭|基辅|Ukraine|Kyiv|Kiev',
  MO: '澳门|澳門|Macau|Macao', CN: '中国大陆|中国内地|北京|上海|广州|深圳|China|Beijing|Shanghai', NZ: '新西兰|奥克兰|New Zealand|Auckland',
};
const patterns = Object.entries(names).map(([code, text]) => [code, new RegExp(text.split('|').map(s =>
  /^[A-Z]/.test(s) ? `(?<![a-z])${s}(?![a-z])` : s).join('|'), 'i')] as const);

export function regionOf(name: string): string | undefined {
  const flag = name.match(/[🇦-🇿]{2}/u)?.[0];
  if (flag) {
    const code = [...flag].map(c => String.fromCharCode(c.codePointAt(0)! - 0x1f1e6 + 65)).join('');
    if (Object.hasOwn(names, code)) return code;
  }
  for (const [code, pattern] of patterns) if (pattern.test(name)) return code;
  for (const match of name.matchAll(/(?<![a-z0-9])[a-z]{2}(?![a-z0-9])/gi)) {
    const code = match[0].toUpperCase();
    if (!Object.hasOwn(names, code)) continue;
    if (/^(IN|IT|NO|ID)$/.test(code) && (code !== match[0] || !new RegExp(`(?:^|[\\[【(])${code}(?:$|[\\]】)]|[-_ .#]*\\d|[-_|])`).test(name.trim()))) continue;
    return code;
  }
}
