// Loaded as a plugin by DSH's own Web Host; scheduling stays in its ScheduleService.
export const name='mobile-control-schedule-bridge';
export const inject=['schedule','webServer','connection'];
export function apply(ctx:any){
  ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/cmc/schedule',handler:async(req:any,res:any)=>{
    const admission=ctx.connection.admit(req);
    if(admission.rejection){res.writeHead(admission.rejection);res.end();return;}
    if(req.method!=='POST'){res.writeHead(405);res.end();return;}
    try{
      let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>1024*1024)throw Error('任务配置过大');}
      const request=JSON.parse(body);let value:any;
      if(request.operation==='list')value=await ctx.schedule.catalog();
      else if(request.operation==='create')value=await ctx.schedule.create(request.sessionId,request.task);
      else if(request.operation==='update')value=await ctx.schedule.update(request.task);
      else if(request.operation==='delete')value=await ctx.schedule.delete({sessionId:request.sessionId,id:request.id});
      else throw Error('未知定时任务操作');
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,value}));
    }catch(error){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,error:error instanceof Error?error.message:String(error)}));}
  }}),'native schedule management');
}
