// Research-only: broker tick counts by price, not centralized traded volume.
export interface PriceVolume {price:number;volume:number;time:number}
export function volumeProfile(samples:PriceVolume[],start:number,end:number,rows=50,valueArea=.7){
 if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||!Number.isInteger(rows)||rows<2||rows>500||!(valueArea>0&&valueArea<=1))return null;
 const data=samples.filter(s=>s.time>=start&&s.time<end);
 if(data.length<2||data.some(s=>!Number.isFinite(s.price)||s.price<=0||!Number.isFinite(s.volume)||s.volume<0))return null;
 const low=data.reduce((a,s)=>Math.min(a,s.price),Infinity),high=data.reduce((a,s)=>Math.max(a,s.price),-Infinity);
 if(high<=low)return null;
 const step=(high-low)/rows,bins=Array<number>(rows).fill(0);
 for(const s of data)bins[Math.min(rows-1,Math.floor((s.price-low)/step))]+=s.volume;
 const total=bins.reduce((a,b)=>a+b,0);if(!Number.isFinite(total)||total<=0)return null;
 const p=bins.indexOf(Math.max(...bins));let l=p,r=p,sum=bins[p];
 while(sum<total*valueArea&&(l>0||r<rows-1)){
 if(r===rows-1||(l>0&&bins[l-1]>=bins[r+1]))sum+=bins[--l];else sum+=bins[++r];
 }
 return {poc:low+(p+.5)*step,val:low+l*step,vah:low+(r+1)*step,step,start,end,total,bins,source:'broker_tick_proxy' as const};
}
export function volumeConfluence(profile:ReturnType<typeof volumeProfile>,gap:{low:number;high:number},side:'BUY'|'SELL',sweepTime:number){
 if(!profile||!Number.isFinite(sweepTime)||profile.end>sweepTime||!Number.isFinite(gap.low)||!Number.isFinite(gap.high)||gap.low>=gap.high||!['BUY','SELL'].includes(side))return {status:'UNKNOWN' as const,levels:[]};
 const levels=[{name:'POC',price:profile.poc},side==='BUY'?{name:'VAL',price:profile.val}:{name:'VAH',price:profile.vah}].filter(x=>x.price>=gap.low&&x.price<=gap.high);
 return {status:levels.length?'PASS' as const:'FAIL' as const,levels};
}
// Optional research filter only; does not authorize trades or alter baseline LSIM.
