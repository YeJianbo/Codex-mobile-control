import {z} from 'zod';

const weekdays=['MO','TU','WE','TH','FR','SA','SU'] as const;
export const automationScheduleSchema=z.object({
  frequency:z.enum(['ONCE','MINUTELY','HOURLY','DAILY','WEEKLY']),
  interval:z.number().int().min(1).max(10080),
  at:z.number().int().positive().max(8640000000000000).optional(),
  hour:z.number().int().min(0).max(23).optional(),
  minute:z.number().int().min(0).max(59).optional(),
  days:z.array(z.enum(weekdays)).min(1).max(7).optional(),
}).strict().superRefine((value,ctx)=>{
  if(value.frequency==='ONCE'){
    if(value.at===undefined||value.interval!==1||value.hour!==undefined||value.minute!==undefined||value.days!==undefined)ctx.addIssue({code:'custom',message:'请选择一次性任务的日期和时间'});
    return;
  }
  if(value.at!==undefined)ctx.addIssue({code:'custom',message:'固定日期只适用于一次性任务'});
  const calendar=value.frequency==='DAILY'||value.frequency==='WEEKLY';
  // Legacy clients may still send an interval-only daily/weekly rule.
  if((value.hour===undefined)!==(value.minute===undefined))ctx.addIssue({code:'custom',message:'请填写完整的运行时间'});
  if(!calendar&&(value.hour!==undefined||value.days!==undefined))ctx.addIssue({code:'custom',message:'间隔任务只支持分钟或小时'});
  if(value.days!==undefined&&value.frequency!=='WEEKLY')ctx.addIssue({code:'custom',message:'星期选择只适用于每周任务'});
  if(value.frequency==='WEEKLY'&&value.hour!==undefined&&!value.days?.length)ctx.addIssue({code:'custom',message:'请选择运行星期'});
});
export type AutomationSchedule=z.infer<typeof automationScheduleSchema>;

export function automationRule(value:AutomationSchedule){
  const schedule=automationScheduleSchema.parse(value);
  if(schedule.frequency==='ONCE')return 'ONCE='+new Date(schedule.at!).toISOString();
  const parts=[`FREQ=${schedule.frequency}`,`INTERVAL=${schedule.interval}`];
  if(schedule.days)parts.push('BYDAY='+weekdays.filter(day=>schedule.days!.includes(day)).join(','));
  if(schedule.hour!==undefined)parts.push(`BYHOUR=${schedule.hour}`,`BYMINUTE=${schedule.minute}`, 'BYSECOND=0');
  return parts.join(';');
}

const dayCodes=['SU','MO','TU','WE','TH','FR','SA'];
export function nextAutomationAt(value:AutomationSchedule,anchor:number,after=Date.now()):number{
  const schedule=automationScheduleSchema.parse(value);
  // The caller owns completion; an overdue one-off keeps its original dispatch ID.
  if(schedule.frequency==='ONCE')return schedule.at!;
  if(schedule.frequency==='MINUTELY'||schedule.frequency==='HOURLY'){
    const duration=schedule.interval*(schedule.frequency==='MINUTELY'?60000:3600000);
    return anchor+Math.max(1,Math.floor((after-anchor)/duration)+1)*duration;
  }
  const start=new Date(anchor),now=new Date(after),hour=schedule.hour??start.getHours(),minute=schedule.minute??start.getMinutes();
  const dateNumber=(d:Date)=>Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())/86400000;
  if(schedule.frequency==='DAILY'){
    const first=Math.max(0,Math.floor((dateNumber(now)-dateNumber(start))/schedule.interval));
    for(let step=first;step<=first+2;step++){
      const at=new Date(start.getFullYear(),start.getMonth(),start.getDate()+step*schedule.interval,hour,minute).getTime();
      if(at>after)return at;
    }
  }else{
    const monday=new Date(start.getFullYear(),start.getMonth(),start.getDate()-(start.getDay()+6)%7);
    const first=Math.max(0,Math.floor((dateNumber(now)-dateNumber(monday))/(7*schedule.interval)));
    const days=schedule.days??[dayCodes[start.getDay()]];
    for(let week=first;week<=first+2;week++)for(let day=0;day<7;day++){
      if(!days.includes(dayCodes[(day+1)%7] as typeof weekdays[number]))continue;
      const at=new Date(monday.getFullYear(),monday.getMonth(),monday.getDate()+week*7*schedule.interval+day,hour,minute).getTime();
      if(at>after)return at;
    }
  }
  throw Error('无法计算下次运行时间');
}

export function zcodeSchedule(value:AutomationSchedule,anchor=Date.now()){
  const s=automationScheduleSchema.parse(value),date=new Date(anchor),hour=s.hour??date.getHours(),minute=s.minute??date.getMinutes();
  if(s.frequency==='ONCE'){
    const at=new Date(s.at!);
    return {cronExpr:`${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth()+1} *`,scheduleRule:null,nextRunAt:s.at!};
  }
  const unit={MINUTELY:'minute',HOURLY:'hourly',DAILY:'daily',WEEKLY:'weekly'}[s.frequency];
  const weekdays=s.days?.map(day=>['MO','TU','WE','TH','FR','SA','SU'].indexOf(day)+1);
  return {cronExpr:`${minute} ${hour} * * ${weekdays?.map(day=>day%7).join(',')||'*'}`,
    scheduleRule:{unit,interval:s.interval,hour,minute,anchorAt:anchor,...(weekdays?{weekdays}:{})},nextRunAt:nextAutomationAt(s,anchor,anchor)};
}
