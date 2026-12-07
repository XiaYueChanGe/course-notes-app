// Base URL 规范化：去首尾空格与尾部斜杠；剥离误粘贴的 /chat/completions 后缀。
// 路由拼接 /chat/completions，因此保留 /v1 结尾合法；协议/地址合法性由服务端另行校验。
export function normalizeModelBaseUrl(raw: string): string {
  let value = raw.trim().replace(/\/+$/, "");
  if (value.toLowerCase().endsWith("/chat/completions")) {
    value = value.slice(0, value.length - "/chat/completions".length).replace(/\/+$/, "");
  }
  return value;
}
