import {validCandles,type Candle} from './engine.js';

export function ema(values:number[],period:number):number[] {
 if(!Number.isInteger(period)||period<1||values.length<period||!values.every(Number.isFinite))return [];
 const out=[values.slice(0,period).reduce((a,b)=>a+b,0)/period];
 const alpha=2/(period+1);
 for(const value of values.slice(period))out.push(value*alpha+out[out.length-1]*(1-alpha));
 return out;
}
export function momentum(bars:Candle[],fast=9,slow=21,macdFast=8,macdSlow=17,signal=5){
 if(![fast,slow,macdFast,macdSlow,signal].every(p=>Number.isInteger(p)&&p>0)||fast>=slow||macdFast>=macdSlow||!validCandles(bars,Math.max(slow,macdSlow+signal-1)))return null;
 const closes=bars.map(b=>b.close);
 const f=ema(closes,fast),s=ema(closes,slow);
 const mf=ema(closes,macdFast),ms=ema(closes,macdSlow);
 const line=ms.map((v,i)=>mf[i+macdSlow-macdFast]-v);
 const sig=ema(line,signal);
 const macd=line[line.length-1],signalValue=sig[sig.length-1];
 return {fast:f[f.length-1],slow:s[s.length-1],macd,signal:signalValue,histogram:macd-signalValue};
}
