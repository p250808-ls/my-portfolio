/** 呼叫 core（Python，只在 Railway 內網）。 */
export class CoreClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json", "x-internal-token": this.token },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new CoreError(res.status, await res.text());
    return (await res.json()) as T;
  }

  /** 取原始回應（例如個案檔案）；非 2xx 丟 CoreError。 */
  async raw(path: string, timeoutMs = 10_000): Promise<Response> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { "x-internal-token": this.token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new CoreError(res.status, await res.text());
    return res;
  }

  /** POST JSON、取原始回應（例如 core 產生的 Excel）；非 2xx 丟 CoreError。 */
  async rawPost(path: string, body: unknown, timeoutMs = 30_000): Promise<Response> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": this.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new CoreError(res.status, await res.text());
    return res;
  }
}

export class CoreError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`core 回應 ${status}`);
  }
}
