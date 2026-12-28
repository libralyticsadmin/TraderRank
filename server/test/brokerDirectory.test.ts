import { describe, it, expect } from 'vitest';
import { lirunexServers, selectLirunexServer } from '../../shared/src/config/lirunexServers.js';
import { BrokerDirectory } from '../src/connector/brokerDirectory.js';

describe('Piece 2: Multi-Broker Directory & Investor Authentication', () => {
  const directory = BrokerDirectory.getInstance();

  it('correctly resolves broker identity from server name for IC Markets, Exness, XM, Axiory, Vantage', () => {
    expect(directory.resolveBroker('ICMarketsSC-Live01')).toBe('IC_MARKETS');
    expect(directory.resolveBroker('ICMarkets-Live 01')).toBe('IC_MARKETS');
    expect(directory.resolveBroker('ICTrading-Live01')).toBe('IC_MARKETS');
    expect(directory.resolveBroker('Exness-MT5Real')).toBe('Exness');
    expect(directory.resolveBroker('XMGlobal-Real 55')).toBe('XM');
    expect(directory.resolveBroker('Axiory-Live')).toBe('Axiory');
    expect(directory.resolveBroker('VantageFX-Live')).toBe('Vantage');
    expect(directory.resolveBroker('UnknownFx-Server')).toBe('OTHER');
  });

  it('keeps every Lirunex wizard preset aligned with the directory', () => {
    expect(lirunexServers).toEqual({
      MT4: ['LirunexLimited-Live', 'LirunexLimited-Live2'],
      MT5: ['LirunexLimited-Live-MT5', 'LirunexLimited-Live-MT5-2', 'LirunexLimited-Live2', 'LirunexLimited-Demo'],
    });
    const servers = directory.getSupportedServers('Lirunex');
    for (const platform of ['MT4', 'MT5'] as const) {
      const profiles = servers.filter(s => s.platform === platform);
      expect(profiles.map(s => s.serverName)).toEqual(lirunexServers[platform]);
      for (const { serverName, isDemo } of profiles) {
        expect(directory.resolveBroker(serverName)).toBe('Lirunex');
        expect(isDemo).toBe(serverName === 'LirunexLimited-Demo');
      }
    }
  });

  it('uses platform defaults on reselection and preserves compatible presets on switch', () => {
    expect(selectLirunexServer('MT4')).toBe('LirunexLimited-Live');
    expect(selectLirunexServer('MT5')).toBe('LirunexLimited-Live-MT5');
    expect(selectLirunexServer('MT4', 'LirunexLimited-Demo')).toBe('LirunexLimited-Live');
    expect(selectLirunexServer('MT5', 'LirunexLimited-Live')).toBe('LirunexLimited-Live-MT5');
    expect(selectLirunexServer('MT4', 'LirunexLimited-Live2')).toBe('LirunexLimited-Live2');
  });

  it.each(['MT4', 'MT5'] as const)('matches the %s Live2 profile during validation', async platform => {
    const result = await directory.validateInvestorCredentials({
      login: '8829104', investorPassword: 'ValidReadOnlyPass123', serverName: 'LirunexLimited-Live2', platform,
    });
    expect(result.valid).toBe(true);
    expect(result.serverProfile).toMatchObject({ broker: 'Lirunex', platform, isDemo: false });
  });

  it('provides official website links including IC Markets referral URL', () => {
    expect(directory.getBrokerWebsite('IC_MARKETS')).toBe('https://www.ic.com/en/?camp=57406');
    expect(directory.getBrokerWebsite('Exness')).toBe('https://www.exness.com');
  });

  it('filters supported servers by broker and distinguishes demo from real for IC Markets', () => {
    const icServers = directory.getSupportedServers('IC_MARKETS');
    expect(icServers.length).toBeGreaterThanOrEqual(8);
    const hasDemo = icServers.some(s => s.isDemo);
    const hasReal = icServers.some(s => !s.isDemo);
    expect(hasDemo).toBe(true);
    expect(hasReal).toBe(true);
  });

  it('validates legitimate investor credentials and returns account details with isReadOnly=true', async () => {
    const res = await directory.validateInvestorCredentials({
      login: '8829104',
      investorPassword: 'ValidReadOnlyPass123',
      serverName: 'Exness-MT5Real',
      platform: 'MT5',
    });

    expect(res.valid).toBe(true);
    expect(res.broker).toBe('Exness');
    expect(res.accountDetails?.accountNumber).toBe('8829104');
    expect(res.accountDetails?.isReadOnly).toBe(true);
  });

  it('strictly rejects master passwords to protect user security', async () => {
    const res = await directory.validateInvestorCredentials({
      login: '8829104',
      investorPassword: 'MasterTradePassword',
      serverName: 'XMGlobal-Real 55',
      platform: 'MT5',
      isMasterPasswordProvided: true,
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('INVESTOR_PASSWORD_REQUIRED');
    expect(res.error).toContain('investor (read-only) passwords');
  });

  it('handles offline or unreachable broker servers with SERVER_UNREACHABLE code', async () => {
    const res = await directory.validateInvestorCredentials({
      login: '8829104',
      investorPassword: 'ReadOnlyPass123',
      serverName: 'Axiory-offline-gateway',
      platform: 'MT5',
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('SERVER_UNREACHABLE');
  });

  it('rejects invalid investor passwords with INVALID_CREDENTIALS', async () => {
    const res = await directory.validateInvestorCredentials({
      login: '8829104',
      investorPassword: 'wrong_investor_pass',
      serverName: 'VantageFX-Live',
      platform: 'MT5',
    });

    expect(res.valid).toBe(false);
    expect(res.errorCode).toBe('INVALID_CREDENTIALS');
  });

  it('correctly resolves XMTrading and Vanguard servers and initializes JPY currency for Japan servers', async () => {
    expect(directory.resolveBroker('XMTrading-MT5')).toBe('XMTrading');
    expect(directory.resolveBroker('XMTrading-Real 1')).toBe('XMTrading');
    expect(directory.resolveBroker('Vanguard-Live')).toBe('Vanguard');

    const res = await directory.validateInvestorCredentials({
      login: '9912034',
      investorPassword: 'ValidReadOnlyPass123',
      serverName: 'XMTrading-MT5',
      platform: 'MT5',
    });

    expect(res.valid).toBe(true);
    expect(res.broker).toBe('XMTrading');
    expect(res.accountDetails?.currency).toBe('JPY');
    expect(res.accountDetails?.balance).toBe(1500000);
  });
});
