// Issue #50 前端接线回归：卡片标识、内部滚动、引导分支与 iOS 安全区
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FeedCard } from "../../web/src/intelligence/components/FeedCard.tsx";
import type { FeedItem } from "../../web/src/intelligence/types.ts";
import { WORKSPACE_SCROLL_SELECTOR, scrollWorkspaceToTop } from "../../web/src/workspace/scroll.ts";

// 测试入口沿用根 tsconfig，tsx 以 classic runtime 编译 web 的 TSX 文件。
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function webSource(path: string): string {
  return readFileSync(new URL(`../../web/src/${path}`, import.meta.url), "utf8");
}

function savedItem(isUnwatched: boolean): FeedItem {
  return {
    id: "item_saved_archive",
    target_entity_id: "entity_a",
    target_entity_name: "甲公司",
    event_id: "ku_saved_archive",
    kind: "direct",
    title: "甲公司发布公告",
    summary: "甲公司发布公告",
    relevance_reason: "事件参与方包含甲公司",
    impact_status: "unknown",
    created_at: 1,
    read_at: 2,
    saved_at: 3,
    is_unwatched: isUnwatched,
    paths: [],
    event: {
      ku_id: "ku_saved_archive",
      event_type: "disclosure",
      summary: "甲公司发布公告",
      description: "甲公司发布公告",
      event_time: "2026-12-24",
      published_at: null,
      first_seen_at: 1,
      cluster_id: null,
      source_name: null,
      source_url: null,
      source_doc_id: null,
      evidence_texts: [],
      time_resolution: "day",
      time_grain: "day",
      confidence: null,
      participants: [],
    },
  };
}

test("收藏卡片对已取消关注公司的条目显示唯一标识", () => {
  const render = (isUnwatched: boolean) => renderToStaticMarkup(React.createElement(FeedCard, {
    item: savedItem(isUnwatched),
    onOpen: () => {},
    onResearch: () => {},
    onToggleSave: () => {},
  }));
  assert.match(render(true), /已取消关注/);
  assert.doesNotMatch(render(false), /已取消关注/);
});

test("工作空间切页优先把内部 overflow-y-auto 容器回顶", () => {
  const container = { scrollTop: 640 };
  const windowCalls: unknown[] = [];
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelector: (selector: string) => selector === WORKSPACE_SCROLL_SELECTOR ? container : null,
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { scrollTo: (options: unknown) => windowCalls.push(options) },
  });
  try {
    scrollWorkspaceToTop();
    assert.equal(container.scrollTop, 0);
    assert.deepEqual(windowCalls, [], "找到内部容器时不应只滚 window");
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("独立页面没有工作空间容器时仍回退到 window 回顶", () => {
  const windowCalls: unknown[] = [];
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: () => null },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { scrollTo: (options: unknown) => windowCalls.push(options) },
  });
  try {
    scrollWorkspaceToTop();
    assert.deepEqual(windowCalls, [{ top: 0 }]);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("页面接线保持单一提醒入口、取消关注标识、内部回顶与安全区", () => {
  const settings = webSource("intelligence/pages/SettingsPage.tsx");
  assert.doesNotMatch(settings, /intelligenceApi\.watchlist|notify_direct|notify_indirect|\bToggle\b/);
  const watchlist = webSource("intelligence/pages/WatchlistPage.tsx");
  assert.match(watchlist, /notify_direct/);
  assert.match(watchlist, /notify_indirect/);

  const shell = webSource("workspace/Shell.tsx");
  assert.match(shell, /data-workspace-scroll/);
  assert.match(shell, /scrollWorkspaceToTop\(\)/);
  assert.match(shell, /env\(safe-area-inset-top/);
  assert.doesNotMatch(shell, /window\.scrollTo/);

  const itemPage = webSource("intelligence/pages/ItemPage.tsx");
  assert.match(itemPage, /scrollWorkspaceToTop\(\)/);
  assert.doesNotMatch(itemPage, /window\.scrollTo/);
  assert.match(itemPage, /item\.is_unwatched && <Badge tone="gray">已取消关注<\/Badge>/);

  const feedCard = webSource("intelligence/components/FeedCard.tsx");
  assert.match(feedCard, /item\.is_unwatched && <Badge tone="gray">已取消关注<\/Badge>/);

  const onboarding = webSource("components/OnboardingPage.tsx");
  assert.match(onboarding, /<FollowStep onDone=\{\(\) => setStep\(step \+ 1\)\} onSkip=\{\(\) => setStep\(step \+ 1\)\} \/>/);
  assert.doesNotMatch(onboarding, /<FollowStep[^>]*onSkip=\{finish\}/);
});
