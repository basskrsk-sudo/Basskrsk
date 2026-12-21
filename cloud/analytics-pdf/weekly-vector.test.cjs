'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises');
const {weeklyFixture}=require('./weekly-vector-fixture.cjs');
const {renderWeeklyVector}=require('./weekly-vector-render.cjs');
const {buildWeeklyPages,WeeklyPageBase}=require('./weekly-report-layout.cjs');
test('the common layout still has seven ordered sections with vector primitives only',()=>{
  class RecordingPage extends WeeklyPageBase{
    constructor(font,title,subtitle){super();this.title=title;this.commands=[];this.text(62,78,title,38,'#FFFFFF');this.text(62,128,subtitle,22,'#D9F0E5');}
    text(...args){this.commands.push(['text',...args]);}
    rect(...args){this.commands.push(['rect',...args]);}
    finish(){return {title:this.title,commands:this.commands};}
  }
  const pages=buildWeeklyPages(weeklyFixture(),'unused',RecordingPage);
  assert.deepEqual(pages.map(p=>p.title),['ХвостМаркет · Стратегия BSC','ХвостМаркет · Планёрка ГД','Продажи по точкам','Финансы и клиенты','Остатки и развитие сети','План 1000 активных точек','Квартальный план и условия роста']);
  assert.ok(pages.every(p=>p.commands.length>20));
  assert.match(JSON.stringify(pages),/Тестовый товар 9/);
  assert.match(JSON.stringify(pages),/2031 Q4/);
});
test('synthetic GD report renders as a bounded seven-page selectable-text PDF',async()=>{
  const {pdf,pages}=await renderWeeklyVector(weeklyFixture());
  assert.equal(pages,7);assert.equal(pdf.subarray(0,5).toString(),'%PDF-');assert.ok(pdf.length<1024*1024);
  if(process.env.HM_WEEKLY_VECTOR_SAMPLE_PATH)await fs.writeFile(process.env.HM_WEEKLY_VECTOR_SAMPLE_PATH,pdf,{mode:0o600});
});
test('bad geometry does not produce a misleading partial report',async()=>{
  const r=weeklyFixture();r.daily[0].revenue=Infinity;
  await assert.rejects(renderWeeklyVector(r),/geometry/);
});
