import type { Metadata } from "next";
import { Suspense } from "react";
import AppDataProvider from "@/components/AppDataProvider";
import AppShell from "@/components/AppShell";
import ThemeSync from "@/components/ThemeSync";
import "./globals.css";

export const metadata: Metadata = {
  title: "拾页（测试版）· 网络课程笔记助手",
  description: "拾页（测试版）：读取课程字幕、校对转写并整理结构化笔记的本地课程笔记助手",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="zh-CN" data-theme="jade">
      <body>
        <ThemeSync />
        <AppDataProvider>
          <Suspense fallback={null}>
            <AppShell>{children}</AppShell>
          </Suspense>
        </AppDataProvider>
      </body>
    </html>
  );
}
