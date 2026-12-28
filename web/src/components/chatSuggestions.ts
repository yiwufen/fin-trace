// 聊天空态场景卡片 — 结合已关注公司生成投资者向的示例提示词；纯函数，不依赖 DOM / 网络

export interface ChatSuggestion {
  id: string;
  /** 卡片左上角的场景标签 */
  badge: string;
  title: string;
  description: string;
  /** 点击卡片后填入输入框的完整提示词 */
  prompt: string;
}

const FALLBACK_SUGGESTIONS: readonly ChatSuggestion[] = [
  {
    id: "fallback-supply-chain",
    badge: "多跳关系",
    title: "芯片管制对英伟达供应链的影响",
    description: "沿供应商、代工与客户关系做多跳推演，区分事实与线索",
    prompt: "芯片管制对英伟达的供应链有哪些影响？请沿供应商、代工与客户关系做多跳推演，逐条给出证据与信息缺口。",
  },
  {
    id: "fallback-overseas",
    badge: "海外布局",
    title: "宁德时代欧洲布局与台积电的关系",
    description: "从投资、客户与供应链关系追踪两家公司的间接联系",
    prompt: "宁德时代的欧洲布局和台积电有什么关系？请沿着投资、客户与供应链关系追溯可能的联系，并说明证据强度。",
  },
  {
    id: "fallback-compare",
    badge: "公司对比",
    title: "比亚迪与宁德时代：竞争格局与风险",
    description: "对照近期动态，找出共同风险主题与关键差异",
    prompt: "对比比亚迪与宁德时代近期的关键动态与竞争格局，找出共同的风险主题、差异与反向证据。",
  },
];

/**
 * 根据已关注公司名生成 3 张场景卡片：
 * - 无关注：通用兜底示例；
 * - 1 家：风险排查、上下游关系、事件追踪；
 * - 2 家：风险排查、两家公司对比、沿关联关系的多跳推演；
 * - ≥3 家：风险排查、两家公司对比、自选股组合风险扫描。
 */
export function buildChatSuggestions(watched: readonly string[]): ChatSuggestion[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of watched) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    if (names.length >= 3) break;
  }
  if (names.length === 0) return FALLBACK_SUGGESTIONS.map((card) => ({ ...card }));

  const [a, b, c] = names;
  const cards: ChatSuggestion[] = [
    {
      id: "risk",
      badge: "风险排查",
      title: `排查「${a}」近期风险`,
      description: "梳理负面事件、监管与诉讼线索，标注证据与信息缺口",
      prompt: `帮我排查「${a}」近期可能的风险：梳理负面公告、监管处罚、诉讼、高管变动等事件，逐条说明证据来源与信息缺口，并给出反向证据。`,
    },
  ];

  if (b) {
    cards.push({
      id: "compare",
      badge: "公司对比",
      title: `对比「${a}」与「${b}」`,
      description: "对照两家公司近期动态，找出共同风险主题与差异",
      prompt: `对比「${a}」与「${b}」近期的关键动态：它们之间是否存在供应链、客户、投资或竞争关系？有哪些共同的风险主题与不同之处？请给出证据与信息缺口。`,
    });
  } else {
    cards.push({
      id: "chain",
      badge: "上下游关系",
      title: `梳理「${a}」的上下游`,
      description: "多跳追踪供应商、客户与竞争者，区分已核验关系与线索",
      prompt: `请梳理「${a}」的上下游关系：主要供应商、客户与竞争者分别是谁？哪些关系有明确依据，哪些还只是线索？并说明可能的风险传导路径。`,
    });
  }

  if (c) {
    cards.push({
      id: "portfolio",
      badge: "组合扫描",
      title: `扫描「${a}」「${b}」「${c}」的共同风险`,
      description: "跨自选股找出同一事件或产业链上的共振风险",
      prompt: `我关注了「${a}」「${b}」「${c}」，请帮我做一次组合风险扫描：找出近期可能同时影响它们的行业事件、政策变化或产业链传导路径，并逐条给出证据与不确定性。`,
    });
  } else if (b) {
    cards.push({
      id: "transmission",
      badge: "多跳推理",
      title: `沿关联关系推演「${a}」的外溢影响`,
      description: "沿已核验关系追踪可能受波及的关联公司",
      prompt: `沿着「${a}」的已核验关联关系（如与「${b}」的上下游或股权联系），推演近期行业事件可能带来的外溢影响：哪些关联公司可能受波及？推理路径和证据是什么？还有哪些不确定性？`,
    });
  } else {
    cards.push({
      id: "events",
      badge: "事件追踪",
      title: `追踪「${a}」近期关键事件`,
      description: "按时间线梳理事件，判断影响是已确认还是待验证",
      prompt: `请按时间线梳理「${a}」近期的关键事件，判断哪些已有明确影响、哪些仍只是线索，并指出需要重点关注的反向证据与信息缺口。`,
    });
  }

  return cards;
}
