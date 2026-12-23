import { AppServer, type Rpc } from './rpc';

/** 仅保留展示所需的数值和标签，避免把账号 ID、邮箱、凭证或上游错误详情发给网页。 */
export interface UsageWindow {
  kind: 'primary' | 'secondary';
  usedPercent: number;
  minutes?: number;
  resetsAt?: number;
}

interface UsageGroup {
  name: string;
  windows: UsageWindow[];
  balance?: string;
  unlimited?: boolean;
}

export type Usage = { type: 'usage' } & (
  | { status: 'signedOut' | 'apiKey' | 'provider' | 'cliMissing' | 'error' }
  | { status: 'ok'; plan?: string; groups: UsageGroup[]; allowed?: boolean;
      lifetimeTokens?: number; peakDailyTokens?: number; limitError: boolean }
);

// 本地窄类型只描述我们消费的字段。不同版本的 Codex 可能缺少部分字段或返回 null。
interface Bucket {
  limitId?: string | null;
  limitName?: string | null;
  planType?: string | null;
  primary?: WindowData | null;
  secondary?: WindowData | null;
  credits?: { balance?: string | null; unlimited?: boolean } | null;
}
interface WindowData { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
interface Limits {
  rateLimits?: Bucket;
  rateLimitsByLimitId?: Record<string, Bucket | null> | null;
  ordinaryUsageAllowed?: boolean | null;
}
interface Activity { summary?: { lifetimeTokens?: number | null; peakDailyTokens?: number | null } }
interface AccountInfo {
  account?: { type: string; planType?: string | null } | null;
  requiresOpenaiAuth?: boolean;
}

function label(raw: unknown) {
  return typeof raw === 'string' ? raw.trim().slice(0, 80) || undefined : undefined;
}

function natural(raw: unknown) {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function normalizeGroup(key: string, bucket: Bucket): UsageGroup {
  const name = label(bucket.limitName) || label(bucket.limitId) || key;
  const group: UsageGroup = { name: name === 'codex' ? 'Codex' : name, windows: [] };
  for (const kind of ['primary', 'secondary'] as const) {
    const w = bucket[kind];
    // 0% 已用与字段缺失含义不同。重置时间由服务端以 Unix 秒给出，最后到浏览器再转换时区。
    if (!w || !Number.isFinite(w.usedPercent) || w.usedPercent < 0) continue;
    const seconds = natural(w.resetsAt);
    group.windows.push({
      kind, usedPercent: w.usedPercent, minutes: natural(w.windowDurationMins) || undefined,
      resetsAt: seconds && seconds <= 8640000000000 ? seconds : undefined,
    });
  }
  if (bucket.credits?.unlimited) group.unlimited = true;
  else group.balance = label(bucket.credits?.balance);
  return group;
}

/** 与当前聊天的上下文占用无关。只在用户打开菜单或手动刷新时执行，不进行定时轮询。 */
export async function readUsage(rpc: Pick<Rpc, 'request' | 'loginRemoved'>): Promise<Usage> {
  try {
    if (rpc.loginRemoved) return { type: 'usage', status: 'signedOut' };
    const info = await rpc.request<AccountInfo>('account/read', { refreshToken: false }, 8000);
    const account = info.account;
    if (!account) return { type: 'usage', status: info.requiresOpenaiAuth === false ? 'provider' : 'signedOut' };
    if (account.type !== 'chatgpt') return { type: 'usage', status: account.type === 'apiKey' ? 'apiKey' : 'provider' };

    // 两个接口独立降级。老版本没有活动摘要，仍可正常查看窗口和重置时间。
    const [limits, activity] = await Promise.all([
      rpc.request<Limits>('account/rateLimits/read', { excludeResetCreditDetails: true }, 10000).catch(() => undefined),
      rpc.request<Activity>('account/usage/read', {}, 5000).catch(() => undefined),
    ]);
    const groups: UsageGroup[] = [];
    for (const [key, bucket] of Object.entries(limits?.rateLimitsByLimitId ?? {})) {
      if (bucket) groups.push(normalizeGroup(label(key) || 'Codex', bucket));
    }
    // 多组结果已包含主额度。只有旧版或空集合才回退到单组，避免显示两份相同的窗口。
    if (!groups.length && limits?.rateLimits) groups.push(normalizeGroup('Codex', limits.rateLimits));
    const plan = label(account.planType) || label(limits?.rateLimits?.planType);
    return {
      type: 'usage', status: 'ok', plan: plan === 'unknown' ? undefined : plan,
      groups: groups.filter(g => g.windows.length || g.balance !== undefined || g.unlimited),
      allowed: typeof limits?.ordinaryUsageAllowed === 'boolean' ? limits.ordinaryUsageAllowed : undefined,
      lifetimeTokens: natural(activity?.summary?.lifetimeTokens),
      peakDailyTokens: natural(activity?.summary?.peakDailyTokens),
      limitError: !limits,
    };
  } catch { return { type: 'usage', status: 'error' }; }
}

/** 0.1.0 的常驻进程没有用量接口。升级时单独连一次 CLI，决不为读取用量停止已有任务。 */
export async function readLegacyUsage(executable: string, cwd: string): Promise<Usage> {
  const rpc = new AppServer(executable, cwd, () => {}, () => {});
  try {
    await rpc.initialize(8000);
    return await readUsage(rpc);
  } finally { rpc.close(); }
}
