// The first preset is the default. Account-specific servers can still be entered manually.
// MT4 Live2: https://assets.lirunex.com/documents/elite-traders-guideline.pdf#page=4
export const lirunexServers = {
  MT4: ['LirunexLimited-Live', 'LirunexLimited-Live2'],
  MT5: ['LirunexLimited-Live-MT5', 'LirunexLimited-Live-MT5-2', 'LirunexLimited-Live2', 'LirunexLimited-Demo'],
};

export function selectLirunexServer(platform: keyof typeof lirunexServers, current = ''): string {
  const presets = lirunexServers[platform];
  return presets.find(name => name.toLowerCase() === current.trim().toLowerCase()) ?? presets[0];
}
