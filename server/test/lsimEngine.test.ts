import {describe,it,expect} from 'vitest';
import {dailyBias,zones,sweep,fvg,inspectTechnical,validCandles,type Candle} from '../src/lsim/engine.js';
const bar=(time:number,p:number):Candle=>({time,open:p,high:p+2,low:p-2,close:p+1});
describe('LSIM foundation',()=>{
 it('detects directional bias and rejects insufficient history',()=>{
 const bars=Array.from({length:10},(_,i)=>bar(i+1,100+i));
 expect(dailyBias(bars)).toBe('BUY');
 expect(dailyBias(bars.slice(0,9))).toBe('NEUTRAL');
 expect(dailyBias(Array.from({length:10},(_,i)=>bar(i+1,100-i)))).toBe('SELL');
 });
 it('computes quartile zones',()=>{
 const z=zones(Array.from({length:24},(_,i)=>bar(i+1,100)));
 expect(z?.demand).toEqual([98,99]);expect(z?.supply).toEqual([101,102]);
 });
 it('requires sweep and reclaim',()=>{
 const b=Array.from({length:12},(_,i)=>bar(i+1,100));
 expect(sweep([...b,{time:13,open:99,high:102,low:97,close:100}],'BUY')?.level).toBe(98);
 expect(sweep([...b,{time:13,open:99,high:102,low:96,close:97}],'BUY')).toBeNull();
 });
 it('detects strict gap',()=>expect(fvg([bar(1,100),bar(2,104),bar(3,106)],'BUY')).toEqual({low:102,high:104}));
 it('rejects duplicate timestamps and never authorizes execution',()=>{
 expect(validCandles([bar(1,100),bar(1,101)],2)).toBe(false);
 expect(inspectTechnical([],[],[]).decision).toBe('WAIT');
 });
});
