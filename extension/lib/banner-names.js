// 由 godfat 卡池名稱推導論壇慣用簡稱（純函式）
// godfat 名稱文案每期會變、gacha ID 也不穩定，故以「名稱關鍵字」比對；
// 規則依序比對，較特定者排前面。未命中則去罐頭字＋截斷。

const RULES = [
  // 祭典（三種只差一字，需精確比對；放最前面）
  [/超級貓咪祭/, '超級祭'], // 白藍眼
  [/特級貓咪祭/, '特級祭'], // 黑藍眼
  [/超極貓咪祭/, '超極祭'], // 黑白藍眼
  [/超國王祭/, '超國王祭'],
  [/女王祭/, '女王祭'],
  // 常駐轉蛋
  [/白金轉蛋/, '白金'],
  [/傳說轉蛋/, '黑金'],
  // 季節限定（白色情人節需在「情人節」之前）
  [/白色情人節/, '白色情人節'],
  [/情人節/, '情人節'],
  [/萬聖/, '萬聖節'],
  [/聖誕/, '聖誕節'],
  [/復活節/, '復活節'],
  [/歲末|新年|賀歲/, '新年'],
  // 合作
  [/福音戰士/, 'EVA'],
  [/鬼滅/, '鬼滅之刃'],
  [/Fate|stay night/i, 'Fate'],
  [/快打旋風|Street Fighter/i, '快打旋風'],
  [/初音/, '初音未來'],
  [/亂馬/, '亂馬'],
  [/魔法少女|小圓/, '小圓'],
  [/Crash Fever/i, 'Crash Fever'],
  [/梅露可/, '梅露可物語'],
  [/曼波魚/, '曼波魚'],
  // Uber 系列（依名稱關鍵字，跨不同 ID/改字仍可命中）
  [/偉大神們|眾神|巨神宙斯/, '天神'],
  [/即戰力|超激烈爆彈/, '爆蛋'],
  [/古代勇者/, '古代勇者'],
  [/龍族|龍皇/, '龍族'],
  [/正義.{0,6}黑暗|暗黑?英雄|救世主/, '黑暗英雄'],
  [/不明貓/, '不明貓'],
  [/精靈/, '小精靈'],
  [/異世界|怪物萌娘/, '異世界美少女'],
  [/電子空間|電腦少女|電腦學園/, '電腦少女'],
  [/戰國武將|戰國武神|巴薩拉斯/, '戰國武將'],
  [/特別精選/, '精選轉蛋'],
  [/特麗希/, '特麗希'],
  [/史塔爾/, '史塔爾'],
  [/優惠價/, '過季轉蛋'],
  // Buster／破壞者
  [/革命軍隊|鋼鐵戰團/, '革命軍團'],
  [/紅色破壞者/, '紅色破壞者'],
  [/飄浮破壞者|專打飄浮|飄浮敵人/, '飄浮破壞者'],
];

const DATE_PREFIX = /^\s*\d{4}-\d{2}-\d{2}\s*~\s*\d{4}-\d{2}-\d{2}\s*:\s*/;
const TAG_PREFIX = /^\[[GSPL]\]\s*/; // godfat 2026-11 起加的場次屬性標籤（Guaranteed/Step-up/Platinum/Legend）
const DATE_RANGE = /(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})/;

// 由 godfat option 文字取出日期區間字串「YYYY-MM-DD~YYYY-MM-DD」；無則回空字串
export function bannerDateRange(text) {
  const m = (text || '').match(DATE_RANGE);
  return m ? `${m[1]}~${m[2]}` : '';
}

// 由 godfat 名稱（可含日期前綴與 [G]/[S]/[P]/[L] 標籤）推導簡稱
export function shortBannerName(text) {
  const name = (text || '').replace(DATE_PREFIX, '').replace(TAG_PREFIX, '');
  for (const [re, short] of RULES) if (re.test(name)) return short;
  return fallback(name);
}

function fallback(name) {
  let s = name.replace(/\s+-\s+.*$/u, ''); // godfat 2026-12 起格式為「卡池名 - 活動說明」，只留卡池名
  s = s.replace(/[★☆].*$/su, ''); // 去掉「★點圖確認詳細吧!!」等罐頭字
  s = s.replace(/[！!。，、\s]+$/u, '').trim();
  if (s.length > 12) s = s.slice(0, 12) + '…';
  return s || name;
}
