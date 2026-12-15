export interface Candle { time: number; open: number; high: number; low: number; close: number }
export type Bias = 'BUY' | 'SELL' | 'NEUTRAL';
export function validCandles(bars: Candle[], count: number): boolean {
  return bars.length >= count && bars.every((b,i) =>
    [b.time,b.open,b.high,b.low,b.close].every(Number.isFinite) &&
    b.low > 0 && b.high >= Math.max(b.open,b.close) &&
    b.low <= Math.min(b.open,b.close) && (i===0 || b.time>bars[i-1].time));
}
export function dailyBias(bars: Candle[]): Bias {
  if (!validCandles(bars,10)) return 'NEUTRAL';
  const a=bars.slice(-10,-5), b=bars.slice(-5);
  const hi=(x:Candle[])=>Math.max(...x.map(c=>c.high));
  const lo=(x:Candle[])=>Math.min(...x.map(c=>c.low));
  return hi(b)>hi(a)&&lo(b)>lo(a)?'BUY':hi(b)<hi(a)&&lo(b)<lo(a)?'SELL':'NEUTRAL';
}
export function zones(bars:Candle[]) {
  if (!validCandles(bars,24)) return null;
  const x=bars.slice(-24), low=Math.min(...x.map(b=>b.low)), high=Math.max(...x.map(b=>b.high));
  if(high<=low) return null;
  const q=(high-low)/4;
  return {demand:[low,low+q],supply:[high-q,high],mid:(high+low)/2};
}
export function sweep(bars:Candle[], side:Bias) {
  if(side==='NEUTRAL'||!validCandles(bars,13)) return null;
  const prior=bars.slice(-13,-1), last=bars[bars.length-1];
  const level=side==='BUY'?Math.min(...prior.map(b=>b.low)):Math.max(...prior.map(b=>b.high));
  const passed=side==='BUY'?last.low<level&&last.close>level:last.high>level&&last.close<level;
  return passed?{level,extreme:side==='BUY'?last.low:last.high,time:last.time}:null;
}
export function fvg(bars:Candle[],side:Bias) {
  if(!validCandles(bars,3)||side==='NEUTRAL') return null;
  const [a,,c]=bars.slice(-3);
  if(side==='BUY'&&c.low>a.high)return {low:a.high,high:c.low};
  if(side==='SELL'&&c.high<a.low)return {low:c.high,high:a.low};
  return null;
}
// Foundation only. Caller must supply completed, broker-verified candles.
// No executable signal until sequence, freshness, macro and risk gates exist.
export function inspectTechnical(d1:Candle[],h1:Candle[],m1:Candle[]) {
  const bias=dailyBias(d1);
  return {bias,zones:zones(h1),sweep:sweep(m1,bias),fvg:fvg(m1,bias),
    decision:'WAIT' as const,reason:'Full sequence, freshness, macro and risk gates not implemented'};
}
