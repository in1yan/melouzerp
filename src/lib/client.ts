"use client";

let pendingApiCount = 0;

function notifyApiPending(delta: 1 | -1): void {
  if (typeof window === "undefined") return;
  pendingApiCount = Math.max(0, pendingApiCount + delta);
  window.dispatchEvent(new CustomEvent("melouz:api-pending", { detail: { count: pendingApiCount } }));
}

export class ApiClientError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown } = {}
): Promise<T> {
  notifyApiPending(1);
  try {
    const res = await fetch(path, {
      method: options.method ?? "GET",
      headers: options.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      cache: "no-store",
    });

    if (res.status === 401 && typeof window !== "undefined" && !window.location.pathname.startsWith("/login") && !window.location.pathname.startsWith("/signup")) {
      window.dispatchEvent(new CustomEvent("melouz:unauthorized"));
      throw new ApiClientError(401, "Session expired");
    }

    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok) {
      const message =
        data && typeof data === "object" && "error" in data && typeof (data as { error: unknown }).error === "string"
          ? (data as { error: string }).error
          : `Request failed (${res.status})`;
      throw new ApiClientError(res.status, message);
    }

    return data as T;
  } finally {
    notifyApiPending(-1);
  }
}
