// 弹层通用：打开期间在 document 上监听 Escape。
// 只在弹层元素上处理 keydown 时，焦点一旦落回 body（例如触发按钮在重渲染后被卸载），Escape 就会丢失。
import { useEffect } from "react";

export function useEscapeToClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      // 叠放弹层时只关最内层：子弹层的 effect 先于父弹层注册，这里先到先得
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
}
