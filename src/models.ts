import type { Answer, ModelOption, ModelDefaults } from './protocol';
import type { Rpc } from './rpc';

/** 只解包界面需要的字段。模型信息随提供商和登录状态变化，不能以某个账号的截图固定档位。 */
interface Model {
  model: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  serviceTiers?: { id: string; name: string; description: string }[];
  additionalSpeedTiers?: string[];
  defaultServiceTier?: string | null;
}

type Catalog = Extract<Answer, { type: 'models' }>;
type Page = { data: Model[]; nextCursor?: string | null };

// 部分旧版目录把快速模式叫 fast，传给新协议的服务级别使用 priority。
function tierId(id: string) { return id === 'fast' ? 'priority' : id; }

/** 显式关闭快速模式后，有些 CLI 在后续通知中回传 default。它是标准速度，
 *  不能当作需要从模型加速目录中验证的 ID 再次提交。undefined 仍表示沿用原配置。
 */
export function normalizedTier(value: string | null | undefined) {
  if (value === 'default' || value === 'standard') return null;
  return value ? tierId(value) : value;
}

function option(m: Model): ModelOption {
  const efforts = [...new Set((m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort).filter(Boolean))];
  const speeds = m.serviceTiers?.length ? m.serviceTiers :
    (m.additionalSpeedTiers ?? []).map(id => ({ id, name: id, description: '' }));
  const tiers = speeds.filter(x => x.id && !['default', 'standard'].includes(x.id))
    .map(x => ({ id: tierId(x.id), name: x.name || x.id, description: x.description || '' }));
  return {
    id: m.model, name: m.displayName || m.model, isDefault: !!m.isDefault, efforts,
    defaultEffort: efforts.includes(m.defaultReasoningEffort!) ? m.defaultReasoningEffort : efforts[0],
    tiers, defaultTier: normalizedTier(m.defaultServiceTier) ?? null,
  };
}

/** 读取工程生效配置时不要求附带配置层。原始配置可能含私有服务地址等信息，不允许回传。 */
async function defaults(rpc: Rpc, cwd: string): Promise<ModelDefaults> {
  const { config } = await rpc.request<{ config: Record<string, unknown> }>('config/read', { cwd, includeLayers: false });
  const string = (v: unknown) => typeof v === 'string' && v.length > 0 ? v : undefined;
  const tier = string(config.service_tier);
  return { model: string(config.model), effort: string(config.model_reasoning_effort),
    serviceTier: normalizedTier(tier) };
}

export async function readModels(rpc: Rpc, cwd: string): Promise<Catalog> {
  const settings = defaults(rpc, cwd).catch(() => undefined);
  const models = new Map<string, ModelOption>();
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: Page = await rpc.request<Page>('model/list', { cursor, limit: 100 });
    for (const m of page.data) {
      if (m.model && !m.hidden && !models.has(m.model)) models.set(m.model, option(m));
    }
    cursor = page.nextCursor ?? null;
    if (cursor && visited.has(cursor)) throw new Error('模型列表游标重复，请刷新后重试。');
    if (cursor) visited.add(cursor);
  } while (cursor);
  return { type: 'models', models: [...models.values()], defaults: await settings };
}

/** 旧窗口仍能发送 model / effort。新窗口显式选择的速度必须属于该模型，null 表示恢复标准速度。 */
export function validateSelection(catalog: Catalog, model: string, effort?: string, tier?: string | null) {
  const selected = catalog.models.find(m => m.id === model);
  if (!selected) throw new Error('当前提供商没有此模型，请刷新模型列表。');
  if (effort && !selected.efforts.includes(effort)) throw new Error('当前模型不支持所选推理强度。');
  if (tier && !selected.tiers?.some(t => t.id === tier)) throw new Error('当前模型不支持所选速度。');
}
