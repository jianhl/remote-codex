import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { until } from './fixture';

const execute = promisify(execFile);

async function freePort() {
  const s = createServer();
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  const address = s.address();
  if (!address || typeof address === 'string') throw new Error('无法分配端口');
  await new Promise<void>(resolve => s.close(() => resolve()));
  return address.port;
}

/** 独立的非特权 OpenSSH 服务器。仅监听本机，测试密钥与 known_hosts 均在临时目录内。 */
export async function sshTransport(dir: string, testPort?: number) {
  const binary = process.env.RC_SSHD || '/usr/sbin/sshd';
  if (!existsSync(binary)) throw new Error('缺少 sshd，请设置 RC_SSHD 指向 OpenSSH 服务端绝对路径');
  const port = await freePort();
  for (const file of ['host', 'client']) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, file)]);
  }
  const hostKey = readFileSync(join(dir, 'host.pub'), 'utf8');
  writeFileSync(join(dir, 'known_hosts'), `[127.0.0.1]:${port} ${hostKey}`);
  const user = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim();
  const config = join(dir, 'sshd_config');
  writeFileSync(config, `ListenAddress 127.0.0.1
Port ${port}
HostKey "${dir}/host"
PidFile "${dir}/pid"
AuthorizedKeysFile "${dir}/client.pub"
AllowUsers ${user}
PasswordAuthentication no
KbdInteractiveAuthentication no
${testPort ? 'AllowTcpForwarding local\nPermitOpen 127.0.0.1:' + testPort : 'DisableForwarding yes'}
UsePAM no
`);
  execFileSync(binary, ['-t', '-f', config]);
  const server = spawn(binary, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  server.stderr.on('data', s => { log += s; });
  try {
    await until(() => {
      if (server.exitCode !== null) throw new Error(log);
      return log.includes('Server listening');
    }, '启动临时 sshd');
  } catch (e) { server.kill(); throw e; }
  const args = ['-T', '-F', '/dev/null', '-p', String(port), '-i', join(dir, 'client'),
    '-o', 'UserKnownHostsFile=' + join(dir, 'known_hosts'), '-o', 'StrictHostKeyChecking=yes',
    '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', user + '@127.0.0.1'];
  const clientConfig = join(dir, 'client_config');
  writeFileSync(clientConfig, `Host test-shared
  HostName 127.0.0.1
  Port ${port}
  User ${user}
  IdentityFile "${join(dir, 'client')}"
  UserKnownHostsFile "${join(dir, 'known_hosts')}"
  IdentitiesOnly yes
`);
  return {
    clientConfig,
    run: (cmd: string[]) => execute('ssh', [...args, cmd.map(arg =>
      "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')], { timeout: 30000 }),
    close: () => { server.kill(); },
  };
}

export function wslTransport() {
  const distro = process.env.WSL_DISTRO_NAME;
  if (!distro) throw new Error('请在要验证的 WSL2 发行版内运行 npm run test:wsl');
  // 通过 Windows 的 wsl.exe 再次进入当前发行版，避免把普通本机 Node 测试算作 WSL 测试。
  return {
    run: (cmd: string[]) => execute('wsl.exe', ['--distribution', distro, '--exec', ...cmd], { timeout: 30000 }),
    close: () => {},
  };
}
