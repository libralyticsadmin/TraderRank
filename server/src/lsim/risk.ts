export interface RiskEvidence {
 equity:number; dailyLoss:number; totalDrawdown:number; tradesToday:number; openPositions:number; pendingOrders:number;
 bid:number; ask:number; entry:number; stop:number; target:number; side:'BUY'|'SELL';
 lossPerLot:number; rewardPerLot:number; marginPerLot:number; minLot:number; maxLot:number; lotStep:number;
}
export function verifyRisk(x:RiskEvidence){
 const wait=(reason:string)=>({passed:false,reason,volume:0});
 if(!x||![x.equity,x.dailyLoss,x.totalDrawdown,x.tradesToday,x.openPositions,x.pendingOrders,x.bid,x.ask,x.entry,x.stop,x.target,x.lossPerLot,x.rewardPerLot,x.marginPerLot,x.minLot,x.maxLot,x.lotStep].every(Number.isFinite))return wait('Missing risk evidence');
 if(x.equity<=0||x.dailyLoss<0||x.totalDrawdown<0||![x.tradesToday,x.openPositions,x.pendingOrders].every(n=>Number.isInteger(n)&&n>=0)||x.bid<=0||x.ask<x.bid||x.entry<=0||x.stop<=0||x.target<=0||x.lossPerLot<=0||x.rewardPerLot<=0||x.marginPerLot<=0||x.minLot<=0||x.maxLot<x.minLot||x.lotStep<=0)return wait('Invalid risk evidence');
 if(x.dailyLoss>=x.equity*.015||x.totalDrawdown>=x.equity*.1||x.tradesToday>=3||x.openPositions!==0||x.pendingOrders!==0)return wait('Exposure limit');
 if(x.ask-x.bid>.400000001)return wait('Spread limit');
 if(!(x.side==='BUY'?x.stop<x.entry&&x.target>x.entry:x.side==='SELL'&&x.target<x.entry&&x.stop>x.entry))return wait('Invalid order geometry');
 if(x.rewardPerLot/x.lossPerLot<3)return wait('Net reward/risk below 3');
 const budget=Math.min(x.equity*.005,x.equity*.015-x.dailyLoss,x.equity*.1-x.totalDrawdown);
 const cap=Math.min(budget/x.lossPerLot,x.equity*.2/x.marginPerLot,x.maxLot);
 const volume=Math.floor(cap/x.lotStep)*x.lotStep;
 if(volume<x.minLot||volume*x.lossPerLot>budget||volume*x.marginPerLot>x.equity*.2)return wait('Broker minimum or margin exceeds risk');
 return {passed:true,reason:'Risk arithmetic passed; broker evidence must be authenticated',volume};
}
