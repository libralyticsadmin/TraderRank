# LSIM V3 — implementation contract

Issues #1–#5. Feature branch only; no production deployment or trading.

## Audit findings
- server/src/market/marketDataSource.ts resolves a platform-owned dedicated MetaApi account, never a user's account. Its fallback is unsuitable for XM-specific execution verification. Verify broker identity, symbol, quote and candle freshness before allowing a setup.
- server/src/market/forexFactoryService.ts generates synthetic fallback events and may label previously cached fallback as cached. Reject fallback IDs, invalid original dates, stale timestamps and unknown coverage; do not treat absence of events as proof of safety. Verify feed usage rights.
- server/src/connector/zeroWriteGuard.ts uses a forbidden-name list; LSIM must additionally expose only explicitly allowed read methods.
- Server is TypeScript/Express with Vitest. Keep new logic isolated; do not change existing UI or account synchronization.

## Acceptance gates
D1 compares two five-completed-candle windows; H4 context; H1 24-bar outer quartile zones frozen at setup; M1 12-bar sweep/reclaim, confirmed 2/2 swing MSS, displacement >=1.5x prior 20 bodies, strict three-candle FVG and later rejection on retest. Expire after 30 bars. EMA 9/21 and MACD 8/17/5 configurable secondary filters. No lookahead.
Risk: 0.5% equity, 1.5% daily loss, 10% total drawdown, 3 trades/day, one position, 20% margin, 0.40 USD spread ceiling, net RR >=3, broker lot rounding down, skip if minimum exceeds budget. Missing evidence returns WAIT. No order execution.
Macro: timestamped licensed data, calendar blackout and NY open protection; unknown mandatory inputs block.
MCP: authenticated, account-scoped, read-only, feature disabled by default. Never expose credentials or accept arbitrary account IDs without ownership checks.
QA: deterministic fixtures, stale/malformed input, account isolation, synthetic calendar rejection, broker constraints, demo validation and out-of-sample testing. No claims of profitability without evidence.

## Status
Initial audit of three source files and server package complete; remaining adapter/auth audit, implementation and tests pending.
