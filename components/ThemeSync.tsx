"use client";

import { useEffect } from "react";
import { isThemeId, THEME_STORAGE_KEY } from "@/lib/theme";

export default function ThemeSync() {
  useEffect(() => {
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      document.documentElement.dataset.theme = isThemeId(stored) ? stored : "jade";
    } catch {
      document.documentElement.dataset.theme = "jade";
    }
  }, []);

  return null;
}
