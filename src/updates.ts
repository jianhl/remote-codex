/** 只读取公开的官方扩展版本。请求体是常量，不上传工程名、会话、账号、当前插件版本。 */
interface Version {
  version: string;
  targetPlatform?: string;
  properties?: { key: string; value: string }[];
}
interface Gallery {
  results: { extensions: {
    extensionName: string; publisher: { publisherName: string }; versions: Version[];
  }[] }[];
}

export function compareVersion(a: string, b: string) {
  const parts = (v: string) => {
    if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error('无法识别版本号 ' + v);
    return v.split('.').map(Number);
  };
  const x = parts(a);
  const y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** Marketplace 同一版本会按平台返回多条结果。预发布版使用独立版本序列，不能直接和稳定版取最大值。 */
export function selectVersion(data: Gallery, platform: string, prerelease: boolean) {
  const extension = data.results[0]?.extensions.find(e =>
    e.extensionName === 'chatgpt' && e.publisher.publisherName.toLowerCase() === 'openai');
  const versions = extension?.versions.filter(v => {
    const preview = !!v.properties?.some(p => p.key === 'Microsoft.VisualStudio.Code.PreRelease' && p.value === 'true');
    return preview === prerelease && (!v.targetPlatform || ['universal', platform].includes(v.targetPlatform))
      && /^\d+\.\d+\.\d+$/.test(v.version);
  });
  if (!versions?.length) throw new Error('扩展市场未返回该平台和渠道的官方版本。');
  return versions.map(v => v.version).sort(compareVersion).at(-1)!;
}

export async function latestVersion(prerelease: boolean, platform = process.platform + '-' + process.arch) {
  const response = await fetch('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
    body: JSON.stringify({
      filters: [{ criteria: [{ filterType: 7, value: 'openai.chatgpt' }], pageNumber: 1, pageSize: 1 }],
      assetTypes: [], flags: 65681,
    }),
  });
  if (!response.ok) throw new Error('扩展市场返回 HTTP ' + response.status);
  return selectVersion(await response.json() as Gallery, platform, prerelease);
}
