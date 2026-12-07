export const THEME_STORAGE_KEY = "shiye-theme";

export const THEMES = [
  {
    id: "jade",
    name: "墨玉 · 香槟金",
    description: "沉静克制，适合知识类产品",
    colors: ["#0E3B33", "#14564A", "#C4A66C", "#FAF9F6"],
  },
  {
    id: "moonlight",
    name: "月光银 · 深靛蓝",
    description: "清冷理性，适合工具与数据类",
    colors: ["#17263F", "#3E6BA8", "#93A5BC", "#F7F9FC"],
  },
  {
    id: "ivory",
    name: "象牙白 · 赭石",
    description: "温润厚重，适合人文与内容类",
    colors: ["#5A3320", "#B9703F", "#C29450", "#FBF8F2"],
  },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

export function isThemeId(value: string | null): value is ThemeId {
  return THEMES.some((theme) => theme.id === value);
}
