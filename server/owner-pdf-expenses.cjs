'use strict';
// Expense descriptions are free text, sometimes containing employee names or
// other identifiers. They must never be copied into an external PDF request,
// even if someone manually adds the original description to the allowlist.
// The local ledger and the old local PDF remain unchanged.
const RULES=[
  ['Оплата труда',/^(?:зп|з\/п|зарплата|заработная плата|оплата труда)(?:$|[\s:,.])/u],
  ['Логистика',/^(?:доставка|перевозка|логистика|курьер)(?:$|[\s:,.])/u],
  ['Реклама и продвижение',/(?:реклам|продвижени|^маркетинг(?:$|[\s:,.]))/u],
  ['Упаковка и маркировка',/^(?:упаков|этикет|маркиров|наклейк)/u],
  ['Хостинг и IT',/^(?:хостинг|домен|сервер|облачные услуги|ит-услуги)(?:$|[\s:,.])/u],
  ['Закупки',/^закуп/u],
  ['Оборудование',/^(?:оборудован|стойк)/u]
];
const OTHER='Прочие расходы';
const CATEGORIES=new Set([...RULES.map(([name])=>name),OTHER]);
function expenseCategory(raw){
  if(CATEGORIES.has(raw))return raw;
  if(typeof raw!=='string')return OTHER;
  const text=raw.trim().toLowerCase().replace(/ё/g,'е');
  return RULES.find(([,pattern])=>pattern.test(text))?.[0]||OTHER;
}
function invalid(){return Object.assign(Error('Invalid expense aggregates'),{code:'OWNER_PDF_DTO_INVALID'});}
function normalizeCloudExpenses(report){
  if(!report||!Array.isArray(report.expenses))throw invalid();
  const grouped=new Map();
  for(const entry of report.expenses){
    if(!entry||typeof entry!=='object'||Array.isArray(entry)||
       (entry.category!==null&&typeof entry.category!=='string')||
       typeof entry.amount!=='number'||!Number.isFinite(entry.amount)||Math.abs(entry.amount)>1e12)throw invalid();
    const category=expenseCategory(entry.category);
    grouped.set(category,(grouped.get(category)||0)+entry.amount);
  }
  // Aggregate values without intermediate rounding; preserve the separately
  // calculated ledger total, including negative expense corrections.
  const expenses=Array.from(grouped,([category,amount])=>({category,amount}))
    .sort((a,b)=>b.amount-a.amount||a.category.localeCompare(b.category,'ru'));
  return {...report,expenses};
}
module.exports={normalizeCloudExpenses,expenseCategory};
