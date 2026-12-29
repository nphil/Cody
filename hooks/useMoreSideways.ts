"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Marks a box that scrolls sideways, for CSS: `data-more` while something is
 * hidden past its right edge, `data-scrolled` while something is past its left
 * one. `content` is what changes when its children do; their sizes are watched
 * here.
 */
export function useMoreSideways<T extends HTMLElement>(content?: unknown): RefObject<T | null> {
  const box = useRef<T>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const sync = (): void => {
      element.toggleAttribute("data-more", element.scrollLeft + element.clientWidth < element.scrollWidth - 2);
      element.toggleAttribute("data-scrolled", element.scrollLeft > 2);
    };
    sync();
    element.addEventListener("scroll", sync, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(element);
    for (const child of element.children) observer?.observe(child);
    return () => { element.removeEventListener("scroll", sync); observer?.disconnect(); };
  }, [content]);
  return box;
}
