import {validCandles,dailyBias,zones,sweep,fvg,type Candle} from './engine.js';
import {momentum} from './indicators.js';
export function inspectSequence(d1:Candle[],h4:Candle[],h1:Candle[],m1:Candle[]){
 const bias=dailyBias(d1), context=dailyBias(h4);
 const wait=(reason:string)=>({decision:'WAIT' as const,bias,context,reason});
 if(bias==='NEUTRAL'||!validCandles(m1,55)||!validCandles(h1,24))return wait('Insufficient or neutral structure');
 const buy=bias==='BUY';
 for(let i=m1.length-2;i>=Math.max(22,m1.length-30);i--){
  const s=sweep(m1.slice(0,i+1),bias);if(!s)continue;
  // Only hourly bars known closed at sweep time; input times are close times in milliseconds.
  const z=zones(h1.filter(b=>b.time<=s.time));if(!z)continue;
  const band=buy?z.demand:z.supply;
  if(s.extreme<band[0]||s.extreme>band[1])continue;
  const prior=m1.slice(0,i+1);
  let pivot:number|undefined;
  for(let k=prior.length-3;k>=2;k--){
   const b=prior[k],neighbors=[prior[k-2],prior[k-1],prior[k+1],prior[k+2]];
   if(neighbors.every(n=>buy?b.high>n.high:b.low<n.low)){pivot=buy?b.high:b.low;break;}
  }
  if(pivot===undefined)continue;
  for(let j=i+1;j<m1.length-1;j++){
   const b=m1[j];
   if(buy?b.low<s.extreme:b.high>s.extreme)break;
   const avg=m1.slice(j-20,j).reduce((v,c)=>v+Math.abs(c.close-c.open),0)/20;
   if(avg<=0||Math.abs(b.close-b.open)<1.5*avg||!(buy?b.close>b.open&&b.close>pivot:b.close<b.open&&b.close<pivot))continue;
   const gap=fvg(m1.slice(0,j+2),bias);if(!gap)continue;
   for(let k=j+2;k<m1.length;k++){
    const r=m1[k];if(buy?r.low<s.extreme:r.high>s.extreme)break;
    if(buy?r.close<gap.low:r.close>gap.high)break;
    if(r.low<=gap.high&&r.high>=gap.low&&(buy?r.close>gap.high&&r.close>r.open:r.close<gap.low&&r.close<r.open)){
     if(k!==m1.length-1)break;
     return {...wait('Technical candidate only; live provenance, macro and risk gates required'),candidate:bias,sweep:s,pivot,gap,retestTime:r.time,zone:band,momentum:momentum(m1)};
    }
   }
  }
 }
 return wait('No completed ordered setup');
}
