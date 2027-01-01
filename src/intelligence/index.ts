// 情报模块生命周期 — 启动失败只降级本模块，不影响原聊天服务

import { createLogger } from "../logger.js";
import { getIntelligenceConfig, type IntelligenceConfig } from "./config.js";
import { openIntelligenceDatabase, type IntelligenceDatabase } from "./db/database.js";
import { IntelligenceKgGateway, type KgGatewayLike } from "./kg/gateway.js";
import { IntelligenceSyncClient, type IntelligenceSyncClientLike } from "./kg/sync-client.js";
import { IntelligenceScheduler } from "./jobs/scheduler.js";
import { MarketService } from "./services/market.js";
import { NotificationWorker } from "./services/notifier.js";

const log = createLogger("intelligence");

export interface IntelligenceModule {
  enabled: boolean;
  available: boolean;
  config: IntelligenceConfig;
  db: IntelligenceDatabase | null;
  gateway: KgGatewayLike | null;
  /** 同一个客户端实例：旧 GET 接口必有，实体搜索 / 反馈回流能力可选（缺失视作未配置对应能力） */
  syncClient?: IntelligenceSyncClientLike | null;
  market?: MarketService;
  scheduler: IntelligenceScheduler | null;
  notifier?: NotificationWorker | null;
  message: string;
}

let current: IntelligenceModule | null = null;
let starting: Promise<IntelligenceModule> | null = null;

export async function startIntelligence(): Promise<IntelligenceModule> {
  if (current) return current;
  if (starting) return starting;

  starting = (async () => {
    const config = getIntelligenceConfig();
    if (!config.enabled) {
      current = {
        enabled: false, available: false, config, db: null, gateway: null, scheduler: null,
        message: "情报模块已在配置中关闭",
      };
      log.info("情报模块已按配置关闭，原聊天入口保持可用");
      return current;
    }

    try {
      const db = await openIntelligenceDatabase(config.database_path);
      const syncClient = IntelligenceSyncClient.fromConfig(config);
      const market = new MarketService(db, undefined, config.sync.feed_event_types);
      market.start(() => log.warn("行情匹配暂不可用"));
      const notifier = new NotificationWorker(db, config, { market });
      notifier.start();
      const scheduler = new IntelligenceScheduler(db, config, {
        syncClient,
        onItemsCreated: (itemIds, meta) => {
          notifier.enqueueRealtimeForItems(itemIds, meta);
        },
      });
      scheduler.start();
      current = {
        enabled: true,
        available: true,
        config,
        db,
        gateway: new IntelligenceKgGateway(config.scheduler.budget_per_hour),
        syncClient,
        market,
        scheduler,
        notifier,
        message: "",
      };
      log.info({ database: config.database_path }, "情报模块已启动");
      return current;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      current = {
        enabled: true,
        available: false,
        config,
        db: null,
        gateway: null,
        scheduler: null,
        message: "情报模块启动失败，原聊天与深度调查不受影响",
      };
      log.warn({ err: message }, "情报模块启动失败，已降级");
      return current;
    } finally {
      starting = null;
    }
  })();

  return starting;
}

export function getIntelligence(): IntelligenceModule | null {
  return current;
}

export function isIntelligenceAvailable(): boolean {
  return !!current?.available;
}

export async function stopIntelligence(): Promise<void> {
  const module = current;
  current = null;
  if (!module) return;
  module.market?.stop();
  try {
    await module.notifier?.stop();
  } catch {
    // 退出路径忽略
  }
  try {
    await module.scheduler?.stop();
  } catch {
    // 退出路径忽略
  }
  try {
    await module.gateway?.close();
  } catch {
    // 已关闭
  }
  try {
    module.db?.close();
  } catch {
    // 已关闭
  }
  log.info("情报模块已停止");
}