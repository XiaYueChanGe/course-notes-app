import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

export type ModelLookup = (hostname: string) => Promise<LookupAddress[]>;

type ParsedEndpoint = { url: URL; hostname: string; explicitLoopback: boolean };

const defaultLookup: ModelLookup = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });
const MAX_MODEL_RESPONSE_BYTES = 8 * 1024 * 1024;

function ipv4Value(address: string): number {
  return address.split(".").map(Number).reduce((value, part) => value * 256 + part, 0);
}

function inIPv4Range(value: number, base: string, prefix: number): boolean {
  const size = 2 ** (32 - prefix);
  const start = ipv4Value(base);
  return value >= start && value < start + size;
}

function addressKind(address: string): "loopback" | "public" | "blocked" {
  const normalized = address.toLowerCase().split("%")[0];
  if (isIP(normalized) === 4) {
    if (inIPv4Range(ipv4Value(normalized), "127.0.0.0", 8)) return "loopback";
    const value = ipv4Value(normalized);
    const blocked = [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["169.254.0.0", 16],
      ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
      ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
      ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
    ] as const;
    return blocked.some(([base, prefix]) => inIPv4Range(value, base, prefix)) ? "blocked" : "public";
  }
  const words = ipv6Words(normalized);
  if (!words) return "blocked";
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return "loopback";
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const embedded = `${words[6] >>> 8}.${words[6] & 255}.${words[7] >>> 8}.${words[7] & 255}`;
    return addressKind(embedded) === "loopback" ? "blocked" : addressKind(embedded);
  }
  if ((words[0] & 0xe000) !== 0x2000) return "blocked";
  if (words[0] === 0x2001 && words[1] === 0 && words[2] === 0) return "blocked";
  if (words[0] === 0x2001 && words[1] === 2) return "blocked";
  if (words[0] === 0x2001 && (words[1] & 0xfff0) === 0x10) return "blocked";
  if (words[0] === 0x2001 && words[1] === 0xdb8) return "blocked";
  if (words[0] === 0x2002) return "blocked";
  return "public";
}

function ipv6Words(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let normalized = address;
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (isIP(tail) === 4) {
    const value = ipv4Value(tail);
    normalized = `${normalized.slice(0, lastColon)}:${((value / 0x10000) >>> 0).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] => part ? part.split(":").map((word) => Number.parseInt(word, 16)) : [];
  const left = parse(halves[0]);
  const right = parse(halves[1] ?? "");
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  return missing >= 1 ? [...left, ...Array<number>(missing).fill(0), ...right] : null;
}

function invalidAddress(allowLocal: boolean): Error {
  return new Error(allowLocal
    ? "仅允许本机地址，内网其它机器不被允许"
    : "API 地址不得指向本机或内网地址");
}

function validateAddresses(addresses: LookupAddress[], endpoint: ParsedEndpoint, allowLocal: boolean): void {
  if (addresses.length === 0) throw new Error("API 地址无法解析");
  const kinds = addresses.map(({ address }) => addressKind(address));
  const valid = endpoint.explicitLoopback && allowLocal
    ? kinds.every((kind) => kind === "loopback")
    : kinds.every((kind) => kind === "public");
  if (!valid) throw invalidAddress(allowLocal);
}

function parseEndpoint(value: string, allowLocal: boolean): ParsedEndpoint {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("API 地址格式不正确");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("API 地址只允许 HTTP 或 HTTPS 协议");
  }
  if (url.username || url.password) throw new Error("API 地址不能包含账号或密码");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const explicitLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  if (explicitLoopback && !allowLocal) {
    throw new Error("该地址是本机/内网地址。如使用本机模型代理，请在设置中开启「允许本机模型代理」");
  }
  if (allowLocal && (
    hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
    || hostname.endsWith(".lan")
  )) {
    throw new Error("仅允许本机地址，内网其它机器不被允许");
  }
  if (isIP(hostname) > 0) {
    const kind = addressKind(hostname);
    if (!(explicitLoopback && allowLocal && kind === "loopback") && kind !== "public") {
      throw invalidAddress(allowLocal);
    }
  }
  return { url, hostname, explicitLoopback };
}

// D46：Base URL 规范化（实现见 lib/model-base-url.ts，客户端保存路径同样使用）。
export { normalizeModelBaseUrl } from "@/lib/model-base-url";

export async function publicBaseUrl(
  value: string,
  allowLocal: boolean,
  resolve: ModelLookup = defaultLookup,
): Promise<string> {
  const endpoint = parseEndpoint(value, allowLocal);
  if (isIP(endpoint.hostname) === 0) {
    let addresses: LookupAddress[];
    try {
      addresses = await resolve(endpoint.hostname);
    } catch {
      throw new Error("API 地址无法解析");
    }
    validateAddresses(addresses, endpoint, allowLocal);
  }
  return endpoint.url.toString().replace(/\/+$/, "");
}

export function fetchModelEndpoint(
  value: string,
  allowLocal: boolean,
  init: RequestInit = {},
  timeoutMs = 8000,
  resolve: ModelLookup = defaultLookup,
): Promise<Response> {
  const endpoint = parseEndpoint(value, allowLocal);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  const lookup: LookupFunction = (hostname, options, callback) => {
    void resolve(hostname).then((addresses) => {
      validateAddresses(addresses, endpoint, allowLocal);
      if (options.all) {
        callback(null, addresses);
      } else {
        const selected = addresses[0];
        callback(null, selected.address, selected.family);
      }
    }).catch((reason: unknown) => {
      const error = reason instanceof Error ? reason : new Error("API 地址无法解析");
      callback(error, "");
    });
  };
  const path = `${endpoint.url.pathname.replace(/\/$/, "")}${endpoint.url.search}`;
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((header, name) => { headers[name] = header; });
  const request = (endpoint.url.protocol === "https:" ? httpsRequest : httpRequest)({
    protocol: endpoint.url.protocol,
    hostname: endpoint.hostname,
    port: endpoint.url.port,
    method: init.method ?? "GET",
    path,
    headers,
    lookup,
    agent: false,
  });
  return new Promise<Response>((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const abort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : new DOMException("请求已取消", "AbortError");
      request.destroy(reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    request.on("response", (response) => {
      response.on("error", (reason) => {
        signal.removeEventListener("abort", abort);
        reject(reason);
      });
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_MODEL_RESPONSE_BYTES) {
          request.destroy(new Error("模型接口响应超过 8MB 上限"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        signal.removeEventListener("abort", abort);
        const headers = new Headers();
        for (const [name, header] of Object.entries(response.headers)) {
          if (typeof header === "string") headers.set(name, header);
          else if (Array.isArray(header)) headers.set(name, header.join(", "));
        }
        resolvePromise(new Response(Buffer.concat(chunks), {
          status: response.statusCode ?? 502,
          statusText: response.statusMessage,
          headers,
        }));
      });
    });
    request.on("error", (reason) => {
      signal.removeEventListener("abort", abort);
      reject(reason);
    });
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body !== "string" && !(init.body instanceof Uint8Array)) {
        request.destroy(new TypeError("模型请求仅支持文本或字节请求体"));
        return;
      }
      request.write(init.body);
    }
    request.end();
  });
}
