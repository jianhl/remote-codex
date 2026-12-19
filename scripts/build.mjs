import { build } from 'esbuild';

// 各个入口必须独立打包。常驻进程离开扩展宿主后，无法再导入 vscode 模块。
await build({
  entryPoints: ['src/extension.ts', 'src/agent.ts', 'src/bridge.ts', 'src/relay.ts'],
  external: ['vscode'],
  bundle: true, platform: 'node', target: 'node20',
  outdir: 'dist', outExtension: { '.js': '.cjs' },
});

// 浏览器端只带渲染所需依赖，离线使用，不访问 CDN。
const web = await build({
  entryPoints: ['media/workbench.js'], outfile: 'media/chat.js',
  bundle: true, minify: true, platform: 'browser', target: 'es2022', metafile: true,
});
const { readFile, writeFile, readdir } = await import('node:fs/promises');
const vendors = new Set(Object.keys(web.metafile.inputs)
  .filter(path => path.startsWith('node_modules/')).map(path => path.split('/')[1]));
vendors.add('ws');
const notices = [];
for (const name of vendors) {
  const root = 'node_modules/' + name;
  const license = (await readdir(root)).find(f => /^(license|licence|copying)(\.|$)/i.test(f));
  if (license) notices.push(name + '\n' + await readFile(root + '/' + license, 'utf8'));
}
await writeFile('dist/THIRD_PARTY.txt', notices.join('\n\n'));
