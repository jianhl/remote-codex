import { test } from 'node:test';
import { equal, throws } from 'node:assert/strict';
import { compareVersion, selectVersion } from '../src/updates';

const gallery = { results: [{ extensions: [{
  extensionName: 'chatgpt', publisher: { publisherName: 'OpenAI' },
  versions: [
    { version: '26.51215.40051', targetPlatform: 'linux-x64',
      properties: [{ key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'true' }] },
    { version: '26.1215.40051', targetPlatform: 'linux-x64' },
    { version: '26.9999.1', targetPlatform: 'win32-x64' },
    { version: '26.910.1', targetPlatform: 'universal' },
    { version: '错误' },
  ],
}] }] };

test('市场更新按渠道、发布者、平台和数字版本筛选', () => {
  equal(selectVersion(gallery, 'linux-x64', false), '26.1215.40051');
  equal(selectVersion(gallery, 'linux-x64', true), '26.51215.40051');
  equal(selectVersion(gallery, 'linux-arm64', false), '26.910.1');
  throws(() => selectVersion(gallery, 'linux-arm64', true));
  const fake = structuredClone(gallery);
  fake.results[0].extensions[0].publisher.publisherName = 'another';
  throws(() => selectVersion(fake, 'linux-x64', false));
});

test('同版本不重复提示，不能把版本当字符串比较', () => {
  equal(compareVersion('26.12.1', '26.12.1'), 0);
  equal(compareVersion('26.10.1', '26.9.2') > 0, true);
  equal(compareVersion('26.1215.40051', '27.1.0') < 0, true);
  throws(() => compareVersion('unknown', '26.1.1'));
});
