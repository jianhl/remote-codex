import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { statSync } from 'node:fs';
import { projectPaths } from './paths';
import { projectSocket } from './client';
import { findCodex } from './executable';
import { message, validQuery } from './protocol';
import { readLegacyItem } from './itemImages';
import { bridgeForProject } from './runtime';

/** 运行于目标 Linux 的短期连接。只做路径转换和流转发，业务状态保存在常驻进程。
 * 同一个窗口断开时不得向后台发送 stop、interrupt 或重复的 turn/start。
 */
async function main() {
  const request = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
  const folder = request.picture ? request.pictureFolder : request.folder;
  const cwd: string = request.convert
    ? execFileSync('/usr/bin/wslpath', ['-u', folder], { encoding: 'utf8' }).trimEnd()
    : folder;
  if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error('目标工程目录无效');
  if (request.picture) {
    const query = request.picture;
    if (!validQuery(query) || query.type !== 'entryImage' || query.markdown) throw new Error('图片引用无效');
    const cli = findCodex({ setting: request.executable, preferBundled: true });
    const paths = projectPaths(cwd, undefined, false, false, request.workspace);
    const reply = await readLegacyItem(cli, paths.cwd, query, paths.workspace?.roots ?? [paths.cwd]);
    process.stdout.write(JSON.stringify(reply));
    return;
  }
  const bridge = bridgeForProject(request.executable);
  const paths = projectPaths(cwd, undefined, !!bridge, true, request.workspace);
  const socket = await projectSocket(paths, request.stop ? undefined : () => ({
    agentFile: join(__dirname, 'agent.cjs'),
    executable: bridge ?? findCodex({ setting: request.executable, preferBundled: true }),
    analytics: request.analytics === true,
  }), request.upgradePid, !request.convert);
  // stdout 是协议专用通道。stdin 的 EOF 表示窗口关闭，只销毁这条连接。
  const close = () => socket.destroy();
  process.stdin.on('error', close).on('end', close);
  process.stdout.on('error', close);
  socket.on('error', close).once('close', () => {
    process.stdin.destroy();
    process.stdout.end();
  });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}
main().catch(e => {
  console.error('Remote Codex · ' + message(e));
  process.exitCode = 1;
});
