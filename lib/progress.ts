export interface ChunkProgress {
  done: number;
  total: number;
  percent: number;
}

const CHUNK_STAGE_PATTERN = /分块整理（(\d+)\/(\d+) 块）/;

// 解析 “DeepSeek 分块整理（k/n 块）” 形式的 stage；total=0 或无匹配返回 null。
export function chunkProgressFromStage(stage: string | null | undefined): ChunkProgress | null {
  const match = CHUNK_STAGE_PATTERN.exec(stage ?? "");
  if (!match) return null;
  const done = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(done) || !Number.isInteger(total) || done < 0 || total <= 0) return null;
  return { done, total, percent: Math.round((done / total) * 100) };
}

export function isMergeStage(stage: string | null | undefined): boolean {
  return /汇总分块结果/.test(stage ?? "");
}
