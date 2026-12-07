import {isDeepStrictEqual} from 'node:util';

export function localDate(time){const d=new Date(time);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');}

export function localHour(time){return localDate(time)+'T'+String(new Date(time).getHours()).padStart(2,'0');}

export class UsageDays{
 constructor(collect){this.collect=collect;this.days=new Map();this.rollups=new Map();this.dates=new WeakMap();}
 index(rows){
  if(this.rows===rows)return;
  const days=new Map();
  for(const row of rows){
   let start=this.dates.get(row);
   if(start===undefined){start=new Date(row.time).setHours(0,0,0,0);this.dates.set(row,start);}
   if(!Number.isFinite(start))continue;
   let day=days.get(start);
   if(!day){
    const end=new Date(start);end.setDate(end.getDate()+1);
    day={rows:[],end:end.getTime()-1};
    days.set(start,day);
   }
   day.rows.push(row);
  }
  for(const start of this.rollups.keys()){
   const day=days.get(start);
   const previous=this.days.get(start);
   // Native refreshes can return fresh objects for already indexed records.
   // Preserve their rollups, including days before newly backfilled records.
   if(!day||previous.rows.length!==day.rows.length||day.rows.some((row,i)=>row!==previous.rows[i]&&!isDeepStrictEqual(row,previous.rows[i])))this.rollups.delete(start);
  }
  this.rows=rows;
  this.days=new Map([...days].sort(([a],[b])=>a-b));
 }
 *read(rows,{since,until}){
  this.index(rows);
  for(const [start,day] of this.days){
   if(day.end<since)continue;
   if(start>until)break;
   if(start>=since&&day.end<=until){
    const saved=this.rollups.get(start)??this.collect(day.rows);
    this.rollups.delete(start);this.rollups.set(start,saved);
    // A full year of closed days fits. Custom calendars share that budget.
    if(this.rollups.size>370)this.rollups.delete(this.rollups.keys().next().value);
    yield saved;
   }else{
    yield this.collect(day.rows.filter(row=>row.time>=since&&row.time<=until));
   }
  }
 }
}
