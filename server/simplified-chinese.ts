import OpenCC from "opencc-js";
import type { TranscriptSegment } from "@/lib/db/schema";

export class SimplifiedChineseConversionError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "SimplifiedChineseConversionError";
  }
}

type ConverterFunction = (text: string) => string;

let cachedConverter: ConverterFunction | null = null;

function loadConverter(): ConverterFunction {
  if (cachedConverter) return cachedConverter;
  let converter: unknown;
  try {
    converter = OpenCC.Converter({ from: "tw", to: "cn" });
  } catch (reason) {
    throw new SimplifiedChineseConversionError(
      `OpenCC t2s 转换器初始化失败：${reason instanceof Error ? reason.message : String(reason)}`,
    );
  }
  if (typeof converter !== "function") {
    throw new SimplifiedChineseConversionError("OpenCC t2s 转换器初始化失败：返回值不是转换函数");
  }
  cachedConverter = converter as ConverterFunction;
  return cachedConverter;
}

export function toSimplifiedChinese(text: string): string {
  const convert = loadConverter();
  let result: unknown;
  try {
    result = convert(text);
  } catch (reason) {
    throw new SimplifiedChineseConversionError(
      `简体转换执行失败：${reason instanceof Error ? reason.message : String(reason)}`,
    );
  }
  if (typeof result !== "string") {
    throw new SimplifiedChineseConversionError("简体转换执行失败：返回值不是字符串");
  }
  return result;
}

export function simplifyTranscriptSegments(
  segments: readonly TranscriptSegment[],
  convert: (text: string) => string = toSimplifiedChinese,
): TranscriptSegment[] {
  return segments.map((segment) => ({ ...segment, text: convert(segment.text) }));
}
