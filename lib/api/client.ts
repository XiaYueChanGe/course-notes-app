import { z } from "zod";
import {
  clientCommandSchema,
  createTaskResponseSchema,
  healthSchema,
  taskDtoSchema,
  taskListSchema,
  taskPayloadSchema,
  type CreateTaskInput,
  type CreateTaskResponse,
  type Health,
  type ModelConfig,
  type TaskDto,
  type TaskPayload,
} from "@/lib/api/contracts";
import { ERROR_MESSAGES, type ErrorCode } from "@/lib/errors";

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

async function request<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
      cache: "no-store",
    });
  } catch {
    throw new ApiClientError("NETWORK_ERROR", ERROR_MESSAGES.NETWORK_ERROR);
  }
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const error = body as { error?: { code?: string; message?: string; extra?: Record<string, unknown> } } | null;
    const code = error?.error?.code ?? "INVALID_REQUEST";
    const fallback = code in ERROR_MESSAGES ? ERROR_MESSAGES[code as ErrorCode] : "服务端请求失败";
    throw new ApiClientError(code, error?.error?.message ?? fallback, error?.error?.extra, response.status);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiClientError("INVALID_RESPONSE", "服务端返回结构未通过校验", undefined, response.status);
  return parsed.data;
}

export function createTask(input: CreateTaskInput): Promise<CreateTaskResponse> {
  return request("/api/tasks", createTaskResponseSchema, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function listTasks(clientId: string): Promise<TaskDto[]> {
  return request(`/api/tasks?clientId=${encodeURIComponent(clientId)}`, taskListSchema)
    .then((result) => result.tasks);
}

export function getTask(taskId: string, clientId: string): Promise<TaskDto> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}?clientId=${encodeURIComponent(clientId)}`, taskDtoSchema);
}

export function getTaskPayload(taskId: string, clientId: string): Promise<TaskPayload> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/payload?clientId=${encodeURIComponent(clientId)}`, taskPayloadSchema);
}

function command(
  taskId: string,
  clientId: string,
  action: "cancel" | "retry",
  modelConfig?: ModelConfig,
): Promise<TaskDto> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/${action}`, taskDtoSchema, {
    method: "POST",
    body: JSON.stringify({
      ...clientCommandSchema.parse({ clientId }),
      ...(modelConfig ? { modelConfig } : {}),
    }),
  });
}

export function cancelTask(taskId: string, clientId: string): Promise<TaskDto> {
  return command(taskId, clientId, "cancel");
}

export function retryTask(taskId: string, clientId: string, modelConfig?: ModelConfig): Promise<TaskDto> {
  return command(taskId, clientId, "retry", modelConfig);
}

export function deleteTask(taskId: string, clientId: string, courseId: string, skipTermCheck = false): Promise<{ deleted: number }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}`, z.object({ deleted: z.number().int().nonnegative() }), {
    method: "DELETE",
    body: JSON.stringify(clientCommandSchema.extend({
      courseId: z.string().max(200),
      skipTermCheck: z.boolean().optional(),
      pendingRetry: z.boolean().optional(),
    }).parse({ clientId, courseId, skipTermCheck, ...(skipTermCheck ? { pendingRetry: true } : {}) })),
  });
}

export function getHealth(): Promise<Health> {
  return request("/api/health?diagnostics=1", healthSchema);
}
